package mcphost_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"app/autogen/routes"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// The Host header check of the MCP SDK reads the local address of the
// connection, so these requests go to a real listener on 127.0.0.1. The test
// runs two times, because AWS_LAMBDA_FUNCTION_NAME is set or not for a whole process.
func TestMCPHost(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := routes.NewRouter()
	api := r.Group("/api")
	routes.RegisterAllRoutes(api, &gorm.DB{Config: &gorm.Config{}})
	routes.MountMCP(r, api)
	server := httptest.NewServer(routes.RequestHandler(r))
	defer server.Close()
	if !strings.HasPrefix(server.URL, "http://127.0.0.1:") {
		t.Fatalf("the listener is not on loopback: %s", server.URL)
	}

	const public = "my-service.staging.apso.dev"
	user := map[string]string{"Authorization": "Bearer " + os.Getenv("TEST_USER_TOKEN")}
	key := map[string]string{"X-Api-Key": os.Getenv("APSO_API_KEY")}
	entityTools := []string{"list_line_items", "get_line_item", "create_line_item", "update_line_item", "delete_line_item"}
	hosted := os.Getenv("AWS_LAMBDA_FUNCTION_NAME") != ""

	for _, tc := range []struct {
		name, path, host string
		hosted           bool
		headers          map[string]string
		status           int
		body             []string
	}{
		{"495.1", "/mcp", public, true, user, 200, entityTools},
		{"495.2", "/mcp", "localhost:3000", false, user, 200, entityTools},
		{"495.3 no credential", "/mcp", public, true, nil, 401, nil},
		{"495.3 other key", "/mcp", public, true, map[string]string{"Authorization": "Bearer " + os.Getenv("TEST_FORGED_TOKEN")}, 401, nil},
		{"495.3 API key", "/mcp", public, true, key, 401, nil},
		{"495.4", "/mcp", public, false, user, 403, []string{"invalid Host header"}},
		{"495.5", "/mcp/internal", public, true, key, 200, entityTools},
		{"495.11 no credential", "/mcp/internal", public, true, nil, 401, nil},
		{"495.11 incorrect key", "/mcp/internal", public, true, map[string]string{"X-Api-Key": "incorrect"}, 401, nil},
		{"495.11 user token", "/mcp/internal", public, true, user, 401, nil},
	} {
		if tc.hosted != hosted {
			continue
		}
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodPost, server.URL+tc.path, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
			if err != nil {
				t.Fatal(err)
			}
			req.Host = tc.host
			req.Header.Set("Accept", "application/json, text/event-stream")
			req.Header.Set("Content-Type", "application/json")
			for name, value := range tc.headers {
				req.Header.Set(name, value)
			}
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			raw, err := io.ReadAll(res.Body)
			if err != nil {
				t.Fatal(err)
			}
			body := string(raw)
			if res.StatusCode != tc.status {
				t.Fatalf("status %d, expected %d: %s", res.StatusCode, tc.status, body)
			}
			for _, text := range tc.body {
				if !strings.Contains(body, text) {
					t.Fatalf("%q is absent from %s", text, body)
				}
			}
			if tc.status == 401 && (strings.Contains(body, "line_item") || strings.Contains(body, `"tools"`)) {
				t.Fatalf("a refused request got a tool: %s", body)
			}
		})
	}
}
