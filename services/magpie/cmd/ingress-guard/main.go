package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

const (
	defaultListenAddr   = "[::]:3430"
	defaultAPIUpstream  = "http://127.0.0.1:3425"
	defaultWebUpstream  = "http://127.0.0.1:3431"
	defaultAllowedCIDRs = "fdaa::/16,127.0.0.0/8,::1/128"
)

type GuardConfig struct {
	ListenAddr   string
	APIUpstream  *url.URL
	WebUpstream  *url.URL
	AllowedCIDRs []netip.Prefix
}

func isAPIPath(p string) bool {
	return p == "/v1" ||
		strings.HasPrefix(p, "/v1/") ||
		p == "/v1beta" ||
		strings.HasPrefix(p, "/v1beta/") ||
		p == "/mcp" ||
		strings.HasPrefix(p, "/mcp/")
}

func parseAllowedCIDRs(raw string) ([]netip.Prefix, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var out []netip.Prefix
	for _, item := range strings.Split(raw, ",") {
		entry := strings.TrimSpace(item)
		if entry == "" {
			continue
		}
		if strings.Contains(entry, "/") {
			prefix, err := netip.ParsePrefix(entry)
			if err != nil {
				return nil, err
			}
			out = append(out, prefix.Masked())
		} else {
			addr, err := netip.ParseAddr(entry)
			if err != nil {
				return nil, err
			}
			addr = addr.Unmap()
			out = append(out, netip.PrefixFrom(addr, addr.BitLen()))
		}
	}
	return out, nil
}

func extractClientIP(r *http.Request) (netip.Addr, bool) {
	if flyIP := strings.TrimSpace(r.Header.Get("Fly-Client-IP")); flyIP != "" {
		if addr, err := netip.ParseAddr(strings.Trim(flyIP, "[]")); err == nil {
			return addr.WithZone("").Unmap(), true
		}
		return netip.Addr{}, false
	}
	if ap, err := netip.ParseAddrPort(r.RemoteAddr); err == nil {
		return ap.Addr().WithZone("").Unmap(), true
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	addr, err := netip.ParseAddr(strings.Trim(host, "[]"))
	if err != nil {
		return netip.Addr{}, false
	}
	return addr.WithZone("").Unmap(), true
}

func isPrivateFlyHost(host string) bool {
	trimmed := strings.TrimSpace(host)
	if h, _, err := net.SplitHostPort(trimmed); err == nil {
		trimmed = h
	} else {
		trimmed = strings.Trim(trimmed, "[]")
	}
	trimmed = strings.TrimRight(strings.ToLower(trimmed), ".")
	return strings.HasSuffix(trimmed, ".flycast") || strings.HasSuffix(trimmed, ".internal")
}

func shouldRedirectToHTTPS(r *http.Request, clientIP netip.Addr, clientIPOK bool, allowedCIDRs []netip.Prefix) bool {
	if !strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "http") {
		return false
	}
	if clientIPOK && isIPAllowed(clientIP, allowedCIDRs) {
		return false
	}
	if r.Host == "" || strings.ContainsAny(r.Host, "\r\n \t") || isPrivateFlyHost(r.Host) {
		return false
	}
	return true
}

func isIPAllowed(addr netip.Addr, prefixes []netip.Prefix) bool {
	if !addr.IsValid() {
		return false
	}
	for _, p := range prefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

func newReverseProxy(target *url.URL, forwardClientIP string) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.Host = pr.In.Host
			if forwardClientIP != "" {
				pr.Out.Header.Set("X-Forwarded-For", forwardClientIP)
			}
		},
		FlushInterval: -1,
		ErrorHandler: func(rw http.ResponseWriter, r *http.Request, err error) {
			log.Printf("ingress-guard upstream error (%s %s): %v", r.Method, r.URL.Path, err)
			rw.Header().Set("Content-Type", "application/json")
			rw.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(rw).Encode(map[string]any{
				"error": map[string]string{
					"message": "magpie upstream is starting or unavailable",
					"type":    "upstream_unavailable",
				},
			})
		},
	}
}

func NewGuardHandler(cfg GuardConfig) http.Handler {
	webProxy := newReverseProxy(cfg.WebUpstream, "")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clientIP, ok := extractClientIP(r)
		if !isAPIPath(r.URL.Path) {
			if shouldRedirectToHTTPS(r, clientIP, ok, cfg.AllowedCIDRs) {
				target := "https://" + r.Host + r.URL.RequestURI()
				http.Redirect(w, r, target, http.StatusMovedPermanently)
				return
			}
			webProxy.ServeHTTP(w, r)
			return
		}

		if !ok || !isIPAllowed(clientIP, cfg.AllowedCIDRs) {
			log.Printf("ingress-guard refused API %s %s from %q (Fly-Client-IP=%q)",
				r.Method, r.URL.Path, r.RemoteAddr, r.Header.Get("Fly-Client-IP"))
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]string{
					"message": "magpie gateway API is restricted to private network CIDRs",
					"type":    "forbidden",
				},
			})
			return
		}

		// Force X-Forwarded-For so Magpie treats the proxied loopback hop as remote
		// and enforces gateway key authentication (`local(r) == false`).
		apiProxy := newReverseProxy(cfg.APIUpstream, clientIP.String())
		apiProxy.ServeHTTP(w, r)
	})
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	sepIdx := -1
	for i, arg := range os.Args[1:] {
		if arg == "--" {
			sepIdx = i + 1
			break
		}
	}
	if sepIdx == -1 || sepIdx+1 >= len(os.Args) {
		log.Fatalf("usage: ingress-guard -- <child-bin> [args...]")
	}

	childArgs := os.Args[sepIdx+1:]
	apiUpstream, err := url.Parse(envOr("MAGPIE_GUARD_API_UPSTREAM", defaultAPIUpstream))
	if err != nil {
		log.Fatalf("invalid MAGPIE_GUARD_API_UPSTREAM: %v", err)
	}
	webUpstream, err := url.Parse(envOr("MAGPIE_GUARD_WEB_UPSTREAM", defaultWebUpstream))
	if err != nil {
		log.Fatalf("invalid MAGPIE_GUARD_WEB_UPSTREAM: %v", err)
	}
	allowRaw := envOr("MAGPIE_API_ALLOW_CIDRS", defaultAllowedCIDRs)
	allowedCIDRs, err := parseAllowedCIDRs(allowRaw)
	if err != nil {
		log.Fatalf("invalid MAGPIE_API_ALLOW_CIDRS %q: %v", allowRaw, err)
	}

	listenAddr := envOr("MAGPIE_GUARD_LISTEN", defaultListenAddr)
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		log.Fatalf("failed to listen on %s: %v", listenAddr, err)
	}

	cmd := exec.Command(childArgs[0], childArgs[1:]...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Stdin = os.Stdin
	if err := cmd.Start(); err != nil {
		log.Fatalf("failed to start child %s: %v", childArgs[0], err)
	}

	srv := &http.Server{
		Handler: NewGuardHandler(GuardConfig{
			ListenAddr:   listenAddr,
			APIUpstream:  apiUpstream,
			WebUpstream:  webUpstream,
			AllowedCIDRs: allowedCIDRs,
		}),
		ReadHeaderTimeout: 30 * time.Second,
	}

	srvErr := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			srvErr <- err
		}
		close(srvErr)
	}()

	childDone := make(chan error, 1)
	go func() {
		childDone <- cmd.Wait()
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)

	select {
	case err := <-childDone:
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				os.Exit(exitErr.ExitCode())
			}
			os.Exit(1)
		}
	case sig := <-sigCh:
		log.Printf("ingress-guard received %v, forwarding to child pid=%d", sig, cmd.Process.Pid)
		_ = cmd.Process.Signal(sig)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		err := <-childDone
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				os.Exit(exitErr.ExitCode())
			}
			os.Exit(1)
		}
	case err := <-srvErr:
		log.Printf("ingress-guard server error: %v", err)
		_ = cmd.Process.Signal(syscall.SIGTERM)
		<-childDone
		os.Exit(1)
	}
}
