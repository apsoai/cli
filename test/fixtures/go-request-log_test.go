package routes_test

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"app/autogen/routes"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func TestRequestLog(t *testing.T) {
	const key = "fixture-service-secret"
	t.Setenv("APSO_API_KEY", key)
	previousMode := gin.Mode()
	gin.SetMode(gin.DebugMode)
	t.Cleanup(func() { gin.SetMode(previousMode) })
	var frameworkLog bytes.Buffer
	previousWriter := gin.DefaultWriter
	previousErrorWriter := gin.DefaultErrorWriter
	gin.DefaultWriter = &frameworkLog
	gin.DefaultErrorWriter = &frameworkLog
	t.Cleanup(func() {
		gin.DefaultWriter = previousWriter
		gin.DefaultErrorWriter = previousErrorWriter
	})
	r := routes.NewRouter()
	r.GET("/health", func(c *gin.Context) { c.Status(200) })
	r.POST("/preview", func(c *gin.Context) { c.Status(200) })
	r.GET("/panic", func(*gin.Context) { panic("private-panic") })
	api := r.Group("/api")
	routes.RegisterAllRoutes(api, &gorm.DB{Config: &gorm.Config{}})
	var dispatchedID string
	api.GET("/report/:id", func(c *gin.Context) {
		dispatchedID = c.GetHeader("X-Request-Id")
		c.JSON(200, gin.H{"title": "private-result"})
	})
	api.GET("/restricted", func(c *gin.Context) { c.Status(403) })
	api.GET("/unavailable", func(c *gin.Context) { c.Status(500) })
	routes.RegisterMCPTool(routes.MCPTool{
		Name: "read_report", Method: "GET", Path: "/report/:id",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}`),
	})
	routes.MountMCP(r, api)
	handler := routes.RequestHandler(r)

	for _, tc := range []struct {
		path, id, body, route string
		status                int
		service               bool
	}{
		{"/health", "", "", "/health", 200, false},
		{"/health/", "", "", "", 301, false},
		{"/preview/", "", `{"note":"private-body"}`, "", 307, false},
		{"/missing", "", "", "", 404, false},
		{"/panic", "", "", "/panic", 500, false},
		{"/api/report/7", "trace.1:_-a", "", "/api/report/:id", 200, true},
		{"/api/samples", "", "", "/api/samples", 401, false},
		{"/api/restricted", "invalid id", "", "/api/restricted", 403, true},
		{"/api/unavailable", "", "", "/api/unavailable", 500, true},
		{"/mcp/internal", "", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_report","arguments":{"id":"private-argument"}}}`, "/mcp/internal", 200, true},
	} {
		t.Run(tc.path, func(t *testing.T) {
			method := "GET"
			if tc.body != "" {
				method = "POST"
			}
			req := httptest.NewRequest(method, tc.path+"?filter=private-query", strings.NewReader(tc.body))
			req.Header.Set("Accept", "application/json, text/event-stream")
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Cookie", "session=private-cookie")
			if tc.id != "" {
				req.Header.Set("X-Request-Id", tc.id)
			}
			if tc.status != 401 {
				req.Header.Set("X-Api-Key", key)
			}
			rec := httptest.NewRecorder()
			out, err := os.CreateTemp(t.TempDir(), "stdout")
			if err != nil {
				t.Fatal(err)
			}
			defer out.Close()
			old := os.Stdout
			defer func() { os.Stdout = old }()
			os.Stdout = out
			dispatchedID = ""
			handler.ServeHTTP(rec, req)
			raw, err := os.ReadFile(out.Name())
			if err != nil {
				t.Fatal(err)
			}
			line := string(raw)
			var log map[string]any
			if strings.Count(line, "\n") != 1 || !strings.HasSuffix(line, "\n") || json.Unmarshal(raw, &log) != nil ||
				strings.Contains(line, "private-") || strings.Contains(line, key) || frameworkLog.Len() != 0 {
				t.Fatalf("expected one redacted JSON line, got %q", line)
			}
			id := rec.Header().Get("X-Request-Id")
			if tc.id == "trace.1:_-a" {
				if id != tc.id {
					t.Fatal(id)
				}
			} else if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(id) {
				t.Fatal(id)
			}
			level := "info"
			if tc.status >= 500 {
				level = "error"
			}
			_, err = time.Parse("2006-01-02T15:04:05.000Z", log["time"].(string))
			ms := log["durationMs"].(float64)
			route, _ := log["route"].(string)
			if err != nil || ms < 0 || ms != float64(int64(ms)) || log["type"] != "request" || log["level"] != level ||
				log["method"] != method || log["path"] != tc.path || route != tc.route ||
				log["status"] != float64(tc.status) || rec.Code != tc.status || log["requestId"] != id {
				t.Fatal(line)
			}
			if tc.status == 301 || tc.status == 307 {
				if rec.Header().Get("Location") != strings.TrimSuffix(tc.path, "/")+"?filter=private-query" {
					t.Fatal("redirect changed its destination")
				}
			}
			caller := log["caller"].(map[string]any)
			if !tc.service {
				if caller["type"] != "anonymous" || len(caller) != 1 || tc.status == 401 && log["denied"] == nil {
					t.Fatal(line)
				}
			} else if caller["type"] != "service" || len(caller) != 2 || caller["keyId"] == nil {
				t.Fatal(line)
			}
			if tc.path == "/mcp/internal" {
				if log["mcpTool"] != "read_report" || dispatchedID != id {
					t.Fatal(line, rec.Body.String())
				}
			} else if _, present := log["mcpTool"]; present {
				t.Fatal(line)
			}
		})
	}
}
