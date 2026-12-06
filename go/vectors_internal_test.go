package o11y

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

// updateVectors rewrites the committed vectors instead of checking them:
// go test -run TestVectors -update-vectors .
var updateVectors = flag.Bool("update-vectors", false, "rewrite conformance/vectors from this implementation")

// vectorsDir holds the values every libo11y implementation must reproduce
// exactly. See conformance/README.md.
const vectorsDir = "../conformance/vectors"

// checkVector compares the JSON rendering of v with the committed file
// name, or rewrites the file under -update-vectors.
func checkVector(t *testing.T, name string, v any) {
	t.Helper()
	if _, err := os.Stat("../go.work"); err != nil {
		t.Skip("conformance vectors live beside the go module; skipped outside the repository")
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(vectorsDir, name)
	if *updateVectors {
		if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run go test -run TestVectors -update-vectors . to create it)", err)
	}
	if !bytes.Equal(buf.Bytes(), want) {
		t.Errorf("%s is stale or this implementation changed its output; diff it against:\n%s", path, buf.String())
	}
}

// piiCase is one PII hash vector. Value is the input as JSON; Kind says
// how the implementation must read it.
type piiCase struct {
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Value     any    `json:"value"`
	Canonical string `json:"canonical"`
	Token     string `json:"token"`
}

// deepMap nests depth maps, the innermost holding a string leaf.
func deepMap(depth int) any {
	var v any = "leaf"
	for range depth {
		v = map[string]any{"n": v}
	}
	return v
}

func TestVectorsPIIHash(t *testing.T) {
	key := make([]byte, minPIIHashKeyLen)
	for i := range key {
		key[i] = byte(i)
	}
	p := &sensitivityPolicy{pii: PIIHash, key: key}

	attrCases := []struct {
		name, kind string
		attr       attribute.Value
	}{
		{"email", "string", attribute.StringValue("alice@example.com")},
		{"empty string", "string", attribute.StringValue("")},
		{"non-ascii string", "string", attribute.StringValue("café 日本 🎉")},
		{"html in a scalar stays raw", "string", attribute.StringValue("<a href='x'>&amp;</a>")},
		{"zero", "int", attribute.Int64Value(0)},
		{"negative int", "int", attribute.Int64Value(-42)},
		{"largest safe int", "int", attribute.Int64Value(9007199254740991)},
		{"tenth", "float", attribute.Float64Value(0.1)},
		{"small negative float", "float", attribute.Float64Value(-2.5e-7)},
		{"float below the exponent threshold", "float", attribute.Float64Value(1e-5)},
		{"float with a fraction", "float", attribute.Float64Value(123456.789)},
		{"float past six digits", "float", attribute.Float64Value(1234567.5)},
		{"float past the safe range", "float", attribute.Float64Value(1e21)},
		{"largest float", "float", attribute.Float64Value(1.7976931348623157e308)},
		{"true", "bool", attribute.BoolValue(true)},
		{"false", "bool", attribute.BoolValue(false)},
		{"string array", "string_array", attribute.StringSliceValue([]string{"10.0.0.1", "10.0.0.2"})},
		{"html-escaped array members", "string_array", attribute.StringSliceValue([]string{"<a&b>", "\u2028\u2029"})},
		{"control characters in an array", "string_array", attribute.StringSliceValue([]string{"\b\f\u0001\t\n\"\\"})},
		{"empty array", "string_array", attribute.StringSliceValue([]string{})},
		// The walk spends one node on the array and one on each element, from a
		// budget of compositeWalkBudget (2048): 2047 elements fit, and the
		// 2048th renders as the truncation marker.
		{"string array at the walk budget", "string_array", attribute.StringSliceValue(cycledStrings(compositeWalkBudget - 1))},
		{"string array past the walk budget", "string_array", attribute.StringSliceValue(cycledStrings(compositeWalkBudget))},
		{"int array", "int_array", attribute.Int64SliceValue([]int64{1, 2, 3})},
		{"float array", "float_array", attribute.Float64SliceValue([]float64{0.5, 1e-7})},
		{"bool array", "bool_array", attribute.BoolSliceValue([]bool{true, false})},
	}
	cases := make([]piiCase, 0, len(attrCases)+6)
	for _, c := range attrCases {
		canonical := canonicalAttr(c.attr)
		cases = append(cases, piiCase{c.name, c.kind, c.attr.AsInterface(), canonical, p.token(canonical)})
	}

	// Composite payloads, as a log record carries them. The bytes case
	// gives its input as standard base64; every other value is its input.
	bytesInput := []byte{0, 1, 2, 3, 255}
	cases = append(cases, piiCase{"bytes", "bytes", base64.StdEncoding.EncodeToString(bytesInput), canonicalAny(bytesInput), p.token(canonicalAny(bytesInput))})
	wide := make([]any, 2100)
	for i := range wide {
		wide[i] = "x"
	}
	anyCases := []struct {
		name  string
		input any
	}{
		{"map with unsorted keys", map[string]any{"b": "2", "a": "x"}},
		// Go sorts keys by UTF-8 bytes. JSON.stringify puts integer-like
		// keys first, and a UTF-16 sort puts U+1F600 before U+FF61.
		{"map keys in utf-8 byte order", map[string]any{"10": "a", "2": "b", "a": "c", "\uff61": "d", "😀": "e"}},
		{"nested map with an array", map[string]any{"z": map[string]any{"y": []any{int64(1), "<"}}, "a": true}},
		{"map nested past the depth limit", deepMap(20)},
		{"array past the walk budget", map[string]any{"a": wide}},
	}
	for _, c := range anyCases {
		canonical := canonicalAny(c.input)
		cases = append(cases, piiCase{c.name, "map", c.input, canonical, p.token(canonical)})
	}

	checkVector(t, "pii-hash.json", struct {
		KeyHex string    `json:"key_hex"`
		Cases  []piiCase `json:"cases"`
	}{"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", cases})
}

func TestVectorsInstanceID(t *testing.T) {
	type idCase struct {
		Name      string `json:"name"`
		PodUID    string `json:"k8s_pod_uid"`
		PodName   string `json:"k8s_pod_name"`
		Namespace string `json:"k8s_namespace_name"`
		Want      string `json:"want"`
	}
	cases := []idCase{
		{Name: "pod uid", PodUID: "0f0c5e8e-3b8a-4c1e-9d3a-2f6b7a1c9e42"},
		{Name: "pod uid wins over the name", PodUID: "0f0c5e8e-3b8a-4c1e-9d3a-2f6b7a1c9e42", PodName: "lor-portal-0", Namespace: "lor-portal"},
		{Name: "namespace and pod name", PodName: "lor-site-7d9f8-abcde", Namespace: "lor-site"},
		{Name: "pod name without a namespace", PodName: "lor-site-7d9f8-abcde"},
	}
	for i := range cases {
		cases[i].Want = instanceIDFor(cases[i].PodUID, cases[i].PodName, cases[i].Namespace)
	}
	checkVector(t, "instance-id.json", cases)
}

func TestVectorsEndpointSanitize(t *testing.T) {
	type endpointCase struct {
		In   string `json:"in"`
		Want string `json:"want"`
	}
	inputs := []string{
		"https://user:tok3n@collector.example:4318/v1?api_key=k3y#frag",
		"http://collector.example:4318",
		"collector.example:4317",
		"user:pw@collector.example:4317",
		"https://collector.example/?",
		"https://[::1]:4318/v1",
		"://bad",
		"http://%zz",
		"https://AbC/x+y@collector.example:4318",
		"AbC/x+y@collector.example:4317",
		"https://user:/s3cr3t@collector.example",
		"https://user:12?ab@collector.example:4318",
		"https://u:p@x/y@collector.example",
		"https://u:p@ss?word@collector.example:4318",
		"https://u:S3cr3t@abc?x@collector.example:4318/v1",
		"u:p@ss?word@collector.example:4317",
		// Go's url.URL.String keeps what a WHATWG URL parser would
		// normalize: host case, default ports, dot segments, IDNA.
		"https://Collector.Example:443/a/../b",
		"https://bücher.example/v1",
		"https://collector.example/a b",
		"HTTPS://collector.example",
		"https://tok@collector.example",
		"",
	}
	cases := make([]endpointCase, len(inputs))
	for i, in := range inputs {
		cases[i] = endpointCase{in, sanitizeEndpoint(in)}
	}
	checkVector(t, "endpoint-sanitize.json", cases)
}

func TestVectorsDetachedCarrier(t *testing.T) {
	type encodeCase struct {
		Name            string `json:"name"`
		TraceID         string `json:"trace_id"`
		SpanID          string `json:"span_id"`
		TraceFlags      int    `json:"trace_flags"`
		Tracestate      string `json:"tracestate"`
		Baggage         string `json:"baggage"`
		WantText        string `json:"want_text"`
		WantZero        bool   `json:"want_zero"`
		WantTraceparent string `json:"want_traceparent"`
		WantTracestate  string `json:"want_tracestate"`
		WantBaggage     string `json:"want_baggage"`
	}
	type parseCase struct {
		Name            string `json:"name"`
		In              string `json:"in"`
		WantError       bool   `json:"want_error"`
		WantZero        bool   `json:"want_zero"`
		WantText        string `json:"want_text"`
		WantTraceparent string `json:"want_traceparent"`
		WantTracestate  string `json:"want_tracestate"`
		WantBaggage     string `json:"want_baggage"`
		WantTraceID     string `json:"want_trace_id"`
		WantSpanID      string `json:"want_span_id"`
		WantTraceFlags  int    `json:"want_trace_flags"`
	}

	const (
		sampleTraceID = "0af7651916cd43dd8448eb211c80319c"
		sampleSpanID  = "b7ad6b7169203331"
		sampleTP      = "00-" + sampleTraceID + "-" + sampleSpanID + "-01"
	)

	makeSpanContext := func(traceIDHex, spanIDHex string, flags int, tsRaw string) trace.SpanContext {
		t.Helper()
		tid, err := trace.TraceIDFromHex(traceIDHex)
		if err != nil {
			t.Fatalf("TraceIDFromHex(%q): %v", traceIDHex, err)
		}
		sid, err := trace.SpanIDFromHex(spanIDHex)
		if err != nil {
			t.Fatalf("SpanIDFromHex(%q): %v", spanIDHex, err)
		}
		var ts trace.TraceState
		if tsRaw != "" {
			ts, err = trace.ParseTraceState(tsRaw)
			if err != nil {
				t.Fatalf("ParseTraceState(%q): %v", tsRaw, err)
			}
		}
		return trace.NewSpanContext(trace.SpanContextConfig{
			TraceID:    tid,
			SpanID:     sid,
			TraceFlags: trace.TraceFlags(flags),
			TraceState: ts,
			Remote:     true,
		})
	}

	// Build a valid W3C tracestate whose URL-encoded size exceeds 32 KiB
	// because '/' triples to '%2F'.
	tsMembers := make([]string, 0, 32)
	for i := range 32 {
		tsMembers = append(tsMembers, fmt.Sprintf("k%02d%s=%s", i, strings.Repeat("/", 253), strings.Repeat("/", 256)))
	}
	hugeTracestate := strings.Join(tsMembers, ",")

	// Build a baggage string whose URL-encoded size exceeds 32 KiB on its own
	// ('/' triples to '%2F', so 12000 '/' chars encode to 36000 bytes).
	hugeBaggage := "k=" + strings.Repeat("/", 12000)

	encodeInputs := []struct {
		name       string
		traceID    string
		spanID     string
		traceFlags int
		tracestate string
		baggage    string
	}{
		{
			name: "zero carrier",
		},
		{
			name:       "basic sampled traceparent",
			traceID:    sampleTraceID,
			spanID:     sampleSpanID,
			traceFlags: 1,
		},
		{
			name:       "basic unsampled traceparent",
			traceID:    sampleTraceID,
			spanID:     sampleSpanID,
			traceFlags: 0,
		},
		{
			name:       "traceparent and tracestate with special punctuation",
			traceID:    sampleTraceID,
			spanID:     sampleSpanID,
			traceFlags: 1,
			tracestate: "vendor=a~b!c'd(e)f*g,other=x-y_z.1",
		},
		{
			name:       "traceparent, tracestate, and baggage with spaces and punctuation",
			traceID:    sampleTraceID,
			spanID:     sampleSpanID,
			traceFlags: 1,
			tracestate: "vendor=a~b!c'd(e)f*g",
			baggage:    "tenant=acme%20corp,region=eu-west-1;p=a!b(c)*d~e'f,note=hello world",
		},
		{
			name:       "over 32 KiB drops tracestate first keeping baggage",
			traceID:    sampleTraceID,
			spanID:     sampleSpanID,
			traceFlags: 1,
			tracestate: hugeTracestate,
			baggage:    "tenant=acme",
		},
		{
			name:       "over 32 KiB drops tracestate then baggage keeping traceparent",
			traceID:    sampleTraceID,
			spanID:     sampleSpanID,
			traceFlags: 1,
			tracestate: "vendor=abc",
			baggage:    hugeBaggage,
		},
	}

	encCases := make([]encodeCase, 0, len(encodeInputs))
	for _, tc := range encodeInputs {
		var c Carrier
		if tc.traceID != "" {
			c = newCarrier(makeSpanContext(tc.traceID, tc.spanID, tc.traceFlags, tc.tracestate), tc.baggage)
		}
		encCases = append(encCases, encodeCase{
			Name:            tc.name,
			TraceID:         tc.traceID,
			SpanID:          tc.spanID,
			TraceFlags:      tc.traceFlags,
			Tracestate:      tc.tracestate,
			Baggage:         tc.baggage,
			WantText:        c.encode(),
			WantZero:        c.IsZero(),
			WantTraceparent: c.traceparent,
			WantTracestate:  c.tracestate,
			WantBaggage:     c.baggage,
		})
	}

	// Build 70 valid W3C baggage members (exceeds 64-member limit, under 8192 bytes).
	seventyMembers := make([]string, 0, 70)
	for i := range 70 {
		seventyMembers = append(seventyMembers, fmt.Sprintf("k%02d=v%02d", i, i))
	}
	seventyBaggage := strings.Join(seventyMembers, ",")

	// Build baggage over 8192 bytes (under 32 KiB total query string).
	fortyLongMembers := make([]string, 0, 40)
	for i := range 40 {
		fortyLongMembers = append(fortyLongMembers, fmt.Sprintf("k%02d=%s", i, strings.Repeat("v", 250)))
	}
	over8192Baggage := strings.Join(fortyLongMembers, ",")

	// Build a raw query string <= 32 KiB whose tracestate uses unescaped '/'
	// characters that triple to '%2F' on re-encoding and exceed 32 KiB.
	// 32 members * ~500 bytes = ~16 KiB raw input, ~48 KiB re-encoded.
	reboundTSMembers := make([]string, 0, 32)
	for i := range 32 {
		reboundTSMembers = append(reboundTSMembers, fmt.Sprintf("k%02d%s=%s", i, strings.Repeat("/", 253), strings.Repeat("/", 256)))
	}
	reboundInput := "traceparent=" + sampleTP + "&tracestate=" + strings.Join(reboundTSMembers, ",") + "&baggage=tenant%3Dacme"

	// Exact 32768-byte valid input: traceparent + padding in an ignored query param.
	exactLimitPrefix := "traceparent=" + sampleTP + "&pad="
	exactLimitInput := exactLimitPrefix + strings.Repeat("a", maxCarrierText-len(exactLimitPrefix))

	parseInputs := []struct {
		name string
		in   string
	}{
		{
			name: "empty input yields zero carrier",
			in:   "",
		},
		{
			name: "malformed query string",
			in:   "%zz",
		},
		{
			name: "input exceeding 32 KiB limit",
			in:   "traceparent=" + strings.Repeat("a", maxCarrierText+1-len("traceparent=")),
		},
		{
			name: "missing traceparent",
			in:   "baggage=a%3Db",
		},
		{
			name: "invalid traceparent",
			in:   "traceparent=00-xyz",
		},
		{
			name: "all-zero trace id rejected",
			in:   "traceparent=00-00000000000000000000000000000000-" + sampleSpanID + "-01",
		},
		{
			name: "basic valid traceparent",
			in:   "traceparent=" + sampleTP,
		},
		{
			name: "re-canonicalizes query order, unknown params, tracestate whitespace, and future traceparent version",
			in:   "extra=ignored&traceparent=01-" + sampleTraceID + "-" + sampleSpanID + "-01-ff&tracestate=%20vendor%3Dabc%20%2C%20other%3Dxyz%20&baggage=tenant%3Dacme%2520corp",
		},
		{
			name: "exact 32 KiB limit accepted",
			in:   exactLimitInput,
		},
		{
			name: "input under 32 KiB whose re-encoded tracestate exceeds 32 KiB drops tracestate keeping baggage",
			in:   reboundInput,
		},
		{
			name: "preserves baggage whitespace while sorting query keys and encoding spaces as plus",
			in:   "traceparent=" + sampleTP + "&tracestate=vendor%3Dabc&baggage=%20a%3D1%20%2C%20b%3D2%20",
		},
		{
			name: "clean duplicate baggage keys preserved verbatim",
			in:   "traceparent=" + sampleTP + "&" + url.Values{"baggage": {"a=1,a=2"}}.Encode(),
		},
		{
			name: "malformed baggage members skipped while valid members kept in original order",
			in:   "traceparent=" + sampleTP + "&" + url.Values{"baggage": {"c=3,a=1,===,b=2"}}.Encode(),
		},
		{
			name: "duplicate baggage key keeps last valid member alongside malformed member",
			in:   "traceparent=" + sampleTP + "&" + url.Values{"baggage": {"a=1,a=2,===,b=3"}}.Encode(),
		},
		{
			name: "duplicate baggage key recovery keeps first raw segment matching canonical winner",
			in:   "traceparent=" + sampleTP + "&" + url.Values{"baggage": {"a=1,b=2,a=%31,==="}}.Encode(),
		},
		{
			name: "all-invalid baggage dropped keeping traceparent and tracestate",
			in:   "traceparent=" + sampleTP + "&tracestate=vendor%3Dabc&baggage=%3D%3D%3D",
		},
		{
			name: "over 64 baggage members truncated to first 64 keeping traceparent and tracestate",
			in:   "traceparent=" + sampleTP + "&tracestate=vendor%3Dabc&" + url.Values{"baggage": {seventyBaggage}}.Encode(),
		},
		{
			name: "over 8192 bytes baggage dropped whole keeping traceparent and tracestate",
			in:   "traceparent=" + sampleTP + "&tracestate=vendor%3Dabc&" + url.Values{"baggage": {over8192Baggage}}.Encode(),
		},
	}

	pCases := make([]parseCase, 0, len(parseInputs))
	for _, tc := range parseInputs {
		var c Carrier
		err := c.UnmarshalText([]byte(tc.in))
		pc := parseCase{
			Name:      tc.name,
			In:        tc.in,
			WantError: err != nil,
		}
		if err == nil {
			pc.WantZero = c.IsZero()
			pc.WantText = c.encode()
			pc.WantTraceparent = c.traceparent
			pc.WantTracestate = c.tracestate
			pc.WantBaggage = c.baggage
			if sc := c.SpanContext(); sc.IsValid() {
				pc.WantTraceID = sc.TraceID().String()
				pc.WantSpanID = sc.SpanID().String()
				pc.WantTraceFlags = int(sc.TraceFlags())
			}
		}
		pCases = append(pCases, pc)
	}

	checkVector(t, "detached-carrier.json", struct {
		MaxBytes    int          `json:"max_bytes"`
		EncodeCases []encodeCase `json:"encode_cases"`
		ParseCases  []parseCase  `json:"parse_cases"`
	}{
		MaxBytes:    maxCarrierText,
		EncodeCases: encCases,
		ParseCases:  pCases,
	})
}

// cycledStrings returns n one-character strings cycling through a short
// alphabet, so neighbouring elements differ and a vector stays small.
func cycledStrings(n int) []string {
	const alphabet = "abcdefghij"
	out := make([]string, n)
	for i := range out {
		out[i] = string(alphabet[i%len(alphabet)])
	}
	return out
}
