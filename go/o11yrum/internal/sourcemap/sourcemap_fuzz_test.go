package sourcemap

import (
	"errors"
	"os"
	"testing"
)

// FuzzParse checks that no input makes Parse or Lookup panic. CI runs the
// seed corpus only; run it longer locally with -fuzz FuzzParse.
func FuzzParse(f *testing.F) {
	if raw, err := os.ReadFile("testdata/simple.js.map"); err == nil {
		f.Add(raw)
	}
	if raw, err := os.ReadFile("testdata/metro.bundle.js.map"); err == nil {
		f.Add(raw)
	}
	for _, s := range []string{
		`{"version":3,"sources":["a"],"names":["f"],"mappings":"AAAAA,IAAI;AACA"}`,
		`{"version":3,"sources":["a.js"],"names":[],"mappings":"IAAI,FAAF,K"}`,
		`{"version":3,"sections":[]}`,
		`{"version":3,"sections":null}`,
		`{"version":3,"sources":["a"],"names":[],"mappings":"gggggggggA"}`,
		`{"version":3,"sources":[],"names":[],"mappings":";;;;"}`,
		")]}'\n" + `{"version":3,"sourceRoot":"r","sources":["a"],"names":[],"mappings":"AAAA"}`,
	} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, raw []byte) {
		lim := Limits{MaxSegments: 100_000, MaxSections: 1_000}
		m, err := Parse(raw, lim)
		if err != nil {
			return
		}
		flat, wasIndex, err := Flatten(raw, lim)
		if errors.Is(err, ErrOutputTooLarge) {
			return
		}
		if err != nil {
			t.Fatalf("Flatten failed after Parse succeeded: %v", err)
		}
		var fm *Map
		if wasIndex {
			fm, err = Parse(flat, lim)
			if err != nil {
				t.Fatalf("Parse(Flatten) failed: %v", err)
			}
		}
		for line := -1; line <= 50; line++ {
			for col := -1; col <= 200; col++ {
				p, ok := m.Lookup(line, col)
				if ok && (p.Line < 1 || p.Column < 1) {
					t.Fatalf("Lookup(%d,%d) returned %+v", line, col, p)
				}
				if fm != nil {
					fp, fok := fm.Lookup(line, col)
					if fok != ok || fp != p {
						t.Fatalf("Lookup(%d,%d) mismatch: index=%+v/%v flat=%+v/%v", line, col, p, ok, fp, fok)
					}
				}
			}
		}
	})
}
