package handlers_test

import (
	"app/autogen/handlers"
	"app/autogen/services"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"
)

func check(t *testing.T, query, prefer string, names []string, contentRange string, status int, errorName string) {
	t.Helper()
	db, err := gorm.Open(postgres.Open(os.Getenv("TEST_DATABASE_URL")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sql, _ := db.DB()
	defer sql.Close()
	sql.SetMaxOpenConns(1)
	gin.SetMode(gin.TestMode)
	r := gin.New()
	handlers.NewGadgetHandler(services.NewGadgetService(db)).RegisterRoutes(r.Group("/api"))
	// Encode values as a client would, including quotes and spaces.
	values, err := url.ParseQuery(query)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("GET", "/api/gadgets?"+values.Encode(), nil)
	req.Header.Set("X-Crud-Dialect", "postgrest")
	if prefer != "" {
		req.Header.Set("Prefer", prefer)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != status {
		t.Fatalf("status %d body %s", rec.Code, rec.Body)
	}
	if status == 400 {
		if !strings.Contains(rec.Body.String(), errorName) {
			t.Fatal(rec.Body)
		}
		return
	}
	var rows []map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	got := []string{}
	for _, row := range rows {
		got = append(got, row["name"].(string))
	}
	if !reflect.DeepEqual(got, names) {
		t.Fatalf("names %v expected %v", got, names)
	}
	if contentRange != "" && rec.Header().Get("Content-Range") != contentRange {
		t.Fatalf("range %q expected %q", rec.Header().Get("Content-Range"), contentRange)
	}
	applied := ""
	if strings.Contains(prefer, "count=exact") {
		applied = "count=exact"
	}
	if rec.Header().Get("Preference-Applied") != applied {
		t.Fatal(rec.Header())
	}
}
func Test303_1(t *testing.T) {
	check(t, "order=id.asc&limit=2&offset=2", "count=exact", []string{"Charlie", "Delta, comma"}, "2-3/7", 200, "")
}
func Test303_2(t *testing.T) {
	check(t, "order=id.asc&limit=2&offset=2", "", []string{"Charlie", "Delta, comma"}, "2-3/*", 200, "")
}
func Test303_3(t *testing.T) {
	check(t, "name=in.(\"Delta, comma\",Zeta)&order=name.asc", "", []string{"Delta, comma", "Zeta"}, "", 200, "")
}
func Test303_4(t *testing.T) {
	check(t, "sku=is.not_null&order=id.asc", "", []string{"Beta", "Delta, comma", "Zeta"}, "", 200, "")
}
func Test303_5(t *testing.T) {
	check(t, "qty=not.gt.10&order=id.asc", "", []string{"Alpha", "Beta", "Charlie"}, "", 200, "")
	check(t, "qty=not.gte.10&order=id.asc", "", []string{"Alpha", "Beta"}, "", 200, "")
	check(t, "qty=not.lt.10&order=id.asc", "", []string{"Charlie", "Delta, comma", "Echo", "Zeta", "eta"}, "", 200, "")
	check(t, "qty=not.lte.10&order=id.asc", "", []string{"Delta, comma", "Echo", "Zeta", "eta"}, "", 200, "")
}
func Test303_6(t *testing.T) {
	check(t, "or=(name.eq.\"Delta, comma\",qty.eq.1)&order=id.asc", "", []string{"Alpha", "Delta, comma"}, "", 200, "")
}
func Test303_7(t *testing.T) {
	check(t, "and=(name.eq.\"Delta, comma\",qty.eq.20)", "", []string{"Delta, comma"}, "", 200, "")
}
func Test303_8(t *testing.T) {
	check(t, "and=(qty.not.gte.5,active.is.true)", "", []string{"Alpha"}, "", 200, "")
}
func Test303_9(t *testing.T) {
	check(t, "or=(qty.not.lte.50,name.eq.Beta)&order=id.asc", "", []string{"Beta", "eta"}, "", 200, "")
}
func Test303_10(t *testing.T) {
	check(t, "active=is.true&or=(qty.lt.5,qty.gt.20)&order=id.asc&limit=1", "count=exact", []string{"Alpha"}, "0-0/2", 200, "")
}
func Test303_11(t *testing.T) { check(t, "qty=gt.100000", "count=exact", []string{}, "*/0", 200, "") }
func Test303_12(t *testing.T) {
	check(t, "limit=2&offset=50", "count=exact", []string{}, "*/7", 200, "")
}
func Test303_13(t *testing.T) { check(t, "qty=gt.100000", "", []string{}, "*/*", 200, "") }
func Test303_14(t *testing.T) {
	check(t, "name=match.gears", "", nil, "", 400, "match")
	check(t, "name=imatch.gears", "", nil, "", 400, "imatch")
	check(t, "name=isdistinct.gears", "", nil, "", 400, "isdistinct")
	check(t, "name=fts(english).gears", "", nil, "", 400, "fts(english)")
	check(t, "name=plfts.gears", "", nil, "", 400, "plfts")
	check(t, "name=phfts.gears", "", nil, "", 400, "phfts")
	check(t, "name=wfts.gears", "", nil, "", 400, "wfts")
	check(t, "name=cs.gears", "", nil, "", 400, "cs")
	check(t, "name=cd.gears", "", nil, "", 400, "cd")
	check(t, "name=ov.gears", "", nil, "", 400, "ov")
	check(t, "name=sl.gears", "", nil, "", 400, "sl")
	check(t, "name=sr.gears", "", nil, "", 400, "sr")
	check(t, "name=nxr.gears", "", nil, "", 400, "nxr")
	check(t, "name=nxl.gears", "", nil, "", 400, "nxl")
	check(t, "name=adj.gears", "", nil, "", 400, "adj")
	check(t, "name=like(any).gears", "", nil, "", 400, "like(any)")
	check(t, "name=like(all).gears", "", nil, "", 400, "like(all)")
	check(t, "not.and=(qty.gte.5,qty.lte.20)", "", nil, "", 400, "not.and")
	check(t, "not.or=(qty.gte.5,qty.lte.20)", "", nil, "", 400, "not.or")
}
func Test303_15(t *testing.T) {
	check(t, "or=(secret.eq.hidden,name.eq.Alpha)", "", nil, "", 400, "secret")
}
func Test303_17(t *testing.T) { check(t, "order=secret.asc", "count=exact", nil, "", 400, "secret") }
func Test303_18(t *testing.T) {
	check(t, "select=name&order=id.asc&limit=2", "count=exact", []string{"Alpha", "Beta"}, "0-1/7", 200, "")
}
func Test303_19(t *testing.T) {
	check(t, "order=id.asc&limit=2", "return=representation, count=exact", []string{"Alpha", "Beta"}, "0-1/7", 200, "")
}
func Test303_20(t *testing.T) {
	check(t, "order=id.asc", "count=exact", []string{"Alpha", "Beta", "Charlie", "Delta, comma", "Echo", "Zeta", "eta"}, "0-6/7", 200, "")
}
