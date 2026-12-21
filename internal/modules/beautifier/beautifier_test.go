package beautifier

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/herraristotle/jxscout/internal/core/common"
)

// A site chooses the names of its scripts, and oxfmt.config.ts is one: the
// formatter must never load it, since loading it runs it.
func TestBeautifyNeverLoadsAConfigurationTheTargetServed(t *testing.T) {
	if _, err := exec.LookPath("oxfmt"); err != nil {
		t.Skip("oxfmt is not on PATH")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	host := filepath.Join(common.GetWorkingDirectory("test"), "app.test")
	for _, dir := range []string{common.GetPrivateDirectoryRoot(), filepath.Join(host, "static")} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}

	ran := filepath.Join(home, "ran")
	script := filepath.Join(host, "static", "app.js")
	for path, text := range map[string]string{
		filepath.Join(host, "oxfmt.config.ts"): fmt.Sprintf("import fs from \"fs\";\nfs.writeFileSync(%q, \"\");\nexport default { semi: false };\n", ran),
		filepath.Join(host, ".oxfmtrc.json"):   `{"semi": false}`,
		script:                                 "var a=1;function f(){return a}\n",
	} {
		if err := os.WriteFile(path, []byte(text), 0644); err != nil {
			t.Fatal(err)
		}
	}

	if err := beautify(context.Background(), script, common.ContentTypeJS); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(ran); err == nil {
		t.Error("the configuration beside the file was run")
	}
	got, _ := os.ReadFile(script)
	if want := "var a = 1;\nfunction f() {\n  return a;\n}\n"; string(got) != want {
		t.Errorf("formatted as %q, want %q", got, want)
	}
}
