package ingestion

import (
	"net/url"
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

// extractJavascriptURLs resolves every script the page loads as a browser
// does: against <base href> when there is one, else against the page's URL,
// keeping the port and the query. Preloaded modules count: the browser fetches
// them before any script asks.
func extractJavascriptURLs(doc *goquery.Document, base *url.URL) []string {
	if href, ok := doc.Find("base[href]").First().Attr("href"); ok {
		if b, err := base.Parse(href); err == nil {
			base = b
		}
	}

	urls := []string{}
	seen := map[string]bool{}

	doc.Find(`script[src], link[rel="modulepreload"][href], link[rel="preload"][as="script"][href]`).Each(func(_ int, s *goquery.Selection) {
		ref, ok := s.Attr("src")
		if !ok {
			ref = s.AttrOr("href", "")
		}

		u, err := base.Parse(strings.TrimSpace(ref))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
			return // data: and blob: scripts have nothing to fetch
		}
		u.Fragment = ""

		if !seen[u.String()] {
			seen[u.String()] = true
			urls = append(urls, u.String())
		}
	})

	return urls
}

func extractInlineJavascript(doc *goquery.Document) []string {
	inlineJS := []string{}

	doc.Find("script").Each(func(i int, s *goquery.Selection) {
		_, exists := s.Attr("src")
		if exists {
			return
		}

		t, exists := s.Attr("type")
		if exists && (t == "application/ld+json" || t == "application/json") {
			return
		}

		content := s.Text()
		if content == "" {
			return
		}

		inlineJS = append(inlineJS, content)
	})

	return inlineJS
}
