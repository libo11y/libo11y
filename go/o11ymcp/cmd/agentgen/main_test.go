package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExtractSnippetsAndDedent(t *testing.T) {
	src := `func example() {
	// snippet:begin demo
	x := 1
	if x > 0 {
		println(x)
	}
	// snippet:end demo
}
`
	got, err := extractSnippets("demo.go", "go", src)
	if err != nil {
		t.Fatalf("extractSnippets: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("len = %d, want 1", len(got))
	}
	if got[0].id != "demo" || got[0].lang != "go" {
		t.Fatalf("got %+v", got[0])
	}
	if !strings.HasPrefix(got[0].code, "x := 1\n") {
		t.Fatalf("unexpected dedented code:\n%s", got[0].code)
	}
}

func TestParseSnippetMarkerStyles(t *testing.T) {
	for _, tc := range []struct {
		line string
		want string
	}{
		{"    // snippet:begin go-setup", "go-setup"},
		{"  # snippet:begin python-setup", "python-setup"},
		{"    /* snippet:begin c-setup */", "c-setup"},
	} {
		got, ok := parseSnippetMarker(tc.line, "snippet:begin")
		if !ok || got != tc.want {
			t.Errorf("parseSnippetMarker(%q) = (%q, %v), want (%q, true)", tc.line, got, ok, tc.want)
		}
	}
}

func TestLLMsIndexHeaderLinksSiteResources(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("# libo11y\n\nObservability libraries.\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	index, _, err := buildLLMsFiles(root)
	if err != nil {
		t.Fatalf("buildLLMsFiles: %v", err)
	}
	header, _, _ := strings.Cut(index, "\n## ")
	for _, want := range []string{
		"Hosted MCP server: https://mcp.o11y.ing.",
		"Full corpus: https://o11y.ing/llms-full.txt.",
		"Changes feed: https://o11y.ing/changes/ lists every release with a one-sentence summary.",
	} {
		if !strings.Contains(header, want) {
			t.Errorf("llms.txt header missing %q:\n%s", want, header)
		}
	}
}
