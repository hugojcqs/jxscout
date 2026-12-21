package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	assetfetcher "github.com/hugojcqs/jxscout/internal/core/asset-fetcher"
	"github.com/hugojcqs/jxscout/internal/core/common"
	"github.com/hugojcqs/jxscout/internal/core/dbeventbus"
	"github.com/hugojcqs/jxscout/internal/modules/ingestion"
)

// -- the envelope --------------------------------------------------------------
// ok, count and the cut first, the items last: a client that keeps only the
// head of a long answer still sees whether it was cut.

type cut struct {
	Shown      int  `json:"shown"`
	Total      int  `json:"total"`
	NextOffset *int `json:"next_offset"`
}

type listing struct {
	OK        bool    `json:"ok"`
	Count     int     `json:"count"`
	Truncated *cut    `json:"truncated"`
	Note      *string `json:"note"`
	Items     any     `json:"items"`
}

type single struct {
	OK        bool    `json:"ok"`
	Count     int     `json:"count"`
	Truncated *cut    `json:"truncated"`
	Note      *string `json:"note"`
	Item      any     `json:"item"`
}

type failure struct {
	OK    bool   `json:"ok"`
	Error string `json:"error"`
	Note  string `json:"note"`
}

func fail(code, note string) failure { return failure{Error: code, Note: note} }

// cutOf is null when everything was shown.
func cutOf(shown, total, offset int, note string) (*cut, *string) {
	var c *cut
	if shown < total {
		c = &cut{Shown: shown, Total: total}
		if next := offset + shown; next < total {
			c.NextOffset = &next
		}
		if shown == 0 {
			note = strings.TrimSpace(note + fmt.Sprintf(" offset %d is past the end (%d in all).", offset, total))
		}
	}
	if note == "" {
		return c, nil
	}
	return c, &note
}

func list[T any](items []T, total, offset int, note string) listing {
	if items == nil {
		items = []T{}
	}
	c, n := cutOf(len(items), total, offset, note)
	return listing{OK: true, Count: len(items), Truncated: c, Note: n, Items: items}
}

func one(item any, note string) single {
	_, n := cutOf(1, 1, 0, note)
	return single{OK: true, Count: 1, Note: n, Item: item}
}

// -- arguments and schemas -----------------------------------------------------

type page struct {
	Offset int `json:"offset"`
	Limit  int `json:"limit"`
}

// decode refuses a name the tool does not have: a misspelt filter that is
// dropped in silence answers a wider question than the one asked.
func decode(raw json.RawMessage, into any) error {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	return d.Decode(into)
}

func (p page) check(max int) error {
	if p.Offset < 0 || p.Limit < 1 || p.Limit > max {
		return fmt.Errorf("offset must be 0 or more and limit between 1 and %d", max)
	}
	return nil
}

type props = map[string]any

func schema(required []string, properties props) map[string]any {
	return map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
}

func text(description string) props { return props{"type": "string", "description": description} }

func texts(description string, enum ...string) props {
	items := props{"type": "string"}
	if len(enum) > 0 {
		items["enum"] = enum
	}
	return props{"type": "array", "items": items, "description": description}
}

func paged(max, def int, properties props) props {
	properties["offset"] = props{"type": "integer", "minimum": 0, "default": 0}
	properties["limit"] = props{"type": "integer", "minimum": 1, "maximum": max, "default": def}
	return properties
}

const (
	hostsHelp = `Hosts, exact or with *: ["app.example.com", "*.example.com"].`
	kindsHelp = "html a page, js a script, inline a script inside a page, chunk a script found by chunk discovery, source an original file reversed from a source map."
	fileHelp  = `A file as files lists it, exact or with *: "original/app.example.com/static/*".`
)

var kinds = []string{"html", "js", "inline", "chunk", "source"}

// wild compiles a pattern where * is any text, the case ignored.
func wild(pattern string) *regexp.Regexp {
	return regexp.MustCompile("(?is)^" + strings.ReplaceAll(regexp.QuoteMeta(pattern), `\*`, ".*") + "$")
}

func anyWild(patterns []string, s string) bool {
	return len(patterns) == 0 || slices.ContainsFunc(patterns, func(p string) bool { return wild(p).MatchString(s) })
}

// where builds the filters of a query with the same pattern, as LIKE.
type where struct {
	sql  []string
	args []any
}

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`, `*`, `%`)

func (w *where) any(column string, patterns ...string) {
	var or []string
	for _, p := range patterns {
		if p != "" {
			or = append(or, column+` LIKE ? ESCAPE '\'`)
			w.args = append(w.args, likeEscaper.Replace(p))
		}
	}
	if len(or) > 0 {
		w.sql = append(w.sql, "("+strings.Join(or, " OR ")+")")
	}
}

func (w *where) String() string {
	if len(w.sql) == 0 {
		return ""
	}
	return " WHERE " + strings.Join(w.sql, " AND ")
}

// clip cuts at a character boundary and says how much it left out.
func clip(s string, max int) string {
	if len(s) <= max {
		return s
	}
	for max > 0 && !utf8.RuneStart(s[max]) {
		max--
	}
	return fmt.Sprintf("%s… (+%d bytes)", s[:max], len(s)-max)
}

// -- the tools -----------------------------------------------------------------

type tool struct {
	name        string
	description string
	schema      map[string]any
	readOnly    bool
	run         func(ctx context.Context, arguments json.RawMessage) any
}

func (s *Server) registry() []tool {
	return []tool{
		{
			name: "overview",
			description: "Overview of the project: the scope, the saved files by kind and by host, the matches by analyzer, and what the pipeline still has to do.\n\n" +
				"Start here, and come back after ingest: while a step has events waiting, the counts still grow.",
			schema:   schema(nil, props{}),
			readOnly: true,
			run:      s.overview,
		},
		{
			name: "ingest",
			description: "Fetch a page or a script in scope and everything it loads: its scripts, their chunks and their source maps.\n\n" +
				"The page is answered at once; its scripts are fetched behind it at the rate limit, then beautified and analysed. " +
				"A page answered with an error status is saved all the same. " +
				"A URL outside the scope is refused and nothing is sent: the scope is set when jxscout starts, not here.",
			schema: schema([]string{"url"}, props{
				"url": text("An http or https URL on a host in scope."),
				"body": text("The answer's body, when it is already held, as a proxy recorded it, as text: decoded first when it was recorded compressed. " +
					"Nothing is requested for url then, only for what the body loads."),
				"headers": props{"type": "object", "additionalProperties": props{"type": "string"}, "description": "Request headers, as a session's Cookie or Authorization. " +
					"They are sent with this URL and with what it loads from the same host, never to another host."},
			}),
			run: s.ingest,
		},
		{
			name: "fetches",
			description: "Every URL jxscout was led to and what became of it: where the coverage stops.\n\n" +
				"outcome is saved, queued, not_javascript, out_of_scope, error, parsed (a build manifest) or http_<status>. " +
				"A chunk answered http_401 or http_403 needs a session: call ingest on it with headers. " +
				"A chunk answered http_404 was a guess from a bundler's table, or the application is served from another path.",
			schema: schema(nil, paged(500, 100, props{
				"outcome": texts(`Outcomes, exact or with *: ["http_4*", "error"].`),
				"source": texts("Where the URL was named.", ingestion.SourceIngest, ingestion.SourceScript, ingestion.SourceChunk,
					ingestion.SourceReference, ingestion.SourceManifest, ingestion.SourceMap, ingestion.SourceOriginal),
				"url": text(`The URL, exact or with *: "https://app.example.com/static/*".`),
			})),
			readOnly: true,
			run:      s.fetches,
		},
		{
			name:        "files",
			description: "The saved files, with their kind, the URL they came from and their number of matches.\n\nfile is the name read, search and matches take.",
			schema: schema(nil, paged(200, 50, props{
				"host": texts(hostsHelp),
				"kind": texts(kindsHelp, kinds...),
				"file": text(fileHelp),
			})),
			readOnly: true,
			run:      s.listFiles,
		},
		{
			name: "matches",
			description: "What the analyzers found in the saved files, each with its file and line.\n\n" +
				"overview names the analyzers that matched. With unique, one item per distinct value with the number of places it " +
				"appears and the first of them: the way to list every path or host once.",
			schema: schema(nil, paged(200, 50, props{
				"analyzer": texts(`Analyzer names, exact or with *: ["paths", "secrets", "*message*"].`),
				"host":     texts(hostsHelp),
				"file":     text(fileHelp),
				"value":    text(`The matched text as the source has it, quotes included, so start and end with *, any case: "*/api/*".`),
				"tag":      text(`A tag an analyzer set on the match, as "tainted", "origin-none", "sink-html" or "method-post".`),
				"new_since": text(`A UTC date or time, "2026-12-20" or "2026-12-20 14:00:00": only what its host first showed from then on. ` +
					"A build renames its files, so a value counts as new by its host, not by its file: this is what a deploy added."),
				"unique": props{"type": "boolean", "default": false, "description": "One item per distinct analyzer and value."},
			})),
			readOnly: true,
			run:      s.matches,
		},
		{
			name: "read",
			description: "Lines of a saved file, each with its number.\n\n" +
				"offset is the number of lines to skip: to see line 120 of a match with what surrounds it, offset 100 and limit 50.",
			schema:   schema([]string{"file"}, paged(1000, 200, props{"file": text("A file as files, matches and search name it.")})),
			readOnly: true,
			run:      s.read,
		},
		{
			name:        "search",
			description: "Search the saved files with a regular expression, line by line. Each hit has its file, line and the text around it.",
			schema: schema([]string{"pattern"}, paged(200, 50, props{
				"pattern": text(`A regular expression in RE2 syntax, case-sensitive: start it with (?i) to ignore case. "(?i)authorization|x-api-key".`),
				"host":    texts(hostsHelp),
				"kind":    texts(kindsHelp, kinds...),
				"file":    text(fileHelp),
			})),
			readOnly: true,
			run:      s.search,
		},
	}
}

func (s *Server) workingDirectory() string {
	return common.GetWorkingDirectory(s.sdk.Options.ProjectName)
}

type savedFile struct {
	File    string `json:"file"`
	Kind    string `json:"kind"`
	Host    string `json:"host"`
	URL     string `json:"url"`
	Matches int    `json:"matches"`

	path string
}

// files lists every saved file, sorted by name, less those the filters leave out.
// shortcut: reads and filters the whole list in memory on each call, move the filters into SQL when a project passes 100,000 files.
func (s *Server) files(ctx context.Context, hosts, kinds []string, file string) ([]savedFile, error) {
	var rows []struct {
		Kind string `db:"kind"`
		URL  string `db:"url"`
		Path string `db:"path"`
	}
	err := s.sdk.Database.SelectContext(ctx, &rows, `
		SELECT CASE WHEN content_type = 'HTML' THEN 'html' WHEN is_inline_js THEN 'inline'
		            WHEN is_chunk_discovered THEN 'chunk' ELSE 'js' END AS kind, url, fs_path AS path
		FROM assets
		UNION ALL
		SELECT 'source', m.url, r.path FROM reversed_sourcemaps r JOIN sourcemaps m ON m.id = r.sourcemap_id`)
	if err != nil {
		return nil, err
	}

	var counts []struct {
		File string `db:"file"`
		N    int    `db:"n"`
	}
	if err := s.sdk.Database.SelectContext(ctx, &counts, `SELECT file, COUNT(*) AS n FROM matches GROUP BY file`); err != nil {
		return nil, err
	}
	matches := make(map[string]int, len(counts))
	for _, c := range counts {
		matches[c.File] = c.N
	}

	files := []savedFile{}
	for _, row := range rows {
		name, host := common.SplitFile(s.workingDirectory(), row.Path)
		if !anyWild(hosts, host) || (len(kinds) > 0 && !slices.Contains(kinds, row.Kind)) || (file != "" && !wild(file).MatchString(name)) {
			continue
		}
		files = append(files, savedFile{File: name, Kind: row.Kind, Host: host, URL: row.URL, Matches: matches[name], path: row.Path})
	}
	slices.SortFunc(files, func(a, b savedFile) int { return strings.Compare(a.File, b.File) })
	return files, nil
}

type count struct {
	Name  string `json:"name" db:"name"`
	Count int    `json:"count" db:"count"`
}

func (s *Server) overview(ctx context.Context, arguments json.RawMessage) any {
	if err := decode(arguments, &struct{}{}); err != nil {
		return fail("bad_arguments", err.Error())
	}

	files, err := s.files(ctx, nil, nil, "")
	if err != nil {
		return fail("database", err.Error())
	}
	byKind, byHost := map[string]int{}, map[string]int{}
	for _, f := range files {
		byKind[f.Kind]++
		byHost[f.Host]++
	}

	analyzers := []count{}
	err = s.sdk.Database.SelectContext(ctx, &analyzers,
		`SELECT analyzer AS name, COUNT(*) AS count FROM matches GROUP BY analyzer ORDER BY count DESC, analyzer`)
	if err != nil {
		return fail("database", err.Error())
	}

	fetches := []count{}
	err = s.sdk.Database.SelectContext(ctx, &fetches,
		`SELECT outcome AS name, COUNT(*) AS count FROM fetches GROUP BY outcome ORDER BY count DESC, outcome`)
	if err != nil {
		return fail("database", err.Error())
	}

	work, err := s.sdk.DBEventBus.Stats(ctx)
	if err != nil {
		return fail("database", err.Error())
	}
	failures, err := s.sdk.DBEventBus.Failures(ctx, 5)
	if err != nil {
		return fail("database", err.Error())
	}
	waiting, failed := 0, 0
	for _, w := range work {
		waiting += w.Waiting
		failed += w.Failed
	}
	for i := range failures {
		failures[i].Error = clip(failures[i].Error, 300)
		failures[i].Payload = clip(failures[i].Payload, 300)
	}

	var notes []string
	switch {
	case waiting > 0:
		notes = append(notes, fmt.Sprintf("The pipeline is still working, %d events waiting: the counts will grow. Call overview again before you conclude.", waiting))
	case len(files) == 0:
		notes = append(notes, "Nothing is saved yet: call ingest with a page of a host in scope.")
	}
	if failed > 0 {
		notes = append(notes, fmt.Sprintf("%d events failed for good; last_failures shows the latest.", failed))
	}

	return one(struct {
		Project      string                 `json:"project"`
		Scope        []string               `json:"scope"`
		Directory    string                 `json:"directory"`
		Files        map[string]int         `json:"files"`
		Hosts        map[string]int         `json:"hosts"`
		Matches      []count                `json:"matches"`
		Fetches      []count                `json:"fetches"`
		Work         []dbeventbus.QueueStat `json:"work"`
		LastFailures []dbeventbus.Failure   `json:"last_failures"`
	}{s.sdk.Options.ProjectName, s.sdk.Options.ScopePatterns, s.workingDirectory(), byKind, byHost, analyzers, fetches, work, failures},
		strings.Join(notes, " "))
}

func (s *Server) fetches(ctx context.Context, arguments json.RawMessage) any {
	args := struct {
		Outcome []string `json:"outcome"`
		Source  []string `json:"source"`
		URL     string   `json:"url"`
		page
	}{page: page{Limit: 100}}
	if err := decode(arguments, &args); err != nil {
		return fail("bad_arguments", err.Error())
	}
	if err := args.check(500); err != nil {
		return fail("bad_arguments", err.Error())
	}

	var w where
	w.any("outcome", args.Outcome...)
	w.any("source", args.Source...)
	w.any("url", args.URL)

	var total int
	if err := s.sdk.Database.GetContext(ctx, &total, `SELECT COUNT(*) FROM fetches`+w.String(), w.args...); err != nil {
		return fail("database", err.Error())
	}

	items := []struct {
		URL     string `db:"url" json:"url"`
		Source  string `db:"source" json:"source"`
		FoundIn string `db:"found_in" json:"found_in"`
		Outcome string `db:"outcome" json:"outcome"`
		Detail  string `db:"detail" json:"detail,omitempty"`
	}{}
	err := s.sdk.Database.SelectContext(ctx, &items,
		`SELECT url, source, found_in, outcome, detail FROM fetches`+w.String()+` ORDER BY outcome, url LIMIT ? OFFSET ?`,
		append(w.args, args.Limit, args.Offset)...)
	if err != nil {
		return fail("database", err.Error())
	}
	return list(items, total, args.Offset, "")
}

// Control bytes, or the mark a JSON encoder leaves for bytes that were no UTF-8.
var notText = regexp.MustCompile("[\x00-\x08\x0e-\x1f\uFFFD]")

// isText reads a body's first kilobyte. ToValidUTF8 drops the half of a
// character the cut may leave, which would read as that mark.
func isText(body string) bool {
	return !notText.MatchString(strings.ToValidUTF8(body[:min(len(body), 1024)], ""))
}

func (s *Server) ingest(ctx context.Context, arguments json.RawMessage) any {
	var args struct {
		URL     string            `json:"url"`
		Headers map[string]string `json:"headers"`
		Body    *string           `json:"body"`
	}
	if err := decode(arguments, &args); err != nil {
		return fail("bad_arguments", err.Error())
	}

	outOfScope := fmt.Sprintf("jxscout fetches from %s alone. The scope is set when it starts, with --scope.", strings.Join(s.sdk.Options.ScopePatterns, ", "))
	if !s.sdk.Scope.IsInScope(args.URL) {
		return fail("out_of_scope", outOfScope)
	}

	// A compressed body cannot be decoded here: the JSON that carried it has already replaced its bytes.
	if args.Body != nil && !isText(*args.Body) {
		return fail("bad_arguments", "body is not text. A body recorded with a Content-Encoding (br, gzip, zstd) "+
			"is still compressed, and cut short when its download was: decode it and hand in the text.")
	}

	result, err := ingestion.Ingest(ctx, s.sdk, args.URL, args.Headers, args.Body)
	switch {
	case errors.Is(err, assetfetcher.ErrOutOfScope):
		return fail("out_of_scope", "The URL redirects out of the scope. "+outOfScope)
	case errors.Is(err, ingestion.ErrNotScript):
		return fail("not_html_or_js", "The answer is neither an HTML page nor JavaScript: nothing was saved.")
	case err != nil:
		return fail("fetch_failed", err.Error())
	}

	note := "Saved. Its chunks, source maps and analysis follow in the background: overview shows the progress."
	if result.Status != 0 {
		note = fmt.Sprintf("The answer was HTTP %d and its page was saved all the same. ", result.Status) + note
	}
	if len(result.OutOfScope) > 0 {
		note += fmt.Sprintf(" %d scripts are on hosts out of scope and were left alone.", len(result.OutOfScope))
	}
	return one(result, note)
}

func (s *Server) listFiles(ctx context.Context, arguments json.RawMessage) any {
	args := struct {
		Host []string `json:"host"`
		Kind []string `json:"kind"`
		File string   `json:"file"`
		page
	}{page: page{Limit: 50}}
	if err := decode(arguments, &args); err != nil {
		return fail("bad_arguments", err.Error())
	}
	if err := args.check(200); err != nil {
		return fail("bad_arguments", err.Error())
	}

	files, err := s.files(ctx, args.Host, args.Kind, args.File)
	if err != nil {
		return fail("database", err.Error())
	}
	total := len(files)
	files = files[min(args.Offset, total):min(args.Offset+args.Limit, total)]
	return list(files, total, args.Offset, "")
}

// jsonText is JSON kept as the text the database holds.
type jsonText string

func (j jsonText) MarshalJSON() ([]byte, error) { return []byte(j), nil }

func (s *Server) matches(ctx context.Context, arguments json.RawMessage) any {
	args := struct {
		Analyzer []string `json:"analyzer"`
		Host     []string `json:"host"`
		File     string   `json:"file"`
		Value    string   `json:"value"`
		Tag      string   `json:"tag"`
		NewSince string   `json:"new_since"`
		Unique   bool     `json:"unique"`
		page
	}{page: page{Limit: 50}}
	if err := decode(arguments, &args); err != nil {
		return fail("bad_arguments", err.Error())
	}
	if err := args.check(200); err != nil {
		return fail("bad_arguments", err.Error())
	}

	w := &where{}
	w.any("analyzer", args.Analyzer...)
	w.any("host", args.Host...)
	w.any("file", args.File)
	w.any("value", args.Value)
	if args.Tag != "" {
		w.any("tags", `*"`+args.Tag+`"*`)
	}
	if args.NewSince != "" {
		var valid bool
		if err := s.sdk.Database.GetContext(ctx, &valid, `SELECT datetime(?) IS NOT NULL`, args.NewSince); err != nil || !valid {
			return fail("bad_arguments", `new_since is a UTC date or time: "2026-12-20" or "2026-12-20 14:00:00".`)
		}
		w.sql = append(w.sql, `EXISTS (SELECT 1 FROM seen WHERE seen.host = matches.host AND seen.analyzer = matches.analyzer
			AND seen.value = matches.value AND datetime(seen.first_seen) >= datetime(?))`)
		w.args = append(w.args, args.NewSince)
	}

	// With MIN(file), SQLite takes line, tags and extra from that same row.
	selected := `SELECT analyzer, value, 0 AS count, file, line, NULLIF(tags, '[]') AS tags, extra FROM matches` + w.String() + ` ORDER BY analyzer, file, line`
	counted := `SELECT COUNT(*) FROM matches` + w.String()
	if args.Unique {
		selected = `SELECT analyzer, value, COUNT(*) AS count, MIN(file) AS file, line, NULLIF(tags, '[]') AS tags, extra FROM matches` + w.String() +
			` GROUP BY analyzer, value ORDER BY analyzer, count DESC, value`
		counted = `SELECT COUNT(*) FROM (SELECT 1 FROM matches` + w.String() + ` GROUP BY analyzer, value)`
	}

	var total int
	if err := s.sdk.Database.GetContext(ctx, &total, counted, w.args...); err != nil {
		return fail("database", err.Error())
	}

	var items []struct {
		Analyzer string    `json:"analyzer" db:"analyzer"`
		Value    string    `json:"value" db:"value"`
		Count    int       `json:"count,omitempty" db:"count"`
		File     string    `json:"file" db:"file"`
		Line     int       `json:"line" db:"line"`
		Tags     *jsonText `json:"tags,omitempty" db:"tags"`
		Extra    *jsonText `json:"extra,omitempty" db:"extra"`
	}
	err := s.sdk.Database.SelectContext(ctx, &items, selected+` LIMIT ? OFFSET ?`, append(w.args, args.Limit, args.Offset)...)
	if err != nil {
		return fail("database", err.Error())
	}
	for i := range items {
		items[i].Value = clip(items[i].Value, 500)
	}

	note := ""
	if total == 0 {
		note = "No match. overview names the analyzers that matched, and says whether the pipeline is still working."
	}
	return list(items, total, args.Offset, note)
}

// open resolves a file name an agent gave to a path under the working directory.
func (s *Server) open(file string) ([][]byte, error) {
	path := filepath.Join(s.workingDirectory(), filepath.FromSlash(file))
	if !common.Within(s.workingDirectory(), path) {
		return nil, errors.New("the file is outside the project")
	}
	return lines(path)
}

func lines(path string) ([][]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return bytes.Split(bytes.TrimSuffix(data, []byte("\n")), []byte("\n")), nil
}

func (s *Server) read(ctx context.Context, arguments json.RawMessage) any {
	args := struct {
		File string `json:"file"`
		page
	}{page: page{Limit: 200}}
	if err := decode(arguments, &args); err != nil {
		return fail("bad_arguments", err.Error())
	}
	if err := args.check(1000); err != nil {
		return fail("bad_arguments", err.Error())
	}

	all, err := s.open(args.File)
	if err != nil {
		return fail("no_such_file", "files lists the names read takes. "+err.Error())
	}

	total := len(all)
	shown := all[min(args.Offset, total):min(args.Offset+args.Limit, total)]
	var text strings.Builder
	for i, line := range shown {
		// A file oxfmt could not format may be one line of megabytes.
		text.WriteString(strconv.Itoa(args.Offset+i+1) + ": " + clip(string(line), 2000) + "\n")
	}

	c, note := cutOf(len(shown), total, args.Offset, "")
	return single{OK: true, Count: len(shown), Truncated: c, Note: note, Item: struct {
		File string `json:"file"`
		Text string `json:"text"`
	}{args.File, text.String()}}
}

// searchCap bounds one search: past it the pattern is too wide to page through.
const searchCap = 5000

func (s *Server) search(ctx context.Context, arguments json.RawMessage) any {
	args := struct {
		Pattern string   `json:"pattern"`
		Host    []string `json:"host"`
		Kind    []string `json:"kind"`
		File    string   `json:"file"`
		page
	}{page: page{Limit: 50}}
	if err := decode(arguments, &args); err != nil {
		return fail("bad_arguments", err.Error())
	}
	if err := args.check(200); err != nil {
		return fail("bad_arguments", err.Error())
	}
	pattern, err := regexp.Compile(args.Pattern)
	if err != nil || args.Pattern == "" {
		return fail("bad_arguments", fmt.Sprintf("pattern is not a regular expression in RE2 syntax: %v", err))
	}

	files, err := s.files(ctx, args.Host, args.Kind, args.File)
	if err != nil {
		return fail("database", err.Error())
	}

	type hit struct {
		File string `json:"file"`
		Line int    `json:"line"`
		Text string `json:"text"`
	}
	hits, total := []hit{}, 0
scan:
	for _, f := range files {
		if ctx.Err() != nil {
			return fail("cancelled", ctx.Err().Error())
		}
		all, err := lines(f.path)
		if err != nil {
			continue // deleted since it was listed
		}
		for n, line := range all {
			at := pattern.FindIndex(line)
			if at == nil {
				continue
			}
			if total >= args.Offset && len(hits) < args.Limit {
				// Around the match: a minified line may be megabytes.
				from := max(at[0]-100, 0)
				hits = append(hits, hit{f.File, n + 1, strings.ToValidUTF8(string(line[from:min(at[1]+200, len(line))]), "")})
			}
			if total++; total == searchCap {
				break scan
			}
		}
	}

	note := ""
	if total == searchCap {
		note = fmt.Sprintf("The search stopped at %d hits: narrow the pattern, or filter by host, kind or file.", searchCap)
	}
	return list(hits, total, args.Offset, note)
}
