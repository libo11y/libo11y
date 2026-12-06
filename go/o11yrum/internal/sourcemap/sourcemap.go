// Package sourcemap parses version 3 source maps and resolves generated
// positions to original ones. It holds only what lookups need: the
// sources, the names and the decoded mappings, never sourcesContent.
package sourcemap

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"sort"
	"strings"
)

// Position is an original source position.
type Position struct {
	Source string
	Line   int // 1-based
	Column int // 1-based
	Name   string
}

// Limits bounds the memory one parsed map may take.
type Limits struct {
	// MaxSegments caps the mapping segments plus the generated lines.
	// Default 5000000 when zero.
	MaxSegments int
	// MaxSections caps the sections of an index map.
	// Default 10000 when zero.
	MaxSections int
}

const (
	defaultMaxSegments = 5_000_000
	defaultMaxSections = 10_000
)

var (
	// ErrRemoteSection refuses an index map section that references a remote
	// URL instead of embedding its source map.
	ErrRemoteSection = errors.New("sourcemap: remote index map sections (url) are not supported")
	// ErrTooLarge refuses a map with more segments, lines or sections than
	// the limit.
	ErrTooLarge = errors.New("sourcemap: too many mappings")
	// ErrInvalid refuses anything that is not a well-formed version 3 map.
	ErrInvalid = errors.New("sourcemap: invalid source map")
)

// segment is one decoded mapping, with every index made absolute.
type segment struct {
	genCol  int32
	src     int32 // -1 when the segment maps to no source
	srcLine int32
	srcCol  int32
	name    int32 // -1 when absent
}

// segmentBytes and lineBytes are what one segment and one generated line
// take in memory, for Size.
const (
	segmentBytes = 20
	lineBytes    = 4
)

// Map is a parsed source map. It is safe for concurrent lookups.
type Map struct {
	sources []string
	names   []string
	// segs holds every segment, line after line, each line sorted by
	// generated column. Line i is segs[lines[i]:lines[i+1]], and lines has
	// one more entry than there are generated lines.
	segs  []segment
	lines []int32
	size  int64
}

type rawMap struct {
	Version    int             `json:"version"`
	File       string          `json:"file"`
	DebugID    string          `json:"debugId"`
	SourceRoot string          `json:"sourceRoot"`
	Sources    []string        `json:"sources"`
	Names      []string        `json:"names"`
	Mappings   string          `json:"mappings"`
	Sections   json.RawMessage `json:"sections"`
}

type rawSection struct {
	Offset *rawOffset      `json:"offset"`
	URL    string          `json:"url"`
	Map    json.RawMessage `json:"map"`
}

type rawOffset struct {
	Line   int64 `json:"line"`
	Column int64 `json:"column"`
}

type flatMap struct {
	Version  int      `json:"version"`
	File     string   `json:"file,omitempty"`
	DebugID  string   `json:"debugId,omitempty"`
	Sources  []string `json:"sources"`
	Names    []string `json:"names"`
	Mappings string   `json:"mappings"`
}

// Parse decodes a version 3 source map, either flat or an embedded index map
// with sections. A leading ")]}'" line, which some servers add against
// cross-site script inclusion, is ignored.
func Parse(data []byte, lim Limits) (*Map, error) {
	m, _, _, _, err := parseRaw(data, lim)
	return m, err
}

// Flatten validates a version 3 source map (flat or index) under lim.
// If raw is already a flat source map, it returns (raw, false, nil).
// If raw is an index map, it merges all sections into a canonical flat
// version 3 source map JSON document (without a "sections" field, preserving
// top-level file and debugId) and returns (flatJSON, true, nil).
func Flatten(raw []byte, lim Limits) ([]byte, bool, error) {
	m, wasIndex, file, debugID, err := parseRaw(raw, lim)
	if err != nil {
		return nil, false, err
	}
	if !wasIndex {
		return raw, false, nil
	}
	sources := m.sources
	if sources == nil {
		sources = []string{}
	}
	names := m.names
	if names == nil {
		names = []string{}
	}
	out, err := json.Marshal(flatMap{
		Version:  3,
		File:     file,
		DebugID:  debugID,
		Sources:  sources,
		Names:    names,
		Mappings: m.encodeMappings(),
	})
	if err != nil {
		return nil, false, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	return out, true, nil
}

func normalizeLimits(lim Limits) Limits {
	if lim.MaxSegments <= 0 {
		lim.MaxSegments = defaultMaxSegments
	}
	if lim.MaxSections <= 0 {
		lim.MaxSections = defaultMaxSections
	}
	return lim
}

func parseRaw(data []byte, lim Limits) (m *Map, wasIndex bool, file, debugID string, err error) {
	lim = normalizeLimits(lim)
	data = bytes.TrimPrefix(data, []byte(")]}'"))
	var raw rawMap
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, false, "", "", fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	if raw.Version != 3 {
		return nil, false, "", "", fmt.Errorf("%w: version %d", ErrInvalid, raw.Version)
	}
	if raw.Sections != nil {
		if raw.Mappings != "" {
			return nil, false, "", "", fmt.Errorf("%w: index map must not contain mappings", ErrInvalid)
		}
		m, err = parseIndexMap(raw.Sections, lim)
		if err != nil {
			return nil, false, "", "", err
		}
		return m, true, raw.File, raw.DebugID, nil
	}
	m = &Map{sources: make([]string, len(raw.Sources)), names: raw.Names}
	if err := m.decodeMappings(raw.Mappings, lim.MaxSegments); err != nil {
		return nil, false, "", "", err
	}
	for i, s := range raw.Sources {
		m.sources[i] = joinRoot(raw.SourceRoot, s)
	}
	m.finalize()
	return m, false, raw.File, raw.DebugID, nil
}

func parseIndexMap(rawSections json.RawMessage, lim Limits) (*Map, error) {
	trimmed := bytes.TrimSpace(rawSections)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil, fmt.Errorf("%w: sections must be an array", ErrInvalid)
	}
	var sections []rawSection
	if err := json.Unmarshal(trimmed, &sections); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	if len(sections) > lim.MaxSections {
		return nil, fmt.Errorf("%w: %d sections exceeds limit %d", ErrTooLarge, len(sections), lim.MaxSections)
	}
	m := &Map{
		sources: []string{},
		names:   []string{},
		lines:   []int32{0},
	}
	srcIndex := make(map[string]int32)
	nameIndex := make(map[string]int32)
	units := 0
	var prevOffLine, prevOffCol int64
	var lastSegLine, lastSegCol int64
	hasLastSeg := false

	for idx, sec := range sections {
		if sec.URL != "" {
			return nil, ErrRemoteSection
		}
		if sec.Offset == nil {
			return nil, fmt.Errorf("%w: section %d missing offset", ErrInvalid, idx)
		}
		offLine, offCol := sec.Offset.Line, sec.Offset.Column
		if offLine < 0 || offCol < 0 || offLine > math.MaxInt32 || offCol > math.MaxInt32 {
			return nil, fmt.Errorf("%w: section %d offset out of range", ErrInvalid, idx)
		}
		if idx > 0 && (offLine < prevOffLine || (offLine == prevOffLine && offCol < prevOffCol)) {
			return nil, fmt.Errorf("%w: section %d offset is not monotonic", ErrInvalid, idx)
		}
		if hasLastSeg && (lastSegLine > offLine || (lastSegLine == offLine && lastSegCol >= offCol)) {
			return nil, fmt.Errorf("%w: section %d overlaps previous section", ErrInvalid, idx)
		}
		prevOffLine, prevOffCol = offLine, offCol

		mapTrimmed := bytes.TrimSpace(sec.Map)
		if len(mapTrimmed) == 0 || mapTrimmed[0] != '{' {
			return nil, fmt.Errorf("%w: section %d missing map", ErrInvalid, idx)
		}
		var secRaw rawMap
		if err := json.Unmarshal(mapTrimmed, &secRaw); err != nil {
			return nil, fmt.Errorf("%w: section %d: %w", ErrInvalid, idx, err)
		}
		if secRaw.Sections != nil {
			return nil, fmt.Errorf("%w: section %d: nested index maps are not supported", ErrInvalid, idx)
		}
		if secRaw.Version != 3 {
			return nil, fmt.Errorf("%w: section %d: version %d", ErrInvalid, idx, secRaw.Version)
		}

		srcMap := make([]int32, len(secRaw.Sources))
		for i, s := range secRaw.Sources {
			resolved := joinRoot(secRaw.SourceRoot, s)
			if existing, ok := srcIndex[resolved]; ok {
				srcMap[i] = existing
			} else {
				id := int32(len(m.sources))
				srcIndex[resolved] = id
				m.sources = append(m.sources, resolved)
				srcMap[i] = id
			}
		}
		nameMap := make([]int32, len(secRaw.Names))
		for i, n := range secRaw.Names {
			if existing, ok := nameIndex[n]; ok {
				nameMap[i] = existing
			} else {
				id := int32(len(m.names))
				nameIndex[n] = id
				m.names = append(m.names, n)
				nameMap[i] = id
			}
		}

		// Position m.lines so that offLine is the open line ready to receive
		// this section's first line.
		closedLines := int64(len(m.lines) - 1)
		if offLine < closedLines {
			// Either trailing empty lines followed the last segment, or we are
			// appending to the same line after an earlier section's segments.
			m.lines = m.lines[:offLine+1]
		} else if gap := offLine - closedLines; gap > 0 {
			if gap > int64(lim.MaxSegments-units) {
				return nil, ErrTooLarge
			}
			units += int(gap)
			end := int32(len(m.segs))
			for range gap {
				m.lines = append(m.lines, end)
			}
		}

		if err := m.decodeSectionMappings(
			secRaw.Mappings, srcMap, nameMap,
			offLine, offCol,
			&units, lim.MaxSegments,
			&lastSegLine, &lastSegCol, &hasLastSeg,
		); err != nil {
			return nil, err
		}
	}

	m.finalize()
	return m, nil
}

func (m *Map) finalize() {
	// Growth leaves spare capacity that Size would not count.
	m.segs = slices.Clip(m.segs)
	m.lines = slices.Clip(m.lines)
	m.size = int64(len(m.segs))*segmentBytes + int64(len(m.lines))*lineBytes
	for _, s := range m.sources {
		m.size += int64(len(s))
	}
	for _, s := range m.names {
		m.size += int64(len(s))
	}
}

// joinRoot prefixes a relative source with the map's sourceRoot.
func joinRoot(root, src string) string {
	if root == "" || strings.Contains(src, "://") || strings.HasPrefix(src, "/") {
		return src
	}
	if strings.HasSuffix(root, "/") {
		return root + src
	}
	return root + "/" + src
}

const b64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

// b64 maps a base64 digit to its value, or -1.
var b64 = func() (t [256]int8) {
	for i := range t {
		t[i] = -1
	}
	for i, c := range b64Alphabet {
		t[c] = int8(i)
	}
	return t
}()

// decodeMappings decodes the mappings string into m.segs and m.lines.
func (m *Map) decodeMappings(s string, maxSegments int) error {
	m.lines = append(m.lines, 0)
	var genCol, src, srcLine, srcCol, name int64
	units := 0 // segments plus line breaks, against maxSegments
	lineStart := 0
	endLine := func() {
		sortLine(m.segs[lineStart:])
		lineStart = len(m.segs)
		m.lines = append(m.lines, int32(lineStart))
	}
	for i := 0; i < len(s); {
		switch s[i] {
		case ';':
			if units++; units > maxSegments {
				return ErrTooLarge
			}
			endLine()
			genCol = 0
			i++
			continue
		case ',':
			i++
			continue
		}
		var f [5]int64
		n := 0
		for i < len(s) && s[i] != ',' && s[i] != ';' {
			if n == len(f) {
				return fmt.Errorf("%w: segment with more than 5 fields", ErrInvalid)
			}
			v, next, err := vlq(s, i)
			if err != nil {
				return err
			}
			f[n], i = v, next
			n++
		}
		if n != 1 && n != 4 && n != 5 {
			return fmt.Errorf("%w: segment with %d fields", ErrInvalid, n)
		}
		genCol += f[0]
		if genCol < 0 || genCol > math.MaxInt32 {
			return fmt.Errorf("%w: generated column out of range", ErrInvalid)
		}
		seg := segment{genCol: int32(genCol), src: -1, name: -1}
		if n >= 4 {
			src += f[1]
			srcLine += f[2]
			srcCol += f[3]
			if src < 0 || src >= int64(len(m.sources)) || srcLine < 0 || srcCol < 0 ||
				srcLine > math.MaxInt32-1 || srcCol > math.MaxInt32-1 {
				return fmt.Errorf("%w: source position out of range", ErrInvalid)
			}
			seg.src, seg.srcLine, seg.srcCol = int32(src), int32(srcLine), int32(srcCol)
		}
		if n == 5 {
			name += f[4]
			if name < 0 || name >= int64(len(m.names)) {
				return fmt.Errorf("%w: name index out of range", ErrInvalid)
			}
			seg.name = int32(name)
		}
		if units++; units > maxSegments {
			return ErrTooLarge
		}
		m.segs = append(m.segs, seg)
	}
	endLine()
	return nil
}

// decodeSectionMappings decodes one index-map section into m starting at the
// currently open line offLine. Per the Source Map v3 specification, offCol
// shifts generated columns on the section's first line only.
func (m *Map) decodeSectionMappings(
	s string,
	srcMap, nameMap []int32,
	offLine, offCol int64,
	units *int,
	maxSegments int,
	lastSegLine, lastSegCol *int64,
	hasLastSeg *bool,
) error {
	var genCol, src, srcLine, srcCol, name int64
	curLine := offLine
	localLine := int64(0)
	lineStart := int(m.lines[offLine])
	endLine := func() {
		sortLine(m.segs[lineStart:])
		if len(m.segs) > lineStart {
			*hasLastSeg = true
			*lastSegLine = curLine
			*lastSegCol = int64(m.segs[len(m.segs)-1].genCol)
		}
		lineStart = len(m.segs)
		m.lines = append(m.lines, int32(lineStart))
		curLine++
	}
	for i := 0; i < len(s); {
		switch s[i] {
		case ';':
			if *units++; *units > maxSegments {
				return ErrTooLarge
			}
			if curLine >= math.MaxInt32 {
				return fmt.Errorf("%w: generated line out of range", ErrInvalid)
			}
			endLine()
			localLine++
			genCol = 0
			i++
			continue
		case ',':
			i++
			continue
		}
		var f [5]int64
		n := 0
		for i < len(s) && s[i] != ',' && s[i] != ';' {
			if n == len(f) {
				return fmt.Errorf("%w: segment with more than 5 fields", ErrInvalid)
			}
			v, next, err := vlq(s, i)
			if err != nil {
				return err
			}
			f[n], i = v, next
			n++
		}
		if n != 1 && n != 4 && n != 5 {
			return fmt.Errorf("%w: segment with %d fields", ErrInvalid, n)
		}
		genCol += f[0]
		if genCol < 0 || genCol > math.MaxInt32 {
			return fmt.Errorf("%w: generated column out of range", ErrInvalid)
		}
		shiftedCol := genCol
		if localLine == 0 {
			shiftedCol += offCol
			if shiftedCol > math.MaxInt32 {
				return fmt.Errorf("%w: generated column out of range", ErrInvalid)
			}
		}
		seg := segment{genCol: int32(shiftedCol), src: -1, name: -1}
		if n >= 4 {
			src += f[1]
			srcLine += f[2]
			srcCol += f[3]
			if src < 0 || src >= int64(len(srcMap)) || srcLine < 0 || srcCol < 0 ||
				srcLine > math.MaxInt32-1 || srcCol > math.MaxInt32-1 {
				return fmt.Errorf("%w: source position out of range", ErrInvalid)
			}
			seg.src, seg.srcLine, seg.srcCol = srcMap[src], int32(srcLine), int32(srcCol)
		}
		if n == 5 {
			name += f[4]
			if name < 0 || name >= int64(len(nameMap)) {
				return fmt.Errorf("%w: name index out of range", ErrInvalid)
			}
			seg.name = nameMap[name]
		}
		if *units++; *units > maxSegments {
			return ErrTooLarge
		}
		m.segs = append(m.segs, seg)
	}
	endLine()
	return nil
}

// encodeMappings serializes m's decoded segments back into a flat Source Map
// v3 VLQ mappings string.
func (m *Map) encodeMappings() string {
	numLines := len(m.lines) - 1
	if numLines <= 0 {
		return ""
	}
	buf := make([]byte, 0, len(m.segs)*6+numLines)
	var prevSrc, prevSrcLine, prevSrcCol, prevName int64
	for l := range numLines {
		if l > 0 {
			buf = append(buf, ';')
		}
		var prevGenCol int64
		segs := m.segs[m.lines[l]:m.lines[l+1]]
		for j, seg := range segs {
			if j > 0 {
				buf = append(buf, ',')
			}
			gc := int64(seg.genCol)
			buf = appendVLQ(buf, gc-prevGenCol)
			prevGenCol = gc
			if seg.src >= 0 {
				s, sl, sc := int64(seg.src), int64(seg.srcLine), int64(seg.srcCol)
				buf = appendVLQ(buf, s-prevSrc)
				buf = appendVLQ(buf, sl-prevSrcLine)
				buf = appendVLQ(buf, sc-prevSrcCol)
				prevSrc, prevSrcLine, prevSrcCol = s, sl, sc
				if seg.name >= 0 {
					nm := int64(seg.name)
					buf = appendVLQ(buf, nm-prevName)
					prevName = nm
				}
			}
		}
	}
	return string(buf)
}

// appendVLQ appends one base64 VLQ-encoded signed integer to dst.
func appendVLQ(dst []byte, v int64) []byte {
	var u uint64
	if v < 0 {
		u = uint64(-v)<<1 | 1
	} else {
		u = uint64(v) << 1
	}
	for {
		digit := u & 31
		u >>= 5
		if u > 0 {
			digit |= 32
		}
		dst = append(dst, b64Alphabet[digit])
		if u == 0 {
			return dst
		}
	}
}

// vlq decodes one base64 VLQ value starting at s[i] and returns it and
// the index after it. Values beyond 31 bits are refused.
func vlq(s string, i int) (int64, int, error) {
	var result int64
	var shift uint
	for {
		if i >= len(s) {
			return 0, i, fmt.Errorf("%w: truncated VLQ", ErrInvalid)
		}
		d := b64[s[i]]
		if d < 0 {
			return 0, i, fmt.Errorf("%w: bad base64 %q", ErrInvalid, s[i])
		}
		i++
		result |= int64(d&31) << shift
		if d&32 == 0 {
			break
		}
		shift += 5
		if shift > 30 {
			return 0, i, fmt.Errorf("%w: VLQ too long", ErrInvalid)
		}
	}
	if result&1 == 1 {
		return -(result >> 1), i, nil
	}
	return result >> 1, i, nil
}

func byGenCol(a, b segment) int { return cmp.Compare(a.genCol, b.genCol) }

// sortLine orders one line's segments by generated column. Bundlers emit
// them in order, so the check usually avoids the sort.
func sortLine(segs []segment) {
	if !slices.IsSortedFunc(segs, byGenCol) {
		slices.SortStableFunc(segs, byGenCol)
	}
}

// Lookup resolves a 1-based generated position, as stack traces report
// it, to the original position of the closest segment at or before it on
// the same line. It reports false when the line has no such segment or
// the segment maps to no source.
func (m *Map) Lookup(line, column int) (Position, bool) {
	l, c := line-1, column-1
	if l < 0 || l >= len(m.lines)-1 || c < 0 || c > math.MaxInt32 {
		return Position{}, false
	}
	segs := m.segs[m.lines[l]:m.lines[l+1]]
	i := sort.Search(len(segs), func(i int) bool { return segs[i].genCol > int32(c) }) - 1
	if i < 0 || segs[i].src < 0 {
		return Position{}, false
	}
	s := segs[i]
	p := Position{Source: m.sources[s.src], Line: int(s.srcLine) + 1, Column: int(s.srcCol) + 1}
	if s.name >= 0 {
		p.Name = m.names[s.name]
	}
	return p, true
}

// Size is the approximate memory the map holds, in bytes, for cache
// accounting.
func (m *Map) Size() int64 { return m.size }
