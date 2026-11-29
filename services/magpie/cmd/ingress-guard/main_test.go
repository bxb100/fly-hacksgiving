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
