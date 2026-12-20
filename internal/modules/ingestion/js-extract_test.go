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
