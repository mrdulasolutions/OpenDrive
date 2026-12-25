package loopguard

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAllowed(t *testing.T) {
	cases := []struct {
		name    string
		method  string
		host    string
		headers map[string]string
		want    bool
	}{
		{"native GET", "GET", "127.0.0.1:47890", nil, true},
		{"localhost PROPFIND", "PROPFIND", "localhost:8080", nil, true},
		{"ipv6 PUT", "PUT", "[::1]:9000", nil, true},
		{"rebinding GET", "GET", "evil.example:47890", nil, false},
		{"rebinding PUT", "PUT", "attacker.test", nil, false},
		{"same-origin dashboard POST", "POST", "127.0.0.1:47890", map[string]string{"Origin": "http://127.0.0.1:47890", "Sec-Fetch-Site": "same-origin"}, true},
		{"csrf form POST", "POST", "127.0.0.1:47890", map[string]string{"Origin": "https://evil.example"}, false},
		{"csrf null origin", "POST", "127.0.0.1:47890", map[string]string{"Origin": "null"}, false},
		{"csrf no-cors no origin", "POST", "127.0.0.1:47890", map[string]string{"Sec-Fetch-Site": "cross-site"}, false},
		{"native DELETE no origin", "DELETE", "127.0.0.1:1234", nil, true},
	}
	for _, tc := range cases {
		r := httptest.NewRequest(tc.method, "/", nil)
		r.Host = tc.host
		for k, v := range tc.headers {
			r.Header.Set(k, v)
		}
		if got, reason := Allowed(r); got != tc.want {
			t.Errorf("%s: Allowed=%v (%s), want %v", tc.name, got, reason, tc.want)
		}
	}
}

func TestWrapRejects(t *testing.T) {
	h := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	r := httptest.NewRequest("POST", "/api/autostart", nil)
	r.Host = "127.0.0.1:47890"
	r.Header.Set("Origin", "https://evil.example")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("code=%d, want 403", rec.Code)
	}
}
