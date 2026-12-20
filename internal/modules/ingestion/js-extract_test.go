package ingestion

import (
	"slices"
	"testing"
)

func TestExtractJS(t *testing.T) {
	page := `<html><head>
<base href="/app/">
<script src="https://cdn.example.com/base/_next/static/chunks/main-1.js"></script>
<link rel="prefetch" as="script" href="later.js">
<link rel="prefetch" href="/next-page.html">
<script type="importmap">{"imports": {"lib": "/vendor/lib.js", "dir/": "/vendor/dir/"}, "scopes": {"/a/": {"x": "/vendor/x.mjs"}}}</script>
<script type="application/ld+json">{"@type": "Thing"}</script>
</head><body>
<astro-island component-url="/_astro/Counter.abc.js" renderer-url="/_astro/client.def.js"></astro-island>
<script id="__NEXT_DATA__" type="application/json">{"buildId": "b1/d", "props": {"api": "/api/private"}}</script>
<script>boot()</script>
</body></html>`

	got, err := extractJS(page, "https://shop.example.com:8443/app/index.html")
	if err != nil {
		t.Fatal(err)
	}

	want := []string{
		"https://cdn.example.com/base/_next/static/chunks/main-1.js",
		"https://shop.example.com:8443/app/later.js",
		"https://shop.example.com:8443/_astro/Counter.abc.js",
		"https://shop.example.com:8443/_astro/client.def.js",
		"https://shop.example.com:8443/vendor/lib.js",
		"https://shop.example.com:8443/vendor/x.mjs",
		// Where the page's own scripts say _next is, not on the page's host.
		"https://cdn.example.com/base/_next/static/b1%2Fd/_buildManifest.js",
		"https://cdn.example.com/base/_next/static/b1%2Fd/_ssgManifest.js",
	}
	if !slices.Equal(got.scriptURLs, want) {
		t.Errorf("script URLs:\n got %q\nwant %q", got.scriptURLs, want)
	}

	// The page's state is kept as an expression; the import map and the linked data are not code.
	wantInline := []string{`({"buildId": "b1/d", "props": {"api": "/api/private"}})`, "boot()"}
	if !slices.Equal(got.inlineScripts, wantInline) {
		t.Errorf("inline scripts:\n got %q\nwant %q", got.inlineScripts, wantInline)
	}
}

func TestExtractHandlersAndPolicy(t *testing.T) {
	page := `<html><head>
<meta http-equiv="content-security-policy" content="script-src 'self'">
</head><body>
<a href="javascript:void(0)">nothing</a>
<a href="JavaScript:go(%22/admin%22)">admin</a>
<img src="x.png" onerror="report(this.src) // gone">
<button onclick="location.href = this.dataset.to">go</button>
<button onclick="location.href = this.dataset.to">again</button>
</body></html>`

	got, err := extractJS(page, "https://shop.example.com/")
	if err != nil {
		t.Fatal(err)
	}

	// One function each, once; a handler's own line comment does not swallow the closing brace.
	want := "// The code in this page's attributes: event handlers and javascript: URLs.\n" +
		"(function (event) { go(\"/admin\")\n}); // <a> href\n" +
		"(function (event) { report(this.src) // gone\n}); // <img> onerror\n" +
		"(function (event) { location.href = this.dataset.to\n}); // <button> onclick\n"
	if len(got.inlineScripts) != 1 || got.inlineScripts[0] != want {
		t.Errorf("handlers:\n got %q\nwant %q", got.inlineScripts, want)
	}
	if got.metaPolicy != "script-src 'self'" {
		t.Errorf("meta policy: got %q", got.metaPolicy)
	}

	for _, c := range []struct {
		header              string
		reportOnly, fetched bool
		meta, want          string
	}{
		{"default-src 'none'", false, true, "", `[{"content-security-policy":"default-src 'none'","from":"header"}]`},
		{"x", true, true, "y", `[{"content-security-policy":"x","from":"report-only header"},{"content-security-policy":"y","from":"meta"}]`},
		// Fetched without one: the page has none. Handed in as a body: nobody knows.
		{"", false, true, "", `[{"content-security-policy":"","from":"none"}]`},
		{"", false, false, "", ""},
	} {
		got := policyScript(c.header, c.reportOnly, c.fetched, c.meta)
		if c.want != "" {
			c.want = "// The page's Content-Security-Policy.\n(" + c.want + ")"
		}
		if got != c.want {
			t.Errorf("policyScript(%q, %v, %v, %q):\n got %q\nwant %q", c.header, c.reportOnly, c.fetched, c.meta, got, c.want)
		}
	}
}
