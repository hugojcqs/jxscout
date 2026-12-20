package jxscout

import (
	"fmt"
	"net/url"
	"path"
	"strings"
)

// scope is the host patterns a project may fetch from. It has no default:
// with no pattern nothing is in scope, since a page names scripts on any host.
type scope []string

func newScope(patterns []string) (scope, error) {
	s := scope{}
	for _, p := range patterns {
		p = strings.ToLower(strings.TrimSpace(p))
		if p == "" {
			continue
		}
		if _, err := path.Match(p, ""); err != nil || strings.ContainsAny(p, "/:") {
			return nil, fmt.Errorf("scope %q is not a host pattern: give app.example.com or *.example.com", p)
		}
		s = append(s, p)
	}
	return s, nil
}

// IsInScope matches the URL's host alone. A pattern over the whole URL, as
// *example.com*, also passes https://evil.test/example.com.
func (s scope) IsInScope(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := strings.ToLower(u.Hostname())
	for _, p := range s {
		// A host holds no "/", so path.Match's * is a plain wildcard here.
		if ok, _ := path.Match(p, host); ok {
			return true
		}
	}
	return false
}
