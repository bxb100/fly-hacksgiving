package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestGuardRoutingAndCIDRPolicy(t *testing.T) {
	var apiSawXFF string
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiSawXFF = r.Header.Get("X-Forwarded-For")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("api-ok"))
	}))
	defer apiServer.Close()

	webServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("web-ok:" + r.URL.Path))
	}))
	defer webServer.Close()

	apiURL, _ := url.Parse(apiServer.URL)
	webURL, _ := url.Parse(webServer.URL)
	cidrs, err := parseAllowedCIDRs("fdaa::/16,127.0.0.0/8,::1/128")
	if err != nil {
		t.Fatalf("parseAllowedCIDRs failed: %v", err)
	}

	handler := NewGuardHandler(GuardConfig{
		APIUpstream:  apiURL,
		WebUpstream:  webURL,
		AllowedCIDRs: cidrs,
	})

	// 1. Public IP hitting Web UI paths succeeds (Web UI uses MAGPIE_WEB_KEY).
	for _, p := range []string{"/", "/api/status"} {
		req := httptest.NewRequest(http.MethodGet, p, nil)
		req.RemoteAddr = "203.0.113.10:5000"
		req.Header.Set("Fly-Client-IP", "203.0.113.10")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Body.String() != "web-ok:"+p {
			t.Fatalf("web path %s expected 200, got %d (%s)", p, rec.Code, rec.Body.String())
		}
	}

	// 2. Public IP hitting API or MCP paths is rejected with 403 Forbidden.
	for _, p := range []string{"/v1/models", "/v1beta/models/gemini:generateContent", "/mcp/magpie/hub"} {
		req := httptest.NewRequest(http.MethodGet, p, nil)
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Fly-Client-IP", "203.0.113.10")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("public API path %s expected 403, got %d", p, rec.Code)
		}
	}

	// 3. Fly 6ON private IPv6 hitting API or MCP paths is proxied to API upstream with XFF.
	for _, p := range []string{"/v1/models", "/mcp/magpie/hub"} {
		apiSawXFF = ""
		req := httptest.NewRequest(http.MethodPost, p, nil)
		req.RemoteAddr = "[::1]:4000"
		req.Header.Set("Fly-Client-IP", "fdaa:0:1234:a7b:1::2")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Body.String() != "api-ok" {
			t.Fatalf("6ON API path %s expected 200, got %d", p, rec.Code)
		}
		if apiSawXFF != "fdaa:0:1234:a7b:1::2" {
			t.Fatalf("expected X-Forwarded-For=fdaa:0:1234:a7b:1::2, got %q", apiSawXFF)
		}
	}
}

func TestGuardHTTPSRedirectPolicy(t *testing.T) {
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("api-ok"))
	}))
	defer apiServer.Close()

	webServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("web-ok:" + r.URL.Path))
	}))
	defer webServer.Close()

	apiURL, _ := url.Parse(apiServer.URL)
	webURL, _ := url.Parse(webServer.URL)
	cidrs, err := parseAllowedCIDRs("fdaa::/16,127.0.0.0/8,::1/128")
	if err != nil {
		t.Fatalf("parseAllowedCIDRs failed: %v", err)
	}

	handler := NewGuardHandler(GuardConfig{
		APIUpstream:  apiURL,
		WebUpstream:  webURL,
		AllowedCIDRs: cidrs,
	})

	// 1. Public HTTP Web UI request redirects permanently to HTTPS.
	req := httptest.NewRequest(http.MethodGet, "http://magpie-gateway.fly.dev/?k=secret", nil)
	req.Host = "magpie-gateway.fly.dev"
	req.RemoteAddr = "203.0.113.10:5000"
	req.Header.Set("Fly-Client-IP", "203.0.113.10")
	req.Header.Set("X-Forwarded-Proto", "http")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusMovedPermanently {
		t.Fatalf("expected 301 for public HTTP web UI, got %d", rec.Code)
	}
	if got := rec.Header().Get("Location"); got != "https://magpie-gateway.fly.dev/?k=secret" {
		t.Fatalf("unexpected redirect location: %q", got)
	}

	// 2. Public HTTPS Web UI request proxies normally.
	req = httptest.NewRequest(http.MethodGet, "https://magpie-gateway.fly.dev/", nil)
	req.Host = "magpie-gateway.fly.dev"
	req.RemoteAddr = "203.0.113.10:5000"
	req.Header.Set("Fly-Client-IP", "203.0.113.10")
	req.Header.Set("X-Forwarded-Proto", "https")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "web-ok:/" {
		t.Fatalf("expected 200 web-ok:/ for public HTTPS web UI, got %d (%s)", rec.Code, rec.Body.String())
	}

	// 3. Public HTTP API request is still rejected with 403 Forbidden, not 301.
	req = httptest.NewRequest(http.MethodGet, "http://magpie-gateway.fly.dev/v1/models", nil)
	req.Host = "magpie-gateway.fly.dev"
	req.RemoteAddr = "203.0.113.10:5000"
	req.Header.Set("Fly-Client-IP", "203.0.113.10")
	req.Header.Set("X-Forwarded-Proto", "http")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for public HTTP API, got %d", rec.Code)
	}

	// 4. Private 6PN/Flycast HTTP requests never redirect to HTTPS.
	for _, p := range []string{"/v1/models", "/"} {
		req = httptest.NewRequest(http.MethodGet, "http://magpie-gateway.flycast"+p, nil)
		req.Host = "magpie-gateway.flycast"
		req.RemoteAddr = "[::1]:4000"
		req.Header.Set("Fly-Client-IP", "fdaa:2:46f0:a7b::2")
		req.Header.Set("X-Forwarded-Proto", "http")
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for private Flycast HTTP %s, got %d", p, rec.Code)
		}
	}
}
