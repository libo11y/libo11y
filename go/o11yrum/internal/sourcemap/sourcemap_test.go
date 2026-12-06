package sourcemap

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

// TestLookupResolvesThrow resolves a position in a bundle Bun minified
// from testdata/app.ts back to the throw statement in the source.
func TestLookupResolvesThrow(t *testing.T) {
	js := readFile(t, "testdata/simple.js")
	raw := readFile(t, "testdata/simple.js.map")
	src := readFile(t, "testdata/app.ts")
	m, err := Parse(raw, Limits{})
	if err != nil {
		t.Fatal(err)
	}
	col := bytes.Index(js, []byte("throw")) + 1 // the bundle is one line
	pos, ok := m.Lookup(1, col)
	if !ok {
		t.Fatal("no mapping at the throw")
	}
	throwAt := bytes.Index(src, []byte("throw"))
	wantLine := bytes.Count(src[:throwAt], []byte("\n")) + 1
	wantCol := throwAt - bytes.LastIndexByte(src[:throwAt], '\n')
	if !strings.HasSuffix(pos.Source, "app.ts") || pos.Line != wantLine || pos.Column != wantCol {
		t.Fatalf("%+v, want app.ts:%d:%d", pos, wantLine, wantCol)
	}
	if m.Size() <= 0 {
		t.Fatalf("size %d", m.Size())
	}
}

func TestParseRefuses(t *testing.T) {
	for name, tc := range map[string]struct {
		raw  string
		want error
	}{
		"remote section":           {`{"version":3,"sections":[{"offset":{"line":0,"column":0},"url":"https://cdn.example/part.map"}]}`, ErrRemoteSection},
		"remote section with map":  {`{"version":3,"sections":[{"offset":{"line":0,"column":0},"url":"https://cdn.example/part.map","map":{"version":3,"sources":[],"names":[],"mappings":""}}]}`, ErrRemoteSection},
		"null sections":            {`{"version":3,"sections":null}`, ErrInvalid},
		"object sections":          {`{"version":3,"sections":{}}`, ErrInvalid},
		"null section entry":       {`{"version":3,"sections":[null]}`, ErrInvalid},
		"missing section offset":   {`{"version":3,"sections":[{"map":{"version":3,"sources":[],"names":[],"mappings":""}}]}`, ErrInvalid},
		"missing section map":      {`{"version":3,"sections":[{"offset":{"line":0,"column":0}}]}`, ErrInvalid},
		"null section map":         {`{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":null}]}`, ErrInvalid},
		"nested index map":         {`{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":{"version":3,"sections":[]}}]}`, ErrInvalid},
		"section wrong version":    {`{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":{"version":2,"sources":[],"names":[],"mappings":""}}]}`, ErrInvalid},
		"negative offset line":     {`{"version":3,"sections":[{"offset":{"line":-1,"column":0},"map":{"version":3,"sources":[],"names":[],"mappings":""}}]}`, ErrInvalid},
		"negative offset col":      {`{"version":3,"sections":[{"offset":{"line":0,"column":-1},"map":{"version":3,"sources":[],"names":[],"mappings":""}}]}`, ErrInvalid},
		"non-monotonic line":       {`{"version":3,"sections":[{"offset":{"line":2,"column":0},"map":{"version":3,"sources":[],"names":[],"mappings":""}},{"offset":{"line":1,"column":0},"map":{"version":3,"sources":[],"names":[],"mappings":""}}]}`, ErrInvalid},
		"non-monotonic col":        {`{"version":3,"sections":[{"offset":{"line":1,"column":5},"map":{"version":3,"sources":[],"names":[],"mappings":""}},{"offset":{"line":1,"column":4},"map":{"version":3,"sources":[],"names":[],"mappings":""}}]}`, ErrInvalid},
		"overlap across lines":     {`{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":{"version":3,"sources":["a"],"names":[],"mappings":"AAAA;AAAA"}},{"offset":{"line":1,"column":0},"map":{"version":3,"sources":["b"],"names":[],"mappings":"AAAA"}}]}`, ErrInvalid},
		"overlap same line eq col": {`{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":{"version":3,"sources":["a"],"names":[],"mappings":"KAAA"}},{"offset":{"line":0,"column":5},"map":{"version":3,"sources":["b"],"names":[],"mappings":"AAAA"}}]}`, ErrInvalid},
		"overlap same line lt col": {`{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":{"version":3,"sources":["a"],"names":[],"mappings":"UAAA"}},{"offset":{"line":0,"column":5},"map":{"version":3,"sources":["b"],"names":[],"mappings":"AAAA"}}]}`, ErrInvalid},
		"index map with mappings":  {`{"version":3,"mappings":"AAAA","sections":[]}`, ErrInvalid},
		"version 2":                {`{"version":2,"sources":[],"names":[],"mappings":""}`, ErrInvalid},
		"no version":               {`{"sources":[],"names":[],"mappings":""}`, ErrInvalid},
		"bad base64":               {`{"version":3,"sources":["a"],"names":[],"mappings":"!"}`, ErrInvalid},
		"truncated":                {`{"version":3,"sources":["a"],"names":[],"mappings":"AAA"}`, ErrInvalid},
		"open vlq":                 {`{"version":3,"sources":["a"],"names":[],"mappings":"g"}`, ErrInvalid},
		"long vlq":                 {`{"version":3,"sources":["a"],"names":[],"mappings":"gggggggggA"}`, ErrInvalid},
		"source oob":               {`{"version":3,"sources":["a"],"names":[],"mappings":"ACAA"}`, ErrInvalid},
		"negative src":             {`{"version":3,"sources":["a"],"names":[],"mappings":"ADAA"}`, ErrInvalid},
		"neg column":               {`{"version":3,"sources":["a"],"names":[],"mappings":"D"}`, ErrInvalid},
		"name oob":                 {`{"version":3,"sources":["a"],"names":[],"mappings":"AAAAC"}`, ErrInvalid},
		"two fields":               {`{"version":3,"sources":["a"],"names":[],"mappings":"AA"}`, ErrInvalid},
		"six fields":               {`{"version":3,"sources":["a"],"names":["n"],"mappings":"AAAAAA"}`, ErrInvalid},
		"not json":                 {`nope`, ErrInvalid},
		"json array":               {`[]`, ErrInvalid},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Parse([]byte(tc.raw), Limits{}); !errors.Is(err, tc.want) {
				t.Fatalf("err %v, want %v", err, tc.want)
			}
		})
	}
}

func TestParseLimits(t *testing.T) {
	if _, err := Parse([]byte(`{"version":3,"sources":["a"],"names":[],"mappings":"AAAA,CAAC,CAAC"}`), Limits{MaxSegments: 2}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("segment cap: %v", err)
	}
	// Line breaks count against the cap too, so a map of nothing but
	// semicolons cannot allocate without bound.
	raw := `{"version":3,"sources":[],"names":[],"mappings":"` + strings.Repeat(";", 100) + `"}`
	if _, err := Parse([]byte(raw), Limits{MaxSegments: 50}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("line cap: %v", err)
	}
	if _, err := Parse([]byte(raw), Limits{}); err != nil {
		t.Fatalf("empty lines under the default cap: %v", err)
	}
}

func TestHandWrittenMapping(t *testing.T) {
	// "AAAAA,IAAI;AACA":
	//   AAAAA  generated column 0 -> source 0, line 0, column 0, name 0
	//   IAAI   generated column +4 -> source column +4, no name
	//   ;      generated line 2, generated column back to 0
	//   AACA   source line +1, source column still 4
	// So line 1 columns 1 to 4 map to a.ts:1:1 (f), line 1 column 5 on to
	// a.ts:1:5, and line 2 to a.ts:2:5.
	m, err := Parse([]byte(`{"version":3,"sourceRoot":"src","sources":["a.ts"],"names":["f"],"mappings":"AAAAA,IAAI;AACA"}`), Limits{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		line, col int
		want      Position
		ok        bool
	}{
		{1, 1, Position{Source: "src/a.ts", Line: 1, Column: 1, Name: "f"}, true},
		{1, 3, Position{Source: "src/a.ts", Line: 1, Column: 1, Name: "f"}, true},
		{1, 5, Position{Source: "src/a.ts", Line: 1, Column: 5}, true},
		{1, 500, Position{Source: "src/a.ts", Line: 1, Column: 5}, true},
		{2, 9, Position{Source: "src/a.ts", Line: 2, Column: 5}, true},
		{3, 1, Position{}, false},
		{0, 1, Position{}, false},
		{1, 0, Position{}, false},
		{-1, -1, Position{}, false},
	} {
		got, ok := m.Lookup(tc.line, tc.col)
		if ok != tc.ok || got != tc.want {
			t.Errorf("Lookup(%d,%d) = %+v %v, want %+v %v", tc.line, tc.col, got, ok, tc.want, tc.ok)
		}
	}
}

func TestUnmappedSegmentsAndOrdering(t *testing.T) {
	// "IAAI,FAAF,K": column 4 maps to a.js:1:5, then F (-2) moves back to
	// column 2 and source column 2, then K (+5) is a one-field segment at
	// column 7 that maps to nothing. The out-of-order pair must be sorted.
	m, err := Parse([]byte(`{"version":3,"sources":["a.js"],"names":[],"mappings":"IAAI,FAAF,K"}`), Limits{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		col  int
		want Position
		ok   bool
	}{
		{1, Position{}, false},
		{3, Position{Source: "a.js", Line: 1, Column: 3}, true},
		{5, Position{Source: "a.js", Line: 1, Column: 5}, true},
		{8, Position{}, false},
	} {
		got, ok := m.Lookup(1, tc.col)
		if ok != tc.ok || got != tc.want {
			t.Errorf("Lookup(1,%d) = %+v %v, want %+v %v", tc.col, got, ok, tc.want, tc.ok)
		}
	}
}

func TestSourceRootAndXSSIPrefix(t *testing.T) {
	m, err := Parse([]byte(")]}'\n"+`{"version":3,"sourceRoot":"webpack:///","sources":["./src/a.ts","/abs/b.ts","https://cdn.example/c.ts"],"names":[],"mappings":"AAAA,CCAA,CCAA"}`), Limits{})
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for col := 1; col <= 3; col++ {
		p, _ := m.Lookup(1, col)
		got = append(got, p.Source)
	}
	want := []string{"webpack:///./src/a.ts", "/abs/b.ts", "https://cdn.example/c.ts"}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("source %d: %q, want %q", i, got[i], want[i])
		}
	}
}

func readFile(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// parseFlatOnly simulates a v0.8.0 rollback replica that rejects any map
// containing a "sections" key.
func parseFlatOnly(t *testing.T, raw []byte) *Map {
	t.Helper()
	trimmed := bytes.TrimPrefix(raw, []byte(")]}'"))
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		t.Fatalf("flat-only JSON unmarshal: %v", err)
	}
	if _, hasSections := doc["sections"]; hasSections {
		t.Fatalf("flattened output still contains a sections key: %s", raw)
	}
	m, err := Parse(raw, Limits{})
	if err != nil {
		t.Fatalf("flat-only parse failed: %v", err)
	}
	return m
}

func TestIndexMapMetroFixtureAndFlatten(t *testing.T) {
	raw := readFile(t, "testdata/metro.bundle.js.map")
	// Exercise XSSI prefix stripping on index maps too.
	withXSSI := append([]byte(")]}'\n"), raw...)

	direct, err := Parse(withXSSI, Limits{})
	if err != nil {
		t.Fatalf("Parse index map: %v", err)
	}
	if direct.Size() <= 0 {
		t.Fatalf("expected positive Size, got %d", direct.Size())
	}

	flatBytes, wasIndex, err := Flatten(withXSSI, Limits{})
	if err != nil {
		t.Fatalf("Flatten index map: %v", err)
	}
	if !wasIndex {
		t.Fatal("expected wasIndex=true for Metro index map")
	}

	var meta struct {
		Version int      `json:"version"`
		File    string   `json:"file"`
		DebugID string   `json:"debugId"`
		Sources []string `json:"sources"`
		Names   []string `json:"names"`
	}
	if err := json.Unmarshal(flatBytes, &meta); err != nil {
		t.Fatalf("unmarshal flattened metadata: %v", err)
	}
	if meta.Version != 3 || meta.File != "index.bundle.js" || meta.DebugID != "8f5c7b2e-4a1d-4e9b-9c3a-1f2e3d4c5b6a" {
		t.Fatalf("unexpected flattened metadata: %+v", meta)
	}
	// shared.ts and format appeared in both section 0 and section 1 and must be deduplicated.
	if len(meta.Sources) != 5 {
		t.Fatalf("expected 5 deduplicated sources, got %d: %v", len(meta.Sources), meta.Sources)
	}
	if len(meta.Names) != 5 {
		t.Fatalf("expected 5 deduplicated names, got %d: %v", len(meta.Names), meta.Names)
	}

	flat := parseFlatOnly(t, flatBytes)

	cases := []struct {
		line, col int
		want      Position
		ok        bool
	}{
		// Section 0, line 1
		{1, 1, Position{Source: "metro:///app/prelude.ts", Line: 1, Column: 1, Name: "boot"}, true},
		{1, 5, Position{Source: "metro:///app/prelude.ts", Line: 1, Column: 5}, true},
		// Section 0, line 2
		{2, 1, Position{Source: "metro:///app/prelude.ts", Line: 2, Column: 5}, true},
		{2, 6, Position{Source: "metro:///app/shared.ts", Line: 3, Column: 5, Name: "format"}, true},
		// Section 1, line 3 (starts at offset 2:0, replacing Section 0's trailing empty line)
		{3, 1, Position{Source: "metro:///app/shared.ts", Line: 1, Column: 1, Name: "format"}, true},
		{3, 6, Position{Source: "metro:///app/screen.tsx", Line: 2, Column: 1, Name: "renderScreen"}, true},
		// Section 2, line 3 (same line as Section 1, offset.column = 12 -> 1-based col 13)
		{3, 12, Position{Source: "metro:///app/screen.tsx", Line: 2, Column: 1, Name: "renderScreen"}, true},
		{3, 13, Position{Source: "/abs/crash.ts", Line: 1, Column: 1, Name: "explode"}, true},
		{3, 15, Position{Source: "/abs/crash.ts", Line: 1, Column: 1, Name: "explode"}, true},
		// Unmapped 1-field segment at shifted genCol 15 (1-based col 16)
		{3, 16, Position{}, false},
		// Section 2, line 4 (local line 1 must NOT be shifted by offset.column!)
		{4, 1, Position{Source: "/abs/crash.ts", Line: 2, Column: 1}, true},
		{4, 5, Position{Source: "/abs/crash.ts", Line: 2, Column: 5}, true},
		// Gap lines 5 and 6
		{5, 1, Position{}, false},
		{6, 1, Position{}, false},
		// Section 3, line 7 (offset 6:4 -> 1-based col 5)
		{7, 4, Position{}, false},
		{7, 5, Position{Source: "https://src.example/pkg/util.ts", Line: 1, Column: 1, Name: "helper"}, true},
		// Past end
		{8, 1, Position{}, false},
	}

	for _, tc := range cases {
		gotDirect, okDirect := direct.Lookup(tc.line, tc.col)
		if okDirect != tc.ok || gotDirect != tc.want {
			t.Errorf("direct Lookup(%d,%d) = %+v %v, want %+v %v", tc.line, tc.col, gotDirect, okDirect, tc.want, tc.ok)
		}
		gotFlat, okFlat := flat.Lookup(tc.line, tc.col)
		if okFlat != okDirect || gotFlat != gotDirect {
			t.Errorf("flat Lookup(%d,%d) = %+v %v, direct = %+v %v", tc.line, tc.col, gotFlat, okFlat, gotDirect, okDirect)
		}
	}
}

func TestFlattenPassthroughForFlatMap(t *testing.T) {
	raw := readFile(t, "testdata/simple.js.map")
	out, wasIndex, err := Flatten(raw, Limits{})
	if err != nil {
		t.Fatalf("Flatten flat map: %v", err)
	}
	if wasIndex {
		t.Fatal("expected wasIndex=false for flat map")
	}
	if !bytes.Equal(out, raw) {
		t.Fatal("flat map bytes were modified")
	}
}

func TestEmptyIndexMap(t *testing.T) {
	raw := []byte(`{"version":3,"file":"empty.js","sections":[]}`)
	m, err := Parse(raw, Limits{})
	if err != nil {
		t.Fatalf("Parse empty index map: %v", err)
	}
	if _, ok := m.Lookup(1, 1); ok {
		t.Fatal("empty index map resolved a position")
	}
	flatBytes, wasIndex, err := Flatten(raw, Limits{})
	if err != nil || !wasIndex {
		t.Fatalf("Flatten empty index map: wasIndex=%v err=%v", wasIndex, err)
	}
	flat := parseFlatOnly(t, flatBytes)
	if _, ok := flat.Lookup(1, 1); ok {
		t.Fatal("flattened empty map resolved a position")
	}
	if !bytes.Contains(flatBytes, []byte(`"sources":[]`)) || !bytes.Contains(flatBytes, []byte(`"names":[]`)) {
		t.Fatalf("expected non-null empty arrays in flattened JSON: %s", flatBytes)
	}
}

func TestIndexMapLimits(t *testing.T) {
	// Exceeding MaxSections.
	threeSections := `{"version":3,"sections":[` +
		`{"offset":{"line":0,"column":0},"map":{"version":3,"sources":["a"],"names":[],"mappings":"AAAA"}},` +
		`{"offset":{"line":1,"column":0},"map":{"version":3,"sources":["b"],"names":[],"mappings":"AAAA"}},` +
		`{"offset":{"line":2,"column":0},"map":{"version":3,"sources":["c"],"names":[],"mappings":"AAAA"}}` +
		`]}`
	if _, err := Parse([]byte(threeSections), Limits{MaxSections: 2}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("MaxSections: got %v, want ErrTooLarge", err)
	}
	// Aggregate segments across sections exceeding MaxSegments.
	if _, err := Parse([]byte(threeSections), Limits{MaxSegments: 2}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("aggregate MaxSegments: got %v, want ErrTooLarge", err)
	}
	// Huge offset.line gap must be bounded by MaxSegments without OOM.
	hugeGap := `{"version":3,"sections":[{"offset":{"line":100000000,"column":0},"map":{"version":3,"sources":["a"],"names":[],"mappings":"AAAA"}}]}`
	if _, err := Parse([]byte(hugeGap), Limits{MaxSegments: 1000}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("huge offset gap: got %v, want ErrTooLarge", err)
	}
}
