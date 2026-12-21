package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hugojcqs/jxscout/pkg/jxscout"
	jxscouttypes "github.com/hugojcqs/jxscout/pkg/types"
)

// start gives a server on a project of its own, under a home of its own.
func start(t *testing.T, scope ...string) *Server {
	t.Helper()
	t.Setenv("HOME", t.TempDir())

	ctx, cancel := context.WithCancel(context.Background())
	sdk, err := jxscout.Start(ctx, jxscouttypes.Options{
		ProjectName: "test", ScopePatterns: scope, Concurrency: 2, ChunkDiscovererBruteForceLimit: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancel()
		sdk.Database.Close()
	})
	return NewServer(sdk)
}

// call runs one tool and gives its answer as the client reads it.
func call(t *testing.T, s *Server, name string, arguments any) map[string]any {
	t.Helper()
	raw, _ := json.Marshal(map[string]any{"name": name, "arguments": arguments})
	result, rpcErr := s.handle(context.Background(), request{ID: json.RawMessage("1"), Method: "tools/call", Params: raw})
	if rpcErr != nil {
		t.Fatalf("%s: %v", name, rpcErr)
	}
	text, _ := json.Marshal(result.(map[string]any)["structuredContent"])
	var answer map[string]any
	if err := json.Unmarshal(text, &answer); err != nil {
		t.Fatal(err)
	}
	return answer
}

func TestBothProtocolGenerations(t *testing.T) {
	s := start(t, "app.example.com")

	in := strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}
{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"1999-01-01"}}}
`)
	var out bytes.Buffer
	if err := s.Run(context.Background(), in, &out); err != nil {
		t.Fatal(err)
	}

	answers := map[float64]map[string]any{}
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		var r map[string]any
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("%v: %s", err, line)
		}
		answers[r["id"].(float64)] = r
	}

	// The notification has no answer: three requests, three lines.
	if len(answers) != 3 {
		t.Fatalf("want 3 answers, got %d: %s", len(answers), out.String())
	}
	if v := answers[1]["result"].(map[string]any)["protocolVersion"]; v != "2025-06-18" {
		t.Errorf("initialize must answer the client's revision, got %v", v)
	}
	if v := answers[2]["result"].(map[string]any)["supportedVersions"].([]any)[0]; v != statelessVersion {
		t.Errorf("server/discover must name %s first, got %v", statelessVersion, v)
	}
	if code := answers[3]["error"].(map[string]any)["code"]; code != float64(-32022) {
		t.Errorf("an unknown revision must be refused with -32022, got %v", code)
	}
}

func TestIngestRefusesOutOfScope(t *testing.T) {
	requests := 0
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { requests++ }))
	defer target.Close()

	s := start(t, "app.example.com")

	for _, url := range []string{target.URL + "/", "file:///etc/passwd", "https://evil.test/app.example.com"} {
		answer := call(t, s, "ingest", map[string]any{"url": url})
		if answer["ok"] != false || answer["error"] != "out_of_scope" {
			t.Errorf("%s: want out_of_scope, got %v", url, answer)
		}
	}
	if requests != 0 {
		t.Errorf("an out-of-scope URL was requested %d times", requests)
	}
}

func TestArgumentsAreChecked(t *testing.T) {
	s := start(t, "app.example.com")

	for name, arguments := range map[string]map[string]any{
		"a misspelt filter":    {"hosts": []string{"app.example.com"}},
		"a limit over the max": {"limit": 100000},
		"a negative offset":    {"offset": -1},
	} {
		if answer := call(t, s, "matches", arguments); answer["error"] != "bad_arguments" {
			t.Errorf("%s: want bad_arguments, got %v", name, answer)
		}
	}

	// Text is taken, with a character of several bytes where the check stops reading.
	if !isText(strings.Repeat("a", 1023) + "é;") {
		t.Error("a body of text was refused")
	}

	// A body still compressed, as a JSON string carries it, and one of control bytes.
	for _, body := range []string{"\uFFFD\uFFFD\x1f\uFFFDfunction", "\x05x\x10\x00var a"} {
		answer := call(t, s, "ingest", map[string]any{"url": "https://app.example.com/a.js", "body": body})
		if answer["error"] != "bad_arguments" {
			t.Errorf("body %q: want bad_arguments, got %v", body, answer)
		}
	}
}

func TestReadStaysInsideTheProject(t *testing.T) {
	s := start(t, "app.example.com")

	outside := filepath.Join(os.Getenv("HOME"), "secret.txt")
	os.WriteFile(outside, []byte("secret"), 0600)
	inside := filepath.Join(s.workingDirectory(), "original", "app.example.com", "a.js")
	os.MkdirAll(filepath.Dir(inside), 0755)
	os.WriteFile(inside, []byte("one\ntwo\nthree\n"), 0600)

	for _, file := range []string{"../secret.txt", "../../secret.txt", "original/../../secret.txt", outside} {
		if answer := call(t, s, "read", map[string]any{"file": file}); answer["ok"] != false {
			t.Errorf("%s was read: %v", file, answer)
		}
	}

	answer := call(t, s, "read", map[string]any{"file": "original/app.example.com/a.js", "offset": 1, "limit": 1})
	if text := answer["item"].(map[string]any)["text"]; text != "2: two\n" {
		t.Errorf("want line 2 alone, got %q", text)
	}
	if next := answer["truncated"].(map[string]any)["next_offset"]; next != float64(2) {
		t.Errorf("want next_offset 2, got %v", next)
	}
}

// TestObfuscatedScriptIsDecoded hands in a script whose one request is hidden
// in a string array: with webcrack on PATH the request is found.
func TestObfuscatedScriptIsDecoded(t *testing.T) {
	for _, tool := range []string{"bun", "oxfmt", "webcrack"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not on PATH", tool)
		}
	}
	body, err := os.ReadFile("testdata/obfuscated.js")
	if err != nil {
		t.Fatal(err)
	}

	// It answers the guess at a source map, and nothing else is asked.
	target := httptest.NewServer(http.NotFoundHandler())
	defer target.Close()

	s := start(t, "127.0.0.1")
	if answer := call(t, s, "ingest", map[string]any{"url": target.URL + "/static/hidden.js", "body": string(body)}); answer["ok"] != true {
		t.Fatalf("ingest: %v", answer)
	}

	var decoded, request map[string]any
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		decoded = call(t, s, "matches", map[string]any{"analyzer": []string{"obfuscation"}, "tag": "deobfuscated"})
		if decoded["count"] == float64(1) {
			break
		}
	}
	if decoded["count"] != float64(1) {
		t.Fatalf("the file was not decoded: %v", call(t, s, "matches", nil))
	}
	if request = call(t, s, "matches", map[string]any{"analyzer": []string{"request"}, "value": "DELETE /api/v2/admin/users/*"}); request["count"] != float64(1) {
		t.Errorf("the hidden request was not found: %v", call(t, s, "matches", nil))
	}
}

// TestPipeline runs the whole of it on a small site: a page, a script it
// loads with a query string, a source map with a hostile source name, an
// inline script, and each way a script is found without being loaded: an
// import(), a worker, a build manifest, a SourceMap header and a source the
// map only names. It needs bun and oxfmt, as jxscout itself does.
func TestPipeline(t *testing.T) {
	for _, tool := range []string{"bun", "oxfmt"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not on PATH", tool)
		}
	}

	var cookies []string
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Security-Policy", "script-src 'self' 'unsafe-inline'")
		fmt.Fprint(w, `<!DOCTYPE html><html><head><script src="/static/app.js?v=1"></script>
<script src="/load.php?load=a"></script><script src="/load.php?load=b"></script>
<script src="/static/gone.js"></script><script src="/static/terse.js"></script>
<script src="https://cdn.other.test/lib.js"></script></head>
<body><a href="#" onclick="location.href = new URLSearchParams(location.search).get('next')">next</a>
<script>fetch("/api/from-inline");</script>
<script id="__NEXT_DATA__" type="application/json">{"buildId": "b1", "props": {"api": "/api/from-island"}}</script></body></html>`)
	})
	mux.HandleFunc("/static/app.js", func(w http.ResponseWriter, r *http.Request) {
		cookies = append(cookies, r.Header.Get("Cookie"))
		w.Header().Set("Content-Type", "application/javascript")
		fmt.Fprint(w, "function load(){new Worker(\"/static/worker.js\");import(\"./lazy.js\");return fetch(\"/api/from-bundle\")}\n"+
			"const API=\"/api/v2\";function refund(id){return fetch(`${API}/orders/${id}/refund`,{method:\"POST\"})}\n"+
			"function show(){document.body.innerHTML=decodeURIComponent(location.hash)}\n"+
			"window.addEventListener(\"message\",function(e){eval(e.data.code)});\n"+
			"//# sourceMappingURL=app.js.map\n")
	})
	// The same path, two scripts: the query chooses.
	mux.HandleFunc("/load.php", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "function load(){return fetch(\"/api/from-load-%s\")}\n", r.URL.Query().Get("load"))
	})
	// A single-page app's answer to a script that is gone: its index page, with 200.
	mux.HandleFunc("/static/gone.js", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "<!DOCTYPE html><html><body>app</body></html>")
	})
	// Real, and nothing in it that a guess from the text takes for JavaScript.
	mux.HandleFunc("/static/terse.js", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `self.__SSG_MANIFEST=new Set(["/api/from-terse"]);self.__SSG_MANIFEST_CB&&self.__SSG_MANIFEST_CB()`)
	})
	// Named by import() alone, its map by a header alone, its source by the map alone.
	mux.HandleFunc("/static/lazy.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("SourceMap", "lazy.js.map")
		fmt.Fprint(w, "function lazy(){return fetch(\"/api/from-lazy\")}\n")
	})
	mux.HandleFunc("/static/lazy.js.map", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"version": 3, "names": []string{}, "mappings": "AAAA", "sources": []string{"src/lazy.ts"}})
	})
	mux.HandleFunc("/static/src/lazy.ts", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "export const original: string = \"/api/from-original\";\n")
	})
	mux.HandleFunc("/asset-manifest.json", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"files": {"main.js": "/static/listed.js", "main.css": "/static/main.css"}}`)
	})
	mux.HandleFunc("/static/listed.js", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "function listed(){return fetch(\"/api/from-manifest\")}\n")
	})
	mux.HandleFunc("/static/app.js.map", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{
			"version": 3, "names": []string{}, "mappings": "AAAA",
			"sources": []string{"src/api.ts", "src/View.vue", "a/.:./.:./.:./.:./.:./.:./ESCAPED.txt"},
			"sourcesContent": []string{
				"export const users = \"/api/from-source\";\n",
				"<template><p v-html=\"note\"></p></template>\n<script>\nexport default { mounted() { fetch(\"/api/from-component\") } }\n</script>\n",
				"escaped",
			},
		})
	})
	var asked atomic.Bool
	mux.HandleFunc("/static/recorded.js", func(w http.ResponseWriter, r *http.Request) { asked.Store(true) })
	target := httptest.NewServer(mux)
	defer target.Close()

	s := start(t, "127.0.0.1")

	answer := call(t, s, "ingest", map[string]any{"url": target.URL + "/", "headers": map[string]string{"Cookie": "session=1"}})
	if answer["ok"] != true {
		t.Fatalf("ingest: %v", answer)
	}
	item := answer["item"].(map[string]any)
	if scripts := fmt.Sprint(item["scripts"]); !strings.Contains(scripts, "/static/app.js?v=1") {
		t.Errorf("the script must be queued with its query string, got %s", scripts)
	}
	if out := fmt.Sprint(item["out_of_scope"]); !strings.Contains(out, "cdn.other.test") {
		t.Errorf("the script on another host must be reported, got %s", out)
	}

	// Done when files exist and no step has an event waiting.
	var overview map[string]any
	deadline := time.Now().Add(90 * time.Second)
	for {
		overview = call(t, s, "overview", nil)["item"].(map[string]any)
		waiting := 0
		for _, step := range overview["work"].([]any) {
			waiting += int(step.(map[string]any)["waiting"].(float64))
		}
		if waiting == 0 && overview["files"].(map[string]any)["source"] != nil && !strings.Contains(fmt.Sprint(overview["fetches"]), "queued") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the pipeline did not finish: %v", overview)
		}
		time.Sleep(500 * time.Millisecond)
	}

	if failures := overview["last_failures"].([]any); len(failures) > 0 {
		t.Errorf("events failed: %v", failures)
	}
	// Inline: the script, the page's state, its attributes' code and its policy.
	for kind, want := range map[string]float64{"html": 1, "inline": 4, "source": 2} {
		if got := overview["files"].(map[string]any)[kind]; got != want {
			t.Errorf("want %v %s files, got %v", want, kind, got)
		}
	}
	if len(cookies) == 0 || cookies[0] != "session=1" {
		t.Errorf("the script must be asked for with the page's session, got %q", cookies)
	}

	// One path from each place a path can come from. A value is the source text, quotes included.
	paths := call(t, s, "matches", map[string]any{"value": "*/api/from-*", "unique": true})
	found := fmt.Sprint(paths["items"])
	for _, want := range []string{
		"/api/from-bundle", "/api/from-inline", "/api/from-source",
		"/api/from-load-a", "/api/from-load-b", "/api/from-lazy", "/api/from-original", "/api/from-manifest",
		"/api/from-island", "/api/from-component",
	} {
		if !strings.Contains(found, want) {
			t.Errorf("%s is missing from the matches: %s", want, found)
		}
	}

	// What the analyzers work out, as a hunter asks for it: by analyzer and by tag.
	for name, query := range map[string]map[string]any{
		"a request with its constant resolved": {"analyzer": []string{"request"}, "value": "POST /api/v2/orders/*/refund"},
		"a sink fed by the URL":                {"analyzer": []string{"sink"}, "tag": "tainted", "value": "*innerHTML*"},
		"a message handler with no check":      {"analyzer": []string{"message-listener"}, "tag": "origin-none"},
		"a sink in a component's template":     {"analyzer": []string{"sink"}, "value": "*v-html*"},
		"a sink in an attribute's handler":     {"analyzer": []string{"sink"}, "tag": "tainted", "value": "location.href*"},
		"the page's policy and what it allows": {"analyzer": []string{"csp"}, "tag": "csp-unsafe-inline"},
	} {
		if answer := call(t, s, "matches", query); answer["count"] == float64(0) {
			t.Errorf("%s was not found: %v; all matches: %v", name, answer, call(t, s, "matches", map[string]any{"analyzer": query["analyzer"]})["items"])
		}
	}

	// A script an earlier tool recorded is analysed from its body, with no request for it.
	since := time.Now().UTC().Format(time.DateTime)
	time.Sleep(1100 * time.Millisecond)
	recorded := call(t, s, "ingest", map[string]any{
		"url":  target.URL + "/static/recorded.js",
		"body": "function later(){return fetch(\"/api/from-bundle\")}\nfunction added(){return fetch(\"/api/from-body\")}\n",
	})
	if recorded["ok"] != true {
		t.Fatalf("ingest of a body: %v", recorded)
	}
	added := map[string]any{}
	for deadline := time.Now().Add(60 * time.Second); added["count"] != float64(1) && time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		// What the host first showed after the first run: the new path, and not the one both builds have.
		added = call(t, s, "matches", map[string]any{"analyzer": []string{"robust-paths"}, "value": "*/api/from-b*", "new_since": since, "unique": true})
	}
	if added["count"] != float64(1) || !strings.Contains(fmt.Sprint(added["items"]), "/api/from-body") {
		t.Errorf("new_since must give the one new path, got %v", added)
	}
	if asked.Load() {
		t.Error("a body handed in must not be asked for again")
	}
	if answer := call(t, s, "matches", map[string]any{"new_since": "yesterday"}); answer["ok"] != false {
		t.Errorf("a new_since that is no date must be refused, got %v", answer)
	}

	// What was named and not saved is listed with the reason.
	outcomes := map[string]string{}
	for _, f := range call(t, s, "fetches", map[string]any{"limit": 500})["items"].([]any) {
		f := f.(map[string]any)
		outcomes[strings.TrimPrefix(f["url"].(string), target.URL)] = f["outcome"].(string)
	}
	for url, want := range map[string]string{
		"/static/app.js?v=1":   "saved",
		"/static/worker.js":    "http_404",
		"/static/gone.js":      "not_javascript",
		"/static/terse.js":     "saved",
		"/asset-manifest.json": "parsed",
		"/ngsw.json":           "http_404",
		// Placed by the build id the page's state gives.
		"/_next/static/b1/_buildManifest.js": "http_404",
		"/static/main.css":                   "",
		"https://cdn.other.test/lib.js":      "out_of_scope",
	} {
		if outcomes[url] != want {
			t.Errorf("fetch of %s: want %q, got %q", url, want, outcomes[url])
		}
	}

	// A match names a file and a line that read gives back.
	match := call(t, s, "matches", map[string]any{"value": "*/api/from-source*"})["items"].([]any)[0].(map[string]any)
	read := call(t, s, "read", map[string]any{"file": match["file"], "offset": match["line"].(float64) - 1, "limit": 1})
	if text := fmt.Sprint(read["item"].(map[string]any)["text"]); !strings.Contains(text, "/api/from-source") {
		t.Errorf("%s line %v does not hold the match: %q", match["file"], match["line"], text)
	}

	// The bundle was formatted, or its first statement would share its line with the next: a formatter that fails leaves the file as received and says so in the log alone.
	formatted := false
	for _, item := range call(t, s, "matches", map[string]any{"value": "*/api/from-bundle*"})["items"].([]any) {
		row := item.(map[string]any)
		if !strings.HasSuffix(fmt.Sprint(row["file"]), "static/app.js") {
			continue
		}
		line := call(t, s, "read", map[string]any{"file": row["file"], "offset": row["line"].(float64) - 1, "limit": 1})
		text := fmt.Sprint(line["item"].(map[string]any)["text"])
		formatted = strings.Contains(text, "/api/from-bundle") && !strings.Contains(text, "Worker")
	}
	if !formatted {
		t.Error("static/app.js was not formatted")
	}

	hits := call(t, s, "search", map[string]any{"pattern": `/api/from-(bundle|source)`, "kind": []string{"js", "source"}})
	// The bundle, the script handed in as a body, and the source the map gave back.
	if hits["count"] != float64(3) {
		t.Errorf("want 3 search hits, got %v", hits)
	}

	// The hostile source name wrote nothing outside the project.
	filepath.WalkDir(os.Getenv("HOME"), func(path string, d os.DirEntry, err error) error {
		if err == nil && d.Name() == "ESCAPED.txt" && !strings.HasPrefix(path, s.workingDirectory()+string(filepath.Separator)+"sourcemaps") {
			t.Errorf("a source escaped to %s", path)
		}
		return nil
	})
}
