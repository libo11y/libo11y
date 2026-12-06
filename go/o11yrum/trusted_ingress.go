package o11yrum

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"sync/atomic"
)

// trustedIngressContextKey attaches the validated trusted-ingress policy to
// a request's context. It never holds a raw visitor IP address.
type trustedIngressContextKey struct{}

// trustedIngress is one prepared edge.trusted_ingresses entry.
type trustedIngress struct {
	name            string
	proxies         []netip.Prefix
	forwardedHeader string
	countryHeader   string
	secretHeader    string
	secretFile      string
	secretHash      atomic.Pointer[[32]byte]
}

func trustedIngressFromContext(ctx context.Context) *trustedIngress {
	ing, _ := ctx.Value(trustedIngressContextKey{}).(*trustedIngress)
	return ing
}

// initTrustedIngresses prepares all configured edge.trusted_ingresses entries
// and reads each entry's secret_file.
func (h *Handler) initTrustedIngresses() error {
	if len(h.cfg.Edge.TrustedIngresses) == 0 {
		return nil
	}
	h.trustedIngresses = make(map[string]*trustedIngress, len(h.cfg.Edge.TrustedIngresses))
	h.trustedIngressOrder = make([]*trustedIngress, 0, len(h.cfg.Edge.TrustedIngresses))
	for _, cfg := range h.cfg.Edge.TrustedIngresses {
		proxies, err := parsePrefixes(fmt.Sprintf("edge.trusted_ingresses[%s].trusted_proxies", cfg.Name), cfg.TrustedProxies)
		if err != nil {
			return err
		}
		path := h.cfg.resolvePath(cfg.SecretFile)
		sum, err := loadTrustedIngressSecret(cfg.Name, path)
		if err != nil {
			return fmt.Errorf("o11yrum: %w", err)
		}
		ing := &trustedIngress{
			name:            cfg.Name,
			proxies:         proxies,
			forwardedHeader: cfg.ForwardedHeader,
			countryHeader:   cfg.CountryHeader,
			secretHeader:    cfg.SecretHeader,
			secretFile:      path,
		}
		ing.secretHash.Store(&sum)
		h.trustedIngresses[cfg.Name] = ing
		h.trustedIngressOrder = append(h.trustedIngressOrder, ing)
	}
	return nil
}

// loadTrustedIngressSecret reads a trusted ingress secret file, trims
// surrounding whitespace, and returns its SHA-256 digest. Errors name the
// ingress and file path, never the secret value.
func loadTrustedIngressSecret(name, path string) ([32]byte, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return [32]byte{}, fmt.Errorf("edge.trusted_ingresses[%s].secret_file: %w", name, err)
	}
	secret := strings.TrimSpace(string(raw))
	if secret == "" {
		return [32]byte{}, fmt.Errorf("edge.trusted_ingresses[%s].secret_file %s is empty", name, path)
	}
	return sha256.Sum256([]byte(secret)), nil
}

// TrustedIngressMiddleware returns middleware for the named
// edge.trusted_ingresses entry. It enforces peer CIDR membership (403) and a
// constant-time shared secret header check (401) strictly before calling next,
// strips the secret header, and attaches the validated ingress policy to the
// request context. Wrap any ServeMux with this middleware so mux path-cleaning
// redirects and route matching cannot run before hop authentication.
func (h *Handler) TrustedIngressMiddleware(name string) (func(http.Handler) http.Handler, error) {
	ing, ok := h.trustedIngresses[name]
	if !ok {
		return nil, fmt.Errorf("o11yrum: unknown trusted ingress %q", name)
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ap, err := netip.ParseAddrPort(r.RemoteAddr)
			if err != nil || !containsAddr(ing.proxies, ap.Addr().Unmap()) {
				http.Error(w, http.StatusText(http.StatusForbidden), http.StatusForbidden)
				return
			}
			vals := r.Header.Values(ing.secretHeader)
			if len(vals) != 1 {
				http.Error(w, http.StatusText(http.StatusUnauthorized), http.StatusUnauthorized)
				return
			}
			presented := strings.TrimSpace(vals[0])
			want := ing.secretHash.Load()
			if presented == "" || want == nil {
				http.Error(w, http.StatusText(http.StatusUnauthorized), http.StatusUnauthorized)
				return
			}
			got := sha256.Sum256([]byte(presented))
			if subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
				http.Error(w, http.StatusText(http.StatusUnauthorized), http.StatusUnauthorized)
				return
			}
			// Delete the secret header so it can never leak downstream.
			r.Header.Del(ing.secretHeader)
			ctx := context.WithValue(r.Context(), trustedIngressContextKey{}, ing)
			req := r.WithContext(ctx)
			// Copy the matched ServeMux pattern back onto r so outer o11yhttp
			// middleware labels spans and metrics by route pattern.
			defer func() {
				if req.Pattern != "" {
					r.Pattern = req.Pattern
				}
			}()
			next.ServeHTTP(w, req)
		})
	}, nil
}

// TrustedIngressHandler returns an http.Handler for the named
// edge.trusted_ingresses entry. It enforces peer CIDR membership (403) and a
// constant-time shared secret header check (401) strictly before CORS
// preflight handling and legacy proxy trust, strips the secret header, and
// delegates to h with the validated ingress policy attached to the context.
func (h *Handler) TrustedIngressHandler(name string) (http.Handler, error) {
	mw, err := h.TrustedIngressMiddleware(name)
	if err != nil {
		return nil, err
	}
	return mw(h), nil
}

// ReloadTrustedIngressSecrets re-reads every configured
// edge.trusted_ingresses[].secret_file and atomically swaps its secret hash.
// On read or empty-file error for an ingress, its previous secret hash stays
// active. When no trusted ingresses are configured, it does nothing.
func (h *Handler) ReloadTrustedIngressSecrets() error {
	var errs []error
	for _, ing := range h.trustedIngressOrder {
		sum, err := loadTrustedIngressSecret(ing.name, ing.secretFile)
		if err != nil {
			errs = append(errs, fmt.Errorf("o11yrum: %w", err))
			continue
		}
		ing.secretHash.Store(&sum)
	}
	return errors.Join(errs...)
}

// resolveClient extracts the visitor's IP address from ing.forwardedHeader:
// the rightmost valid IP not contained in ing.proxies. Returns false when the
// header is missing, malformed, or contains only proxy addresses.
func (ing *trustedIngress) resolveClient(r *http.Request) (netip.Addr, bool) {
	var entries []string
	for _, hdr := range r.Header.Values(ing.forwardedHeader) {
		entries = append(entries, strings.Split(hdr, ",")...)
	}
	for i := len(entries) - 1; i >= 0; i-- {
		hop, ok := parseHop(strings.TrimSpace(entries[i]))
		if !ok {
			return netip.Addr{}, false
		}
		if !containsAddr(ing.proxies, hop) {
			return hop, true
		}
	}
	return netip.Addr{}, false
}

// country returns the normalized ISO 3166-1 alpha-2 country code from
// ing.countryHeader. Multiple values are refused as ambiguous.
func (ing *trustedIngress) country(r *http.Request) string {
	if ing.countryHeader == "" {
		return ""
	}
	vals := r.Header.Values(ing.countryHeader)
	if len(vals) != 1 {
		return ""
	}
	return normalizeCountry(vals[0])
}
