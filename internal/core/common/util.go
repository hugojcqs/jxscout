package common

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/herraristotle/jxscout/internal/core/errutil"
)

func NormalizeURL(rawURL string) string {
	parsedURL, err := url.Parse(rawURL)
	if err != nil {
		slog.Warn("failed to parse URL, using raw value", "url", rawURL, "error", err)
		return rawURL
	}

	parsedURL.Fragment = ""
	parsedURL.RawFragment = ""
	parsedURL.RawQuery = ""
	parsedURL.ForceQuery = false

	parsedURL.Path = strings.TrimSuffix(parsedURL.Path, "/")

	return parsedURL.String()
}

var scriptExtension = regexp.MustCompile(`\.[mc]?js$`)

func HasScriptExtension(rawURL string) bool {
	parsedURL, err := url.Parse(rawURL)
	return err == nil && scriptExtension.MatchString(parsedURL.Path)
}

// ScriptURL is the key a script is saved under. After a script's extension a
// query is a cache buster and is dropped, so a new build replaces the old
// file. Anywhere else it chooses the content, as in load-scripts.php?load=a,
// and is kept.
func ScriptURL(rawURL string) string {
	parsedURL, err := url.Parse(rawURL)
	if err != nil || parsedURL.RawQuery == "" || scriptExtension.MatchString(parsedURL.Path) {
		return NormalizeURL(rawURL)
	}

	parsedURL.Fragment = ""
	parsedURL.RawFragment = ""

	return parsedURL.String()
}

func NormalizeHTMLURL(rawURL string) (string, error) {
	if strings.TrimSpace(rawURL) == "" {
		return "", nil
	}

	htmlPath, err := url.JoinPath(NormalizeURL(rawURL), "(index).html")
	if err != nil {
		return "", errutil.Wrap(err, "failed to join html path with (index).html")
	}

	return htmlPath, nil
}

// jsPatterns are compiled once: isLikelyJavaScript runs on every ingested
// response, and matching recompiled regexes dominated its cost.
var jsPatterns = []*regexp.Regexp{
	regexp.MustCompile(`\bfunction\s+[\w$]+\s*\(`),                 // function declarations
	regexp.MustCompile(`\b(const|let|var)\s+[$A-Za-z_]\w*\s*[=;]`), // variable declarations
	regexp.MustCompile(`\bif\s*\(.*\)\s*\{`),                       // if statements
	regexp.MustCompile(`\bfor\s*\(.*\)\s*\{`),                      // for loops
	regexp.MustCompile(`\bwhile\s*\(.*\)\s*\{`),                    // while loops
	regexp.MustCompile(`=>`),                                       // arrow functions
	regexp.MustCompile(`\$\{[^}]*\}`),                              // template literals
}

// isLikelyJavaScript reports whether a decoded body looks like JS source.
// The variable-declaration pattern requires an assignment or terminator so
// prose such as "Please let us know" does not match.
func isLikelyJavaScript(str string) bool {
	for _, pattern := range jsPatterns {
		if pattern.MatchString(str) {
			return true
		}
	}
	return false
}

type ContentType = string

const (
	ContentTypeHTML = "HTML"
	ContentTypeJS   = "JS"
)

func DetectContentType(content *string) ContentType {
	mimeType := http.DetectContentType([]byte(*content))

	if strings.Contains(mimeType, "html") {
		return ContentTypeHTML
	}

	if strings.Contains(mimeType, "text/plain") && isLikelyJavaScript(*content) {
		return ContentTypeJS
	}

	return ""
}

func Hash(content string) string {
	hasher := sha256.New()
	hasher.Write([]byte(content))
	return fmt.Sprintf("%x", hasher.Sum(nil))
}

func GetHome() string {
	home, err := os.UserHomeDir()
	if err != nil {
		home = os.Getenv("HOME")
	}

	return home
}

func GetWorkingDirectory(projectName string) string {
	return filepath.Join(GetHome(), "jxscout", projectName)
}

func GetPrivateDirectoryRoot() string {
	return filepath.Join(GetHome(), ".jxscout")
}

func GetPrivateDirectory(projectName string) string {
	return filepath.Join(GetHome(), ".jxscout", projectName)
}

func ExponentialBackoff(retry int) time.Duration {
	// Base delay of 1 second
	baseDelay := time.Second

	// Calculate exponential delay: base * 2^retry
	// Cap at 1 hour to prevent excessive delays
	maxDelay := time.Hour

	delay := baseDelay * time.Duration(1<<uint(retry))
	if delay > maxDelay {
		return maxDelay
	}

	return delay
}

// stolen from https://github.com/BishopFox/jsluice/blob/main/analyzer.go#L70
func IsProbablyHTML(source []byte) bool {
	for _, b := range source {
		if unicode.IsSpace(rune(b)) {
			continue
		}

		if b == '<' {
			return true
		}
		break
	}

	return false
}

// SplitFile names a saved file as the agents see it: its path under the
// project's working directory, with forward slashes, and the host it belongs
// to. The layout is original/<host>/... and sourcemaps/reversed/<host>/<bundle>/...
func SplitFile(workingDirectory, path string) (file, host string) {
	rel, err := filepath.Rel(workingDirectory, path)
	if err != nil {
		return filepath.ToSlash(path), ""
	}
	file = filepath.ToSlash(rel)

	parts := strings.Split(strings.TrimPrefix(file, "sourcemaps/reversed/"), "/")
	if strings.HasPrefix(file, "original/") && len(parts) > 1 {
		return file, parts[1]
	}
	return file, parts[0]
}

func ToPtr[T any](v T) *T {
	return &v
}

var largeFile sync.Mutex

// OneLargeFile waits for its turn when the file is a megabyte or more, and
// returns what gives the turn back. A bundle costs a formatter or a parser
// some 250 times its size in memory, and the pipeline runs several files at
// once in each of its steps: one large file at a time, across the steps,
// bounds the whole at one of them beside the small ones.
func OneLargeFile(path string) (release func()) {
	if info, err := os.Stat(path); err != nil || info.Size() < 1<<20 {
		return func() {}
	}
	largeFile.Lock()
	return largeFile.Unlock
}

// ExecError adds what the command wrote on stderr, which exec.ExitError holds apart.
func ExecError(err error) error {
	var exit *exec.ExitError
	if errors.As(err, &exit) && len(exit.Stderr) > 0 {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(exit.Stderr)))
	}
	return err
}

// Within reports whether path is inside dir. File names here come from a
// target's URLs and source maps, so every write and read is checked with it.
func Within(dir, path string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && filepath.IsLocal(rel)
}

// SameHostHeaders gives the headers only for a URL on the host they were
// recorded on: a session cookie never follows a script or a map to another host.
func SameHostHeaders(from, to string, headers map[string]string) map[string]string {
	a, errA := url.Parse(from)
	b, errB := url.Parse(to)
	if errA != nil || errB != nil || a.Host != b.Host {
		return nil
	}
	return headers
}
