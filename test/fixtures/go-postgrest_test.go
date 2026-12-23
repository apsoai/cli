package handlers_test

import (
	"app/autogen/handlers"
	"app/autogen/middleware"
	"app/autogen/models"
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
	rec := request(t, "", query, prefer)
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

func request(t *testing.T, suffix, query, prefer string) *httptest.ResponseRecorder {
	t.Helper()
	return requestAs(t, suffix, query, prefer, []string{"reader"})
}
func requestAs(t *testing.T, suffix, query, prefer string, roles []string) *httptest.ResponseRecorder {
	t.Helper()
	db, err := gorm.Open(postgres.Open(os.Getenv("TEST_DATABASE_URL")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sql, _ := db.DB()
	defer sql.Close()
	sql.SetMaxOpenConns(1)
	gin.SetMode(gin.TestMode)
	models.UseNames(db)
	r := gin.New()
	r.Use(middleware.FixtureCaller(roles))
	handlers.NewGadgetHandler(services.NewGadgetService(db)).RegisterRoutes(r.Group("/api"))
	// Encode values as a client would, including quotes and spaces.
	values, err := url.ParseQuery(query)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("GET", "/api/gadgets"+suffix+"?"+values.Encode(), nil)
	req.Header.Set("X-Crud-Dialect", "postgrest")
	if prefer != "" {
		req.Header.Set("Prefer", prefer)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}
func Test226_1(t *testing.T) {
	const exact = "9007199254740993.123456789012345678"
	const rounded = "9007199254740994"
	const exactName = "decimal-exact"
	const roundedName = "decimal-rounded"

	db, err := gorm.Open(postgres.Open(os.Getenv("TEST_DATABASE_URL")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := sqlDB.Close(); err != nil {
			t.Error(err)
		}
	})
	if err := db.Exec(`INSERT INTO gadget (name, price) VALUES (?, CAST(? AS numeric)), (?, CAST(? AS numeric))`,
		exactName, exact, roundedName, rounded).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := db.Exec("DELETE FROM gadget WHERE name IN (?, ?)", exactName, roundedName).Error; err != nil {
			t.Error(err)
		}
	})

	check(t, "select=name&price=eq."+exact, "", []string{exactName}, "", 200, "")
	check(t, "select=name&price=eq.9.007199254740993123456789012345678e15", "", []string{exactName}, "", 200, "")
	check(t, "select=name&price=eq."+rounded, "", []string{roundedName}, "", 200, "")
	check(t, "select=name&and=(price.gt."+exact+",price.lte."+rounded+")", "", []string{roundedName}, "", 200, "")
	check(t, "select=name&and=(price.gte."+exact+",price.lt."+rounded+")", "", []string{exactName}, "", 200, "")
	check(t, "select=name&price=in.("+exact+",-1)", "", []string{exactName}, "", 200, "")
	check(t, "select=name&name=in.("+exactName+","+roundedName+")&price=not.in.("+exact+",-1)", "", []string{roundedName}, "", 200, "")
}

func Test303_1(t *testing.T) {
	check(t, "order=id.asc&limit=2&offset=2", "count=exact", []string{"Charlie", "Delta, comma"}, "2-3/7", 206, "")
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
	check(t, "active=is.true&or=(qty.lt.5,qty.gt.20)&order=id.asc&limit=1", "count=exact", []string{"Alpha"}, "0-0/2", 206, "")
}
func Test303_11(t *testing.T) { check(t, "qty=gt.100000", "count=exact", []string{}, "*/0", 200, "") }
func Test303_12(t *testing.T) {
	check(t, "limit=2&offset=7", "count=exact", []string{}, "*/7", 206, "")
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
	check(t, "select=name&order=id.asc&limit=2", "count=exact", []string{"Alpha", "Beta"}, "0-1/7", 206, "")
}
func Test303_19(t *testing.T) {
	check(t, "order=id.asc&limit=2", "return=representation, count=exact", []string{"Alpha", "Beta"}, "0-1/7", 206, "")
}
func Test303_20(t *testing.T) {
	check(t, "order=id.asc", "count=exact", []string{"Alpha", "Beta", "Charlie", "Delta, comma", "Echo", "Zeta", "eta"}, "0-6/7", 200, "")
}

func projected(t *testing.T, suffix, query, expected string) {
	t.Helper()
	rec := request(t, suffix, query, "")
	var got, want interface{}
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &got) != nil || json.Unmarshal([]byte(expected), &want) != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("%s %s: got %d %s, want %s", suffix, query, rec.Code, rec.Body, expected)
	}
}
func Test397_1(t *testing.T) {
	projected(t, "", "select=name,sku&order=id.asc&limit=2", `[{"name":"Alpha","sku":null},{"name":"Beta","sku":"B-1"}]`)
}
func Test397_2(t *testing.T) {
	projected(t, "", "select=id,label:name,enabled:active&id=eq.2", `[{"id":2,"label":"Beta","enabled":false}]`)
}
func Test397_3(t *testing.T) { projected(t, "/2", "select=label:name,qty", `{"label":"Beta","qty":5}`) }
func Test397_4(t *testing.T) {
	projected(t, "", "select=name&limit=1&order=id.asc", `[{"name":"Alpha"}]`)
	projected(t, "/1", "select=name", `{"name":"Alpha"}`)
	for _, suffix := range []string{"", "/1"} {
		rec := request(t, suffix, "", "")
		for _, key := range []string{"id", "createdAt", "updatedAt", "categoryId"} {
			if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"`+key+`":`) {
				t.Fatal(rec.Body)
			}
		}
	}
}
func Test397_5(t *testing.T) {
	check(t, "meta->>color=eq.red", "", nil, "", 400, "JSON path")
	for _, suffix := range []string{"", "/1"} {
		for sel, feature := range map[string]string{"qty::text": "cast", "meta->>color": "json path", "total:qty.sum()": "aggregate", "count()": "aggregate", "nope": "nope"} {
			rec := request(t, suffix, "select="+sel, "")
			if rec.Code != 400 || !strings.Contains(strings.ToLower(rec.Body.String()), feature) {
				t.Fatalf("%s %s: %d %s", suffix, sel, rec.Code, rec.Body)
			}
		}
	}
}

func Test397_6(t *testing.T) {
	data, err := os.ReadFile("projection.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		ID, Path, Query, Prefer string
		Expected                struct {
			Status  int
			Body    interface{}
			Headers map[string]string
		}
	}
	if err := json.Unmarshal(data, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("invalid projection cases: %v", err)
	}
	for _, c := range cases {
		t.Run(c.ID, func(t *testing.T) {
			rec := request(t, c.Path, c.Query, c.Prefer)
			var body interface{}
			if rec.Code != c.Expected.Status || (rec.Code == 200 && (json.Unmarshal(rec.Body.Bytes(), &body) != nil || !reflect.DeepEqual(body, c.Expected.Body))) {
				t.Fatalf("%d %s, expected %v", rec.Code, rec.Body, c.Expected)
			}
			for key, want := range c.Expected.Headers {
				if rec.Header().Get(key) != want {
					t.Errorf("%s: got %q, want %q", key, rec.Header().Get(key), want)
				}
			}
		})
	}
}

func Test398_1(t *testing.T) {
	projected(t, "/1", "select=category(*)", `{"category":{"id":1,"name":"Tools"}}`)
	projected(t, "", "name=eq.Alpha&select=name,category(name)", `[{"name":"Alpha","category":{"name":"Tools"}}]`)
}
func Test398_2(t *testing.T) {
	projected(t, "", "name=eq.Alpha&select=name,notes(name,steps(name))", `[{"name":"Alpha","notes":[{"name":"first","steps":[{"name":"detail"}]},{"name":"second","steps":[]}]}]`)
	projected(t, "", "name=eq.Alpha&select=name,tags(name)", `[{"name":"Alpha","tags":[{"name":"red"},{"name":"blue"}]}]`)
}
func Test398_3(t *testing.T) {
	projected(t, "", "select=name,notes(name)&order=id.asc&limit=2", `[{"name":"Alpha","notes":[{"name":"first"},{"name":"second"}]},{"name":"Beta","notes":[]}]`)
	projected(t, "", "name=eq.Alpha&select=label:name,notes(title:name)", `[{"label":"Alpha","notes":[{"title":"first"},{"title":"second"}]}]`)
	projected(t, "", "name=eq.Beta&select=notes(name)", `[{"notes":[]}]`)
}
func Test398_4(t *testing.T) {
	projected(t, "/1", "select=name,category(name),notes(steps(name))", `{"name":"Alpha","category":{"name":"Tools"},"notes":[{"steps":[{"name":"detail"}]},{"steps":[]}]}`)
}
func Test398_5(t *testing.T) {
	for _, suffix := range []string{"", "/1"} {
		for query, name := range map[string]string{
			"select=nope(name)": "nope", "select=notes(nope(id))": "nope", "select=notes(missing)": "missing",
			"select=items:notes(name)": "alias", "select=...category(name)": "spread", "select=notes()": "empty",
			"select=notes(name)&notes.order=name.desc": "order", "select=notes(name)&notes.limit=1": "limit", "select=notes(name)&notes.offset=1": "offset",
		} {
			rec := request(t, suffix, query, "")
			if rec.Code != 400 || !strings.Contains(strings.ToLower(rec.Body.String()), name) {
				t.Fatalf("%s %s: %d %s", suffix, query, rec.Code, rec.Body)
			}
		}
	}
}
func Test398_6(t *testing.T) {
	for _, suffix := range []string{"", "/1"} {
		for _, query := range []string{"select=name,category(name)", "select=name,notes(steps(name))"} {
			rec := requestAs(t, suffix, query, "", nil)
			if rec.Code != 403 {
				t.Fatalf("%s %s: %d %s", suffix, query, rec.Code, rec.Body)
			}
		}
	}
}

func Test399_1(t *testing.T) {
	check(t, "select=name,notes!inner(name)&notes.name=in.(first,second)&limit=1", "count=exact", []string{"Alpha"}, "0-0/1", 200, "")
	projected(t, "", "select=name,notes!inner(name)&notes.name=eq.first&notes.name=eq.second", "[]")
	projected(t, "", "select=name,tags!inner(name)&tags.name=eq.red", `[{"name":"Alpha","tags":[{"name":"red"}]}]`)
}
func Test399_2(t *testing.T) {
	projected(t, "", "select=name,category(name)&category.name=eq.Other&order=id&limit=1", `[{"name":"Alpha","category":null}]`)
	projected(t, "/1", "select=notes(name)&notes.name=eq.second", `{"notes":[{"name":"second"}]}`)
}
func Test399_3(t *testing.T) {
	check(t, "select=name&order=category(name).asc.nullslast,id.asc&limit=2", "", []string{"Beta", "Alpha"}, "", 200, "")
	check(t, "select=name&order=category(name).desc,id.asc&limit=2", "", []string{"Alpha", "Charlie"}, "", 200, "")
}
func Test399_4(t *testing.T) {
	for query, name := range map[string]string{
		"select=notes!inner(name)&name=eq.Alpha": "inner", "notes=is.null": "null", "notes=not.is.null": "null",
		"select=notes(name)&notes.missing=eq.x": "missing", "order=notes(name)": "notes", "order=category(missing)": "missing",
	} {
		check(t, query, "", nil, "", 400, name)
	}
}
func Test399_5(t *testing.T) {
	for _, query := range []string{"select=category!inner(name)&category.name=eq.Tools", "select=name&category.name=eq.Tools", "order=category(name)", "select=notes(steps(name))&notes.steps.name=eq.detail"} {
		rec := requestAs(t, "", query, "", nil)
		if rec.Code != 403 {
			t.Fatalf("%s: %d %s", query, rec.Code, rec.Body)
		}
	}
}
