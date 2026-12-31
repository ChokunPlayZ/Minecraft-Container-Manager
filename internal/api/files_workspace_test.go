package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"github.com/mcm-panel/mcm/internal/auth"
	"github.com/mcm-panel/mcm/internal/servers"
)

type filesAPI struct {
	t       *testing.T
	handler http.Handler
	store   *servers.Store
	login   func(permissions ...string) string
}

func newFilesAPI(t *testing.T) filesAPI {
	t.Helper()
	database, _ := newUsersTestServer(t)
	seedPermissionServer(t, database, "one", 25565)
	users, sessions := auth.NewUsers(database.DB), auth.NewManager(database.DB)
	store := servers.NewStore(database, nil, nil, 25565, 25575, t.TempDir(), "")
	count := 0
	return filesAPI{t: t, store: store,
		handler: New(Options{DB: database, Users: users, Sessions: sessions, Servers: store}),
		login: func(permissions ...string) string {
			t.Helper()
			count++
			user, err := users.CreateWithAccess(context.Background(), "files"+strconv.Itoa(count)+"@example.test", "hash",
				auth.Access{Role: "custom", Permissions: append(permissions, "servers.view"), ServerIDs: []string{"one"}})
			if err != nil {
				t.Fatal(err)
			}
			token, err := sessions.Create(context.Background(), user.ID)
			if err != nil {
				t.Fatal(err)
			}
			return token
		}}
}

// call sends a request and returns the response with its decoded body.
func (a filesAPI) call(token, method, path, body string, status int) (*httptest.ResponseRecorder, map[string]any) {
	a.t.Helper()
	rr := permissionRequest(a.t, a.handler, token, method, "/api/servers/one"+path, body)
	if rr.Code != status {
		a.t.Fatalf("%s %s: got %d, want %d: %s", method, path, rr.Code, status, rr.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(rr.Body.Bytes(), &decoded); err != nil {
		a.t.Fatal(err)
	}
	return rr, decoded
}

func (a filesAPI) put(rel, content string) {
	a.t.Helper()
	if _, err := a.store.WriteFileContent("one", rel, content); err != nil {
		a.t.Fatal(err)
	}
}

func results(t *testing.T, body map[string]any) []map[string]any {
	t.Helper()
	list, ok := body["results"].([]any)
	if !ok {
		t.Fatalf("no results: %v", body)
	}
	out := []map[string]any{}
	for _, item := range list {
		out = append(out, item.(map[string]any))
	}
	return out
}

func errorCode(body map[string]any) any {
	detail, _ := body["error"].(map[string]any)
	return detail["code"]
}

func TestFileWorkspacePermissions(t *testing.T) {
	a := newFilesAPI(t)
	tokens := map[string]string{"files.read": a.login("files.read"), "files.write": a.login("files.write"), "files.delete": a.login("files.delete")}
	for _, tc := range []struct{ method, path, permission string }{
		{"GET", "/files/versions?path=a.txt", "files.read"},
		{"GET", "/files/versions/1?path=a.txt", "files.read"},
		{"GET", "/files/trash", "files.read"},
		{"POST", "/files/copy", "files.write"},
		{"POST", "/files/move", "files.write"},
		{"POST", "/files/trash/restore", "files.write"},
		{"POST", "/files/trash", "files.delete"},
		{"DELETE", "/files/trash/3f0c5e0e-52a5-4bd5-9b63-a1a7a5a1d7a4", "files.delete"},
	} {
		for permission, token := range tokens {
			rr := permissionRequest(t, a.handler, token, tc.method, "/api/servers/one"+tc.path, `{}`)
			if (rr.Code != http.StatusForbidden) != (permission == tc.permission) {
				t.Errorf("%s %s with %s: %d %s", tc.method, tc.path, permission, rr.Code, rr.Body.String())
			}
		}
	}
}

func TestFileTransferAndTrashAPI(t *testing.T) {
	a := newFilesAPI(t)
	token := a.login("files.read", "files.write", "files.delete")
	a.put("a.txt", "a")
	a.put("b.txt", "b")
	a.put("dest/b.txt", "existing")

	// Failures are itemized, and nothing is replaced unless asked.
	_, body := a.call(token, "POST", "/files/copy", `{"paths":["a.txt","b.txt","missing"],"dest":"dest"}`, 200)
	got := results(t, body)
	if got[0]["status"] != "done" || got[1]["status"] != "conflict" || got[1]["code"] != "already_exists" || got[2]["status"] != "failed" || got[2]["code"] != "not_found" {
		t.Fatalf("copy: %v", got)
	}
	_, body = a.call(token, "POST", "/files/move", `{"paths":["b.txt"],"dest":"dest","on_conflict":"replace"}`, 200)
	if got = results(t, body); got[0]["status"] != "done" || got[0]["replaced_trash_id"] == nil {
		t.Fatalf("replace: %v", got)
	}
	_, body = a.call(token, "POST", "/files/trash", `{"paths":["a.txt"]}`, 200)
	id, _ := results(t, body)[0]["trash_id"].(string)
	_, body = a.call(token, "GET", "/files/trash", "", 200)
	if entries := body["entries"].([]any); len(entries) != 2 {
		t.Fatalf("trash: %v", entries)
	}
	_, body = a.call(token, "POST", "/files/trash/restore", `{"ids":["`+id+`"]}`, 200)
	if got = results(t, body); got[0]["status"] != "done" || got[0]["target"] != "a.txt" {
		t.Fatalf("restore: %v", got)
	}
	if _, body = a.call(token, "DELETE", "/files/trash/"+id, "", 404); errorCode(body) != "not_found" {
		t.Fatalf("purge a restored item: %v", body)
	}

	a.call(token, "POST", "/files/copy", `{"paths":[],"dest":""}`, 400)
	a.call(token, "POST", "/files/copy", `{"paths":["a.txt"],"dest":"../two"}`, 400)
	a.call(token, "POST", "/files/copy", `{"paths":["a.txt"],"dest":"dest","on_conflict":"overwrite"}`, 400)
	a.call(token, "POST", "/files/trash", `not json`, 400)

	if _, body = a.call(token, "POST", "/files/rename", `{"path":"a.txt","name":"dest","no_replace":true}`, 409); errorCode(body) != "already_exists" {
		t.Fatalf("rename: %v", body)
	}
}

func TestFileVersionsAPI(t *testing.T) {
	a := newFilesAPI(t)
	token := a.login("files.read")
	a.put("config/a b.yml", "first")
	a.put("config/a b.yml", "second")
	query := "?path=" + url.QueryEscape("config/a b.yml")
	_, body := a.call(token, "GET", "/files/versions"+query, "", 200)
	versions := body["versions"].([]any)
	if len(versions) != 2 || versions[0].(map[string]any)["current"] != true {
		t.Fatalf("versions: %v", versions)
	}
	id := strconv.Itoa(int(versions[1].(map[string]any)["id"].(float64)))
	rr, body := a.call(token, "GET", "/files/versions/"+id+query, "", 200)
	if body["content"] != "first" || rr.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("version: %v %v", body, rr.Header())
	}
	a.call(token, "GET", "/files/versions/"+id+"?path=other.yml", "", 404)
	a.call(token, "GET", "/files/versions/abc"+query, "", 400)
}

func TestPropertiesRevisionAPI(t *testing.T) {
	a := newFilesAPI(t)
	editor, writeOnly := a.login("servers.edit", "files.read"), a.login("servers.edit")
	a.put("server.properties", "motd=a\n")
	_, opened := a.call(editor, "GET", "/properties", "", 200)
	revision, _ := opened["revision"].(string)
	a.put("server.properties", "motd=b\n")

	stale := `{"content":"motd=c\n","expected_revision":"` + revision + `"}`
	_, body := a.call(editor, "PUT", "/properties", stale, 409)
	current, _ := body["current"].(map[string]any)
	if errorCode(body) != "file_changed" || current["content"] != "motd=b\n" {
		t.Fatalf("conflict: %v", body)
	}
	// Without permission to read files, the conflict must not reveal them.
	rr, _ := a.call(writeOnly, "PUT", "/properties", stale, 409)
	if strings.Contains(rr.Body.String(), "motd=b") {
		t.Fatalf("content leaked: %s", rr.Body.String())
	}
	next, _ := current["revision"].(string)
	a.call(editor, "PUT", "/properties", `{"content":"motd=c\n","expected_revision":"`+next+`"}`, 200)
	a.call(editor, "PUT", "/properties", `{"content":"motd=d\n"}`, 200)
}

func TestWorkspaceFileConflictRespectsReadPermission(t *testing.T) {
	a := newFilesAPI(t)
	writeOnly := a.login("files.write")
	a.put("a.yml", "original text")
	body := "{\"path\":\"a.yml\",\"content\":\"edited\",\"expected_revision\":\"stale\"}"
	_, resp := a.call(writeOnly, "PUT", "/files/content", body, http.StatusConflict)
	if _, included := resp["current"]; included || errorCode(resp) != "file_changed" {
		t.Fatalf("conflict without read permission: %v", resp)
	}
}
