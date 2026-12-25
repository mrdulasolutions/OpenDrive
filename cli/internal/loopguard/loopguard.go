// Package loopguard protects loopback-only HTTP servers (the WebDAV mount and
// the tray companion) from web pages running in the user's browser.
//
// Binding to 127.0.0.1 is not enough on its own:
//   - DNS rebinding lets a site point its own hostname at 127.0.0.1 and then
//     read responses and send any method "same-origin". Rejecting requests
//     whose Host header is not a loopback name defeats this.
//   - Any site can send "simple" cross-origin POSTs (form submits, no-cors
//     fetch) without reading the response. For state-changing methods we
//     reject requests whose Origin is not loopback or that the browser marks
//     as cross-site.
//
// Native clients (Finder, Windows WebClient, curl, the CLI) send a loopback
// Host and no Origin, so they are unaffected.
package loopguard

import (
	"net"
	"net/http"
	"net/url"
	"strings"
)

// IsLoopbackHost reports whether a Host header value (optionally with port)
// names the local machine.
func IsLoopbackHost(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.TrimSuffix(strings.Trim(strings.ToLower(host), "[]"), ".")
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func isSafeMethod(m string) bool {
	switch m {
	case http.MethodGet, http.MethodHead, http.MethodOptions, "PROPFIND":
		return true
	}
	return false
}

// Allowed reports whether r may be served, with a short reason when not.
func Allowed(r *http.Request) (bool, string) {
	if !IsLoopbackHost(r.Host) {
		return false, "host not allowed"
	}
	if isSafeMethod(r.Method) {
		return true, ""
	}
	if site := r.Header.Get("Sec-Fetch-Site"); site == "cross-site" || site == "same-site" {
		return false, "cross-site request blocked"
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" || !IsLoopbackHost(u.Host) {
			return false, "cross-origin request blocked"
		}
	}
	return true, ""
}

// Wrap returns next guarded by Allowed; rejected requests get 403.
func Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if ok, reason := Allowed(r); !ok {
			http.Error(w, "forbidden: "+reason, http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}
