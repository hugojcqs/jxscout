package ingestion

import (
	"encoding/json"
	"maps"
	"net/url"
	"slices"
	"strings"

	"github.com/herraristotle/jxscout/internal/core/errutil"

	"github.com/PuerkitoBio/goquery"
)

type extractedJS struct {
	scriptURLs    []string // script URLs
	inlineScripts []string // actual scripts that were inlined
}

func extractJS(htmlContent string, pageURL string) (extractedJS, error) {
	doc, err := goquery.NewDocumentFromReader(strings.NewReader(htmlContent))
	if err != nil {
		return extractedJS{}, errutil.Wrap(err, "failed to read document")
	}

	base, err := url.Parse(pageURL)
	if err != nil {
		return extractedJS{}, errutil.Wrap(err, "failed to parse url")
	}

	return extractedJS{
		scriptURLs:    extractJavascriptURLs(doc, base),
		inlineScripts: extractInlineJavascript(doc),
	}, nil
}

// The elements that name a script: the ones a browser loads, the ones it is
// told to fetch ahead, and the components Astro hydrates when they come into view.
const scriptElements = `script[src], link[rel="modulepreload"][href], link[rel="preload"][as="script"][href], link[rel="prefetch"][as="script"][href], astro-island`

var scriptAttributes = []string{"src", "href", "component-url", "renderer-url", "before-hydration-url"}

// extractJavascriptURLs resolves every script the page names as a browser
// does: against <base href> when there is one, else against the page's URL,
// keeping the port and the query.
func extractJavascriptURLs(doc *goquery.Document, base *url.URL) []string {
	if href, ok := doc.Find("base[href]").First().Attr("href"); ok {
		if b, err := base.Parse(href); err == nil {
			base = b
		}
	}

	urls := []string{}
	seen := map[string]bool{}
	add := func(ref string) {
		u, err := base.Parse(strings.TrimSpace(ref))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
			return // data: and blob: scripts have nothing to fetch
		}
		u.Fragment = ""

		if !seen[u.String()] {
			seen[u.String()] = true
			urls = append(urls, u.String())
		}
	}

	doc.Find(scriptElements).Each(func(_ int, s *goquery.Selection) {
		for _, attribute := range scriptAttributes {
			if ref, ok := s.Attr(attribute); ok {
				add(ref)
			}
		}
	})

	// An import map says where each module a script imports by name is.
	doc.Find(`script[type="importmap"]`).Each(func(_ int, s *goquery.Selection) {
		var importMap struct {
			Imports map[string]string            `json:"imports"`
			Scopes  map[string]map[string]string `json:"scopes"`
		}
		if json.Unmarshal([]byte(s.Text()), &importMap) != nil {
			return
		}
		targets := slices.Collect(maps.Values(importMap.Imports))
		for _, scope := range importMap.Scopes {
			targets = slices.AppendSeq(targets, maps.Values(scope))
		}
		slices.Sort(targets)
		for _, target := range targets {
			if strings.HasSuffix(target, "js") { // a target ending in / is a directory of modules
				add(target)
			}
		}
	})

	// Next.js pages router: the build id places the manifest that lists every page's chunks.
	// The page's own scripts say where _next is, behind a basePath or on a CDN.
	var next struct {
		BuildID     string `json:"buildId"`
		AssetPrefix string `json:"assetPrefix"`
	}
	if json.Unmarshal([]byte(doc.Find(`script#__NEXT_DATA__`).Text()), &next) == nil && next.BuildID != "" {
		prefix := next.AssetPrefix
		for _, u := range urls {
			if before, _, ok := strings.Cut(u, "/_next/static/"); ok {
				prefix = before
				break
			}
		}
		for _, name := range []string{"_buildManifest.js", "_ssgManifest.js"} {
			add(prefix + "/_next/static/" + url.PathEscape(next.BuildID) + "/" + name)
		}
	}

	return urls
}

func extractInlineJavascript(doc *goquery.Document) []string {
	inlineJS := []string{}

	doc.Find("script").Each(func(i int, s *goquery.Selection) {
		_, exists := s.Attr("src")
		if exists {
			return
		}

		content := s.Text()
		if content == "" {
			return
		}

		switch s.AttrOr("type", "") {
		case "application/ld+json", "importmap":
			return
		case "application/json":
			// The state a framework hands its page (__NEXT_DATA__, __NUXT_DATA__) holds paths and keys.
			// In brackets it is an expression the analyzers can read.
			content = "(" + content + ")"
		}

		inlineJS = append(inlineJS, content)
	})

	return inlineJS
}
