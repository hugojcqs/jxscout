package ingestion

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/herraristotle/jxscout/internal/core/errutil"

	"github.com/PuerkitoBio/goquery"
)

type extractedJS struct {
	scriptURLs    []string // script URLs
	inlineScripts []string // actual scripts that were inlined
	metaPolicy    string   // <meta http-equiv="Content-Security-Policy">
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

	inline := extractInlineJavascript(doc)
	if handlers := extractHandlers(doc); handlers != "" {
		inline = append(inline, handlers)
	}

	metaPolicy := ""
	doc.Find("meta[http-equiv][content]").EachWithBreak(func(_ int, s *goquery.Selection) bool {
		if strings.EqualFold(s.AttrOr("http-equiv", ""), "Content-Security-Policy") {
			metaPolicy = s.AttrOr("content", "")
		}
		return metaPolicy == ""
	})

	return extractedJS{
		scriptURLs:    extractJavascriptURLs(doc, base),
		inlineScripts: inline,
		metaPolicy:    metaPolicy,
	}, nil
}

// A javascript: URL that does nothing, as every placeholder link has.
var idleScriptURL = regexp.MustCompile(`^\s*(void\s*\(?\s*0?\s*\)?|undefined|false|true|return false)?\s*;?\s*$`)

const maxHandlers = 500

// extractHandlers gathers the code a page holds in its attributes, onclick=
// and href="javascript:", as one script of one function each: the analyzers
// read a sink there as they do anywhere.
// shortcut: one handler that does not parse costs the file its analysis, as a server-side template left in the page would; save one file per handler when that is seen.
func extractHandlers(doc *goquery.Document) string {
	var out strings.Builder
	seen := map[string]bool{}
	add := func(s *goquery.Selection, attribute, code string) {
		code = strings.TrimSpace(code)
		if code == "" || seen[code] || len(seen) >= maxHandlers {
			return
		}
		seen[code] = true
		// A line comment in the handler would take the closing brace with it.
		fmt.Fprintf(&out, "(function (event) { %s\n}); // <%s> %s\n", code, goquery.NodeName(s), attribute)
	}

	doc.Find("*").Each(func(_ int, s *goquery.Selection) {
		for _, a := range s.Nodes[0].Attr {
			name := strings.ToLower(a.Key)
			switch {
			case strings.HasPrefix(name, "on") && len(name) > 2:
				add(s, name, a.Val)
			case name == "href" || name == "src" || name == "action" || name == "formaction":
				scheme, code, ok := strings.Cut(strings.TrimSpace(a.Val), ":")
				if !ok || !strings.EqualFold(scheme, "javascript") || idleScriptURL.MatchString(code) {
					continue
				}
				if decoded, err := url.PathUnescape(code); err == nil {
					code = decoded
				}
				add(s, name, code)
			}
		}
	})

	if out.Len() == 0 {
		return ""
	}
	return "// The code in this page's attributes: event handlers and javascript: URLs.\n" + out.String()
}

// policyScript is the page's Content-Security-Policy as an expression the csp
// analyzer reads: whether a sink can fire depends on it. Empty when nothing is
// known, as for a body a caller handed in without its headers.
func policyScript(header string, reportOnly, fetched bool, meta string) string {
	type policy struct {
		Policy string `json:"content-security-policy"`
		From   string `json:"from"`
	}
	var policies []policy
	if header != "" {
		from := "header"
		if reportOnly {
			from = "report-only header"
		}
		policies = append(policies, policy{header, from})
	}
	if meta != "" {
		policies = append(policies, policy{meta, "meta"})
	}
	if len(policies) == 0 {
		if !fetched {
			return ""
		}
		policies = []policy{{"", "none"}}
	}
	encoded, _ := json.Marshal(policies)
	return "// The page's Content-Security-Policy.\n(" + string(encoded) + ")"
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
