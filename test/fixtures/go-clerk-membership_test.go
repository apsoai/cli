package middleware

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
)

type clerk443Transport func(*http.Request) (*http.Response, error)

func (f clerk443Transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type clerk443Fixture struct {
	key        *rsa.PrivateKey
	status     int
	body       string
	mu         sync.Mutex
	requests   []*http.Request
	unexpected []string
	jwksCalls  int
}

func newClerk443Fixture(t *testing.T) *clerk443Fixture {
	t.Helper()
	t.Setenv("CLERK_SECRET_KEY", "fixture-secret")
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	f := &clerk443Fixture{key: key, status: http.StatusOK, body: clerk443Membership("org_1", "user_1", "org:admin")}
	jwks, err := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "kid": "fixture-key", "alg": "RS256", "use": "sig",
		"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
		"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
	}}})
	if err != nil {
		t.Fatal(err)
	}
	original := http.DefaultTransport
	http.DefaultTransport = clerk443Transport(func(r *http.Request) (*http.Response, error) {
		f.mu.Lock()
		defer f.mu.Unlock()
		status, body := http.StatusOK, string(jwks)
		switch r.URL.String() {
		case "https://clerk.example.test/.well-known/jwks.json":
			f.jwksCalls++
		case "https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_1":
			f.requests = append(f.requests, r.Clone(r.Context()))
			status, body = f.status, f.body
		default:
			f.unexpected = append(f.unexpected, r.Method+" "+r.URL.String())
			return nil, fmt.Errorf("unexpected outbound request: %s %s", r.Method, r.URL)
		}
		return &http.Response{
			StatusCode: status, Header: http.Header{"Content-Type": {"application/json"}},
			Body: io.NopCloser(strings.NewReader(body)), Request: r,
		}, nil
	})
	t.Cleanup(func() { http.DefaultTransport = original })
	return f
}

func clerk443Membership(org, user, role string) string {
	return fmt.Sprintf(`{"data":[{"organization":{"id":%q},"public_user_data":{"user_id":%q},"role":%q}]}`, org, user, role)
}

func clerk443Claims() jwt.MapClaims {
	return jwt.MapClaims{
		"iss": "https://clerk.example.test", "sub": "user_1", "aud": "api",
		"org_id": "org_1", "exp": time.Now().Add(time.Hour).Unix(),
	}
}

func (f *clerk443Fixture) request(t *testing.T, claims jwt.MapClaims, typ string, status int, org string, roles []string, calls int) {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	token.Header["kid"], token.Header["typ"] = "fixture-key", typ
	signed, err := token.SignedString(f.key)
	if err != nil {
		t.Fatal(err)
	}
	var observed *AuthContext
	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Next()
		attached, _ := GetAuthContext(c)
		if attached != observed {
			t.Error("AuthContext after the request differs from the observation before permission checks")
		}
	})
	api := r.Group("/api")
	api.Use(AuthMiddleware(nil))
	api.Use(func(c *gin.Context) {
		observed, _ = GetAuthContext(c)
		c.Next()
	})
	api.Use(PermissionMiddleware(nil, "/api"))
	api.DELETE("/projects/:id", func(c *gin.Context) { c.Status(http.StatusOK) })
	req := httptest.NewRequest(http.MethodDelete, "/api/projects/1", nil)
	req.Header.Set("Authorization", "Bearer "+signed)
	res := httptest.NewRecorder()
	r.ServeHTTP(res, req)
	if res.Code != status {
		t.Fatalf("DELETE status = %d, want %d: %s", res.Code, status, res.Body.String())
	}
	if status != http.StatusOK {
		var body struct{ Error string }
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		want := "Missing permission project:delete"
		if status == http.StatusUnauthorized {
			want = "Unauthorized"
		}
		if body.Error != want {
			t.Fatalf("error = %q, want %q", body.Error, want)
		}
	}
	if status == http.StatusUnauthorized {
		if observed != nil {
			t.Fatalf("unauthorized request has AuthContext: %+v", observed)
		}
	} else {
		if observed == nil || observed.UserID != "user_1" || observed.OrganizationID != org || observed.WorkspaceID != org {
			t.Fatalf("unexpected AuthContext: %+v", observed)
		}
		if len(observed.Roles) != len(roles) || strings.Join(observed.Roles, ",") != strings.Join(roles, ",") {
			t.Fatalf("Roles = %v, want %v", observed.Roles, roles)
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.unexpected) != 0 {
		t.Fatalf("unexpected outbound requests: %v", f.unexpected)
	}
	if f.jwksCalls == 0 {
		t.Fatal("the request did not fetch the local JWKS")
	}
	if len(f.requests) != calls {
		t.Fatalf("Clerk requests = %d, want %d", len(f.requests), calls)
	}
	for _, call := range f.requests {
		if call.Method != http.MethodGet || call.URL.String() != "https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_1" || call.Header.Get("Authorization") != "Bearer fixture-secret" {
			t.Fatalf("unexpected Clerk request: %s %s, Authorization %q", call.Method, call.URL, call.Header.Get("Authorization"))
		}
	}
}

func TestClerk_443_1(t *testing.T) {
	f := newClerk443Fixture(t)
	f.request(t, clerk443Claims(), "at+jwt", http.StatusOK, "org_1", nil, 1)
}

func TestClerk_443_2(t *testing.T) {
	f := newClerk443Fixture(t)
	f.body = clerk443Membership("org_1", "user_1", "org:member")
	f.request(t, clerk443Claims(), "at+jwt", http.StatusForbidden, "org_1", nil, 1)
}

func TestClerk_443_3(t *testing.T) {
	f := newClerk443Fixture(t)
	t.Setenv("CLERK_SECRET_KEY", "")
	f.request(t, clerk443Claims(), "at+jwt", http.StatusForbidden, "org_1", nil, 0)
}

func TestClerk_443_4(t *testing.T) {
	f := newClerk443Fixture(t)
	f.status, f.body = http.StatusInternalServerError, `{"errors":[{"message":"server error"}]}`
	f.request(t, clerk443Claims(), "at+jwt", http.StatusForbidden, "org_1", nil, 1)
}

func TestClerk_443_5(t *testing.T) {
	f := newClerk443Fixture(t)
	claims := clerk443Claims()
	claims["aud"] = "other"
	f.request(t, claims, "at+jwt", http.StatusUnauthorized, "", nil, 0)
}

func TestClerk_443_6(t *testing.T) {
	f := newClerk443Fixture(t)
	claims := clerk443Claims()
	claims["granted_orgs"] = []map[string]string{{"id": "org_2"}}
	f.request(t, claims, "at+jwt", http.StatusForbidden, "", nil, 0)
}

func TestClerk_443_7(t *testing.T) {
	f := newClerk443Fixture(t)
	for _, tc := range []struct{ name, body string }{
		{"mismatched organization", clerk443Membership("org_2", "user_1", "org:admin")},
		{"mismatched user", clerk443Membership("org_1", "user_2", "org:admin")},
		{"multiple rows", `{"data":[{"organization":{"id":"org_1"},"public_user_data":{"user_id":"user_1"},"role":"org:admin"},{"organization":{"id":"org_1"},"public_user_data":{"user_id":"user_1"},"role":"org:admin"}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.mu.Lock()
			f.body, f.requests = tc.body, nil
			f.mu.Unlock()
			f.request(t, clerk443Claims(), "at+jwt", http.StatusForbidden, "org_1", nil, 1)
		})
	}
}

func TestClerk_443_8(t *testing.T) {
	f := newClerk443Fixture(t)
	claims := clerk443Claims()
	delete(claims, "org_id")
	claims["o"] = map[string]string{"id": "org_1", "rol": "member"}
	f.request(t, claims, "JWT", http.StatusForbidden, "org_1", []string{"member"}, 0)
}
