package o11yrum

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/pdata/plog"
)

func TestTrustedIngressConfigDefaultsAndClone(t *testing.T) {
	cfg, err := ParseConfig([]byte(`
edge:
  trusted_ingresses:
    - name: teeming-staging
      listen: ":8081"
      trusted_proxies: ["10.40.0.0/16"]
      country_header: "CF-IPCountry"
      secret_file: "edge-secret"
apps:
  - service_name: teeming-web
    origins: ["https://staging.teeming.io"]
`))
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Edge.TrustedIngresses) != 1 {
		t.Fatalf("got %d trusted ingresses", len(cfg.Edge.TrustedIngresses))
	}
	ing := cfg.Edge.TrustedIngresses[0]
	if ing.ForwardedHeader != "X-Forwarded-For" {
		t.Errorf("forwarded_header default = %q, want X-Forwarded-For", ing.ForwardedHeader)
	}
	if ing.SecretHeader != "X-O11y-Edge-Secret" {
		t.Errorf("secret_header default = %q, want X-O11y-Edge-Secret", ing.SecretHeader)
	}
	cloned := cfg.clone()
	cloned.Edge.TrustedIngresses[0].TrustedProxies[0] = "192.0.2.0/24"
	if cfg.Edge.TrustedIngresses[0].TrustedProxies[0] != "10.40.0.0/16" {
		t.Fatal("clone shared trusted_ingresses.trusted_proxies slice")
	}
}

func TestTrustedIngressConfigValidation(t *testing.T) {
	const baseApp = "apps:\n  - {service_name: a, origins: [\"https://a.example\"]}\n"
	for name, tc := range map[string]struct{ yaml, want string }{
		"unknown field": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f, bogus: 1}\n" + baseApp,
			"field bogus not found",
		},
		"empty name": {
			"edge:\n  trusted_ingresses:\n    - {name: \"\", listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"name must be non-empty",
		},
		"whitespace name": {
			"edge:\n  trusted_ingresses:\n    - {name: \" s \", listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"name must be non-empty",
		},
		"duplicate name": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n    - {name: s, listen: \":8082\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"duplicate name \"s\"",
		},
		"missing listen": {
			"edge:\n  trusted_ingresses:\n    - {name: s, trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"listen is required",
		},
		"invalid listen": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \"nope\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"edge.trusted_ingresses[s].listen",
		},
		"overlap primary listen": {
			"listen: \":8080\"\nedge:\n  trusted_ingresses:\n    - {name: s, listen: \"127.0.0.1:8080\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"overlaps listen",
		},
		"overlap replay read": {
			"replay: {read_listen: \"127.0.0.1:9090\", read_token_file: rt}\nedge:\n  trusted_ingresses:\n    - {name: s, listen: \":9090\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"overlaps replay.read_listen",
		},
		"overlap pprof": {
			"telemetry: {pprof_listen: \"127.0.0.1:6060\"}\nedge:\n  trusted_ingresses:\n    - {name: s, listen: \"0.0.0.0:6060\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"overlaps telemetry.pprof_listen",
		},
		"overlap sibling ingress": {
			"edge:\n  trusted_ingresses:\n    - {name: s1, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n    - {name: s2, listen: \"127.0.0.1:8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_file: f}\n" + baseApp,
			"overlaps edge.trusted_ingresses[s1].listen",
		},
		"empty proxies": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", secret_file: f}\n" + baseApp,
			"trusted_proxies must not be empty",
		},
		"invalid cidr": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/33\"], secret_file: f}\n" + baseApp,
			"not a CIDR",
		},
		"forwarded rejected": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], forwarded_header: \"forwarded\", secret_file: f}\n" + baseApp,
			"RFC 7239 Forwarded",
		},
		"bad forwarded header": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], forwarded_header: \"Bad Header\", secret_file: f}\n" + baseApp,
			"not a valid HTTP header name",
		},
		"bad country header": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], country_header: \"Bad Header\", secret_file: f}\n" + baseApp,
			"not a valid HTTP header name",
		},
		"authorization secret header": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_header: \"Authorization\", secret_file: f}\n" + baseApp,
			"secret_header \"Authorization\" is refused",
		},
		"cookie secret header lowercase": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_header: \"cookie\", secret_file: f}\n" + baseApp,
			"secret_header \"cookie\" is refused",
		},
		"traceparent secret header": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_header: \"Traceparent\", secret_file: f}\n" + baseApp,
			"secret_header \"Traceparent\" is refused",
		},
		"tracestate secret header": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_header: \"tracestate\", secret_file: f}\n" + baseApp,
			"secret_header \"tracestate\" is refused",
		},
		"baggage secret header": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_header: \"Baggage\", secret_file: f}\n" + baseApp,
			"secret_header \"Baggage\" is refused",
		},
		"server-timing secret header": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_header: \"Server-Timing\", secret_file: f}\n" + baseApp,
			"secret_header \"Server-Timing\" is refused",
		},
		"secret header equals forwarded": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], secret_header: \"x-forwarded-for\", secret_file: f}\n" + baseApp,
			"must differ from forwarded_header",
		},
		"secret header equals country": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"], country_header: \"CF-IPCountry\", secret_header: \"cf-ipcountry\", secret_file: f}\n" + baseApp,
			"must differ from country_header",
		},
		"missing secret file": {
			"edge:\n  trusted_ingresses:\n    - {name: s, listen: \":8081\", trusted_proxies: [\"10.0.0.0/8\"]}\n" + baseApp,
			"secret_file is required",
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := ParseConfig([]byte(tc.yaml))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want mention of %q", err, tc.want)
			}
		})
	}
}

func TestNewHandlerTrustedIngressSecretFile(t *testing.T) {
	for name, tc := range map[string]struct{ content, want string }{
		"missing": {"", "edge-secret"},
		"blank":   {"   \n\t ", "empty"},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if tc.content != "" {
				writeFile(t, filepath.Join(dir, "edge-secret"), tc.content)
			}
			writeFile(t, filepath.Join(dir, "gateway.yaml"), `
edge:
  trusted_ingresses:
    - name: teeming-staging
      listen: ":8081"
      trusted_proxies: ["10.40.0.0/16"]
      secret_file: edge-secret
apps:
  - service_name: teeming-web
    origins: ["https://staging.teeming.io"]
`)
			cfg, err := LoadConfig(filepath.Join(dir, "gateway.yaml"))
			if err != nil {
				t.Fatalf("ParseConfig must not read secret_file: %v", err)
			}
			if _, err := NewHandler(WithConfig(cfg)); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want mention of %q", err, tc.want)
			}
		})
	}
}

func newAinsliesTrustedEdgeFixture(t *testing.T) (*Handler, http.Handler, *recordingSink, *MetricProducer, string) {
	t.Helper()
	dir := t.TempDir()
	secretPath := filepath.Join(dir, "teeming-staging-edge-secret")
	writeFile(t, secretPath, "staging-hop-secret-v1\n")
	writeFile(t, filepath.Join(dir, "upload-token"), "ci-upload-token\n")
	writeFile(t, filepath.Join(dir, "gateway.yaml"), `
listen: ":8080"
edge:
  rate_limit_per_minute: 2
  trusted_proxies: ["10.40.0.0/16"]
  country:
    header: CF-IPCountry
    trusted_from: ["173.245.48.0/20"]
  trusted_ingresses:
    - name: teeming-staging
      listen: ":8081"
      trusted_proxies: ["10.40.0.0/16"]
      forwarded_header: X-Forwarded-For
      country_header: CF-IPCountry
      secret_header: X-O11y-Edge-Secret
      secret_file: teeming-staging-edge-secret
sourcemaps:
  max_upload_bytes: 65536
object_store:
  filesystem:
    root: maps
apps:
  - service_name: teeming-web
    origins: ["https://staging.teeming.io"]
    sourcemaps:
      upload_token_file: upload-token
`)
	cfg, err := LoadConfig(filepath.Join(dir, "gateway.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	sink := &recordingSink{}
	producer := NewMetricProducer()
	h, err := NewHandler(
		WithConfig(cfg),
		WithSinks(sink),
		WithMetricProducer(producer),
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.Close() })
	ingHandler, err := h.TrustedIngressHandler("teeming-staging")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.TrustedIngressHandler("unknown"); err == nil {
		t.Fatal("expected error for unknown trusted ingress name")
	}
	return h, ingHandler, sink, producer, secretPath
}

func viewSummaryLogsFor(service string) plog.Logs {
	ld := plog.NewLogs()
	rl := ld.ResourceLogs().AppendEmpty()
	rl.Resource().Attributes().PutStr("service.name", service)
	lr := rl.ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	summaryRecord(lr)
	lr.Attributes().PutDouble("o11y.rum.summary.lcp.value", 1.2)
	return ld
}

func TestTrustedIngressEndToEnd(t *testing.T) {
	primary, trusted, sink, producer, secretPath := newAinsliesTrustedEdgeFixture(t)
	body := logsBody(t, viewSummaryLogsFor("teeming-web"))

	t.Run("valid secret and tunnel CIDR enriches country and hashes visitor IP", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/_o11y/v1/logs", bytes.NewReader(body))
		req.RemoteAddr = "10.40.12.34:41234"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "https://staging.teeming.io")
		req.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
		// Forged left IP + real visitor + tunnel hop on the right: must pick 198.51.100.7.
		req.Header.Set("X-Forwarded-For", "1.1.1.1, 198.51.100.7, 10.40.12.99")
		req.Header.Set("CF-IPCountry", "de")
		w := httptest.NewRecorder()
		trusted.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body)
		}
		if req.Header.Get("X-O11y-Edge-Secret") != "" {
			t.Fatal("secret header was not stripped from request")
		}
		if sink.count() != 1 {
			t.Fatalf("sink batches = %d, want 1", sink.count())
		}
		resAttrs := sink.batches[0].Logs.ResourceLogs().At(0).Resource().Attributes()
		if v, ok := resAttrs.Get("geo.country.iso_code"); !ok || v.Str() != "DE" {
			t.Fatalf("geo.country.iso_code = %v (%v), want DE", v, ok)
		}
		// Derived vital metric must also carry geo.country.iso_code=DE.
		sms, err := producer.Produce(context.Background())
		if err != nil {
			t.Fatalf("producer.Produce: %v", err)
		}
		got := flatten(sms)
		foundCountry := false
		for k, n := range got {
			if strings.HasPrefix(k, "o11y.rum.vital.lcp{") && strings.Contains(k, "geo.country.iso_code=DE") && n >= 1 {
				foundCountry = true
				break
			}
		}
		if !foundCountry {
			t.Errorf("derived o11y.rum.vital.lcp missing geo.country.iso_code=DE: %v", got)
		}

		// Rate limit keys per visitor IP (limit 2/min): second request for 198.51.100.7
		// succeeds, third gets 429, while a distinct visitor 198.51.100.8 succeeds.
		sendFor := func(visitor string) int {
			r := httptest.NewRequest(http.MethodPost, "/_o11y/v1/logs", bytes.NewReader(body))
			r.RemoteAddr = "10.40.12.34:41235"
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Origin", "https://staging.teeming.io")
			r.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
			r.Header.Set("X-Forwarded-For", visitor)
			rr := httptest.NewRecorder()
			trusted.ServeHTTP(rr, r)
			return rr.Code
		}
		if code := sendFor("198.51.100.7"); code != http.StatusOK {
			t.Fatalf("second request for visitor 7: %d, want 200", code)
		}
		if code := sendFor("198.51.100.7"); code != http.StatusTooManyRequests {
			t.Fatalf("third request for visitor 7: %d, want 429", code)
		}
		if code := sendFor("198.51.100.8"); code != http.StatusOK {
			t.Fatalf("first request for distinct visitor 8: %d, want 200", code)
		}
	})

	t.Run("OPTIONS preflight succeeds with valid secret and CIDR even without XFF", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodOptions, "/_o11y/v1/logs", nil)
		req.RemoteAddr = "10.40.1.5:1234"
		req.Header.Set("Origin", "https://staging.teeming.io")
		req.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
		w := httptest.NewRecorder()
		trusted.ServeHTTP(w, req)
		if w.Code != http.StatusNoContent {
			t.Fatalf("status = %d, want 204", w.Code)
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); got != "https://staging.teeming.io" {
			t.Errorf("ACAO = %q, want https://staging.teeming.io", got)
		}
		if got := w.Header().Get("Access-Control-Allow-Methods"); !strings.Contains(got, "POST") {
			t.Errorf("ACAM = %q", got)
		}
	})

	t.Run("missing wrong or duplicate secret returns 401 and never falls through", func(t *testing.T) {
		for name, secrets := range map[string][]string{
			"missing":   nil,
			"empty":     {""},
			"wrong":     {"wrong-secret"},
			"duplicate": {"staging-hop-secret-v1", "staging-hop-secret-v1"},
		} {
			for _, method := range []string{http.MethodPost, http.MethodOptions} {
				req := httptest.NewRequest(method, "/_o11y/v1/logs", bytes.NewReader(body))
				req.RemoteAddr = "10.40.1.5:1234" // inside legacy trusted_proxies too!
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Origin", "https://staging.teeming.io")
				req.Header.Set("X-Forwarded-For", "198.51.100.55")
				for _, s := range secrets {
					req.Header.Add("X-O11y-Edge-Secret", s)
				}
				w := httptest.NewRecorder()
				trusted.ServeHTTP(w, req)
				if w.Code != http.StatusUnauthorized {
					t.Errorf("%s %s: status = %d, want 401", name, method, w.Code)
				}
				if w.Header().Get("Access-Control-Allow-Origin") != "" {
					t.Errorf("%s %s: leaked CORS header on 401", name, method)
				}
			}
		}
	})

	t.Run("untrusted peer CIDR returns 403 even with valid secret", func(t *testing.T) {
		for _, method := range []string{http.MethodPost, http.MethodOptions} {
			req := httptest.NewRequest(method, "/_o11y/v1/logs", bytes.NewReader(body))
			req.RemoteAddr = "203.0.113.9:1234"
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Origin", "https://staging.teeming.io")
			req.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
			req.Header.Set("X-Forwarded-For", "198.51.100.66")
			w := httptest.NewRecorder()
			trusted.ServeHTTP(w, req)
			if w.Code != http.StatusForbidden {
				t.Errorf("%s: status = %d, want 403", method, w.Code)
			}
		}
	})

	t.Run("missing or invalid XFF on authenticated non-OPTIONS returns 400", func(t *testing.T) {
		for name, xff := range map[string]string{
			"missing":    "",
			"garbage":    "not-an-ip",
			"proxy only": "10.40.2.3",
			"tail junk":  "198.51.100.1, garbage",
		} {
			req := httptest.NewRequest(http.MethodPost, "/_o11y/v1/logs", bytes.NewReader(body))
			req.RemoteAddr = "10.40.1.5:1234"
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Origin", "https://staging.teeming.io")
			req.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
			if xff != "" {
				req.Header.Set("X-Forwarded-For", xff)
			}
			w := httptest.NewRecorder()
			trusted.ServeHTTP(w, req)
			if w.Code != http.StatusBadRequest {
				t.Errorf("%s: status = %d, want 400", name, w.Code)
			}
		}
	})

	t.Run("country filtering excludes XX T1 and duplicate headers", func(t *testing.T) {
		for name, vals := range map[string][]string{
			"unknown XX": {"XX"},
			"tor T1":     {"T1"},
			"duplicate":  {"US", "DE"},
		} {
			before := sink.count()
			req := httptest.NewRequest(http.MethodPost, "/_o11y/v1/logs", bytes.NewReader(body))
			req.RemoteAddr = "10.40.1.5:1234"
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Origin", "https://staging.teeming.io")
			req.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
			req.Header.Set("X-Forwarded-For", "198.51.100."+map[string]string{"unknown XX": "71", "tor T1": "72", "duplicate": "73"}[name])
			for _, v := range vals {
				req.Header.Add("CF-IPCountry", v)
			}
			w := httptest.NewRecorder()
			trusted.ServeHTTP(w, req)
			if w.Code != http.StatusOK {
				t.Fatalf("%s: status = %d", name, w.Code)
			}
			resAttrs := sink.batches[before].Logs.ResourceLogs().At(0).Resource().Attributes()
			if v, ok := resAttrs.Get("geo.country.iso_code"); ok {
				t.Errorf("%s: unexpected geo.country.iso_code=%q", name, v.Str())
			}
		}
	})

	t.Run("primary listener ignores forged headers and upload auth is unaffected", func(t *testing.T) {
		before := sink.count()
		req := httptest.NewRequest(http.MethodPost, "/_o11y/v1/logs", bytes.NewReader(body))
		req.RemoteAddr = "10.40.1.5:1234"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "https://staging.teeming.io")
		req.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
		req.Header.Set("X-Forwarded-For", "198.51.100.80")
		req.Header.Set("CF-IPCountry", "US")
		w := httptest.NewRecorder()
		primary.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("primary logs status = %d: %s", w.Code, w.Body)
		}
		// 10.40.1.5 is NOT in country.trusted_from (173.245.48.0/20), so CF-IPCountry must be ignored on :8080!
		resAttrs := sink.batches[before].Logs.ResourceLogs().At(0).Resource().Attributes()
		if v, ok := resAttrs.Get("geo.country.iso_code"); ok {
			t.Fatalf("primary listener trusted CF-IPCountry without trusted_from hop: %q", v.Str())
		}

		// Envoy + Cloudflare hop on :8080 still enriches country as before.
		beforeCF := sink.count()
		reqCF := httptest.NewRequest(http.MethodPost, "/_o11y/v1/logs", bytes.NewReader(body))
		reqCF.RemoteAddr = "10.40.1.5:1234"
		reqCF.Header.Set("Content-Type", "application/json")
		reqCF.Header.Set("Origin", "https://staging.teeming.io")
		reqCF.Header.Set("X-Forwarded-For", "198.51.100.81, 173.245.48.7")
		reqCF.Header.Set("CF-IPCountry", "GB")
		wCF := httptest.NewRecorder()
		primary.ServeHTTP(wCF, reqCF)
		if wCF.Code != http.StatusOK {
			t.Fatalf("primary CF logs status = %d", wCF.Code)
		}
		resCF := sink.batches[beforeCF].Logs.ResourceLogs().At(0).Resource().Attributes()
		if v, ok := resCF.Get("geo.country.iso_code"); !ok || v.Str() != "GB" {
			t.Fatalf("primary CF geo.country.iso_code = %v (%v), want GB", v, ok)
		}

		// Source map upload via primary :8080 works unchanged.
		uw := upload(primary, http.MethodPost, "?service=teeming-web&version=1.0.0&url=/app.js", "Bearer ci-upload-token", "", fixtureMap(t))
		if uw.Code != http.StatusCreated {
			t.Fatalf("primary upload status = %d: %s", uw.Code, uw.Body)
		}
		// Source map upload via trusted ingress :8081 requires edge secret,
		// Bearer token, AND a valid visitor IP in forwarded_header.
		for name, xff := range map[string]string{
			"missing XFF": "",
			"invalid XFF": "not-an-ip",
		} {
			ur := httptest.NewRequest(http.MethodPost, "/_o11y/v1/sourcemaps?service=teeming-web&version=1.0.1&url=/app.js", bytes.NewReader(fixtureMap(t)))
			ur.RemoteAddr = "10.40.1.5:1234"
			ur.Header.Set("Content-Type", "application/json")
			ur.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
			ur.Header.Set("Authorization", "Bearer ci-upload-token")
			if xff != "" {
				ur.Header.Set("X-Forwarded-For", xff)
			}
			urw := httptest.NewRecorder()
			trusted.ServeHTTP(urw, ur)
			if urw.Code != http.StatusBadRequest {
				t.Fatalf("trusted ingress upload (%s): status = %d, want 400", name, urw.Code)
			}
		}
		ur := httptest.NewRequest(http.MethodPost, "/_o11y/v1/sourcemaps?service=teeming-web&version=1.0.1&url=/app.js", bytes.NewReader(fixtureMap(t)))
		ur.RemoteAddr = "10.40.1.5:1234"
		ur.Header.Set("Content-Type", "application/json")
		ur.Header.Set("X-O11y-Edge-Secret", "staging-hop-secret-v1")
		ur.Header.Set("Authorization", "Bearer ci-upload-token")
		ur.Header.Set("X-Forwarded-For", "198.51.100.82")
		urw := httptest.NewRecorder()
		trusted.ServeHTTP(urw, ur)
		if urw.Code != http.StatusCreated {
			t.Fatalf("trusted ingress upload with XFF status = %d: %s", urw.Code, urw.Body)
		}
	})

	t.Run("secret reload swaps hash and keeps old secret on bad file", func(t *testing.T) {
		writeFile(t, secretPath, "staging-hop-secret-v2\n")
		if err := primary.ReloadTrustedIngressSecrets(); err != nil {
			t.Fatalf("reload v2: %v", err)
		}
		checkSecret := func(secret string) int {
			r := httptest.NewRequest(http.MethodOptions, "/_o11y/v1/logs", nil)
			r.RemoteAddr = "10.40.1.5:1234"
			r.Header.Set("Origin", "https://staging.teeming.io")
			r.Header.Set("X-O11y-Edge-Secret", secret)
			rr := httptest.NewRecorder()
			trusted.ServeHTTP(rr, r)
			return rr.Code
		}
		if code := checkSecret("staging-hop-secret-v1"); code != http.StatusUnauthorized {
			t.Errorf("old secret after reload: %d, want 401", code)
		}
		if code := checkSecret("staging-hop-secret-v2"); code != http.StatusNoContent {
			t.Errorf("new secret after reload: %d, want 204", code)
		}

		// Empty secret file must fail reload and keep v2 active.
		writeFile(t, secretPath, "   \n")
		if err := primary.ReloadTrustedIngressSecrets(); err == nil {
			t.Fatal("expected error reloading empty secret file")
		}
		if code := checkSecret("staging-hop-secret-v2"); code != http.StatusNoContent {
			t.Errorf("v2 secret after empty reload: %d, want 204", code)
		}

		// Missing secret file must fail reload and keep v2 active.
		if err := os.Remove(secretPath); err != nil {
			t.Fatal(err)
		}
		if err := primary.ReloadTrustedIngressSecrets(); err == nil {
			t.Fatal("expected error reloading missing secret file")
		}
		if code := checkSecret("staging-hop-secret-v2"); code != http.StatusNoContent {
			t.Errorf("v2 secret after missing reload: %d, want 204", code)
		}
	})
}
