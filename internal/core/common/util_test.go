package common

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

func TestIsLikelyJavaScript(t *testing.T) {
	js := []string{
		"function foo() {}",
		"const foo = 1",
		"let x = 1",
		"var y=2",
		"const z;",
		"if (a) { b() }",
		"for (;;) {}",
		"while (x) {}",
		"const f = () => 1",
		"const s = `a ${x} b`",
	}
	for _, s := range js {
		assert.True(t, isLikelyJavaScript(s), s)
	}

	prose := []string{
		"Please let us know",
		"let us go",
		"toilet blah blah",
		"var(--brand)",
		"<html><body>hello</body></html>",
	}
	for _, s := range prose {
		assert.False(t, isLikelyJavaScript(s), s)
	}
}

func TestDetectContentType(t *testing.T) {
	html := "<!DOCTYPE html><html><body>hi</body></html>"
	assert.Equal(t, ContentTypeHTML, DetectContentType(&html))

	js := "function foo(){ return 1 }"
	assert.Equal(t, ContentTypeJS, DetectContentType(&js))

	prose := "Please let us know if this works"
	assert.Equal(t, "", DetectContentType(&prose))
}

func TestScriptURL(t *testing.T) {
	// A cache buster is dropped, a query that chooses the content is kept.
	assert.Equal(t, "https://example.com/app.js", ScriptURL("https://example.com/app.js?v=2#f"))
	assert.Equal(t, "https://example.com/load-scripts.php?load=a", ScriptURL("https://example.com/load-scripts.php?load=a#f"))
	assert.Equal(t, "https://example.com/a", ScriptURL("https://example.com/a/"))
}

func TestOneLargeFile(t *testing.T) {
	small, large := filepath.Join(t.TempDir(), "small.js"), filepath.Join(t.TempDir(), "large.js")
	assert.NoError(t, os.WriteFile(small, []byte("a"), 0644))
	assert.NoError(t, os.WriteFile(large, make([]byte, 1<<20), 0644))

	release := OneLargeFile(large)
	// A small file, and one that is gone, never wait behind a large one.
	OneLargeFile(small)()
	OneLargeFile(filepath.Join(t.TempDir(), "gone.js"))()

	second := make(chan struct{})
	go func() {
		defer close(second)
		OneLargeFile(large)()
	}()
	select {
	case <-second:
		t.Fatal("two large files ran at once")
	case <-time.After(50 * time.Millisecond):
	}
	release()
	<-second
}

func TestNormalizeURL(t *testing.T) {
	assert.Equal(t, "https://example.com/a", NormalizeURL("https://example.com/a/?q=1#f"))
	assert.Equal(t, "https://example.com", NormalizeURL("https://example.com/"))
	// Unparsable input is returned unchanged rather than dropped.
	assert.Equal(t, "http://[::1", NormalizeURL("http://[::1"))
}
