// Package ingestion is the way in. Every request jxscout sends for a script
// passes here: the URL is recorded once in the fetches table with what became
// of it, so that what was found and never saved can be listed and tried again.
package ingestion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	assetfetcher "github.com/herraristotle/jxscout/internal/core/asset-fetcher"
	assetservice "github.com/herraristotle/jxscout/internal/core/asset-service"
	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/dbeventbus"
	"github.com/herraristotle/jxscout/internal/core/errutil"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
)

// TopicFetch carries one Candidate. A page is answered at once and what it
// names is fetched behind it, at the rate limit, by the bus: counted as
// pending work, and tried again after a network error.
const TopicFetch = "ingestion.fetch"

// Where a URL was named.
const (
	SourceIngest    = "ingest"    // given to the ingest tool
	SourceScript    = "script"    // a page's <script src>
	SourceChunk     = "chunk"     // built from a bundler's chunk table
	SourceReference = "reference" // a script URL written in a script or a manifest
	SourceManifest  = "manifest"  // a build manifest, tried at its usual place
	SourceMap       = "sourcemap" // a script's source map
	SourceOriginal  = "source"    // an original file a source map names without its content
)

// What became of a URL. A status other than 200 is "http_<status>".
const (
	OutcomeQueued     = "queued"
	OutcomeSaved      = "saved"
	OutcomeParsed     = "parsed" // a manifest: read, never saved
	OutcomeNotScript  = "not_javascript"
	OutcomeOutOfScope = "out_of_scope"
	OutcomeError      = "error"
)

// Candidate is a URL something named, to be fetched once.
type Candidate struct {
	URL     string `json:"url"`
	Source  string `json:"source"`
	FoundIn string `json:"found_in"`
	// Headers are sent only when URL is on the host of FoundIn.
	Headers map[string]string `json:"headers"`
	// ChunkFromAssetID is the script whose code named this one.
	ChunkFromAssetID *int64 `json:"chunk_from_asset_id,omitempty"`
}

// Result is what one ingested URL became.
type Result struct {
	URL  string `json:"url"`
	Kind string `json:"kind"` // html or js
	// Scripts are the in-scope script URLs an HTML page loads.
	Scripts []string `json:"scripts,omitempty"`
	// Status is the answer's status when it is not 200: the page was saved all the same.
	Status int `json:"status,omitempty"`
	// OutOfScope are the script URLs left alone, for the caller to widen the scope knowingly.
	OutOfScope []string `json:"out_of_scope,omitempty"`
	Inline     int      `json:"inline_scripts,omitempty"`
}

type module struct {
	concurrency int
}

func NewModule(concurrency int) jxscouttypes.Module {
	return &module{concurrency: concurrency}
}

func (m *module) Initialize(sdk *jxscouttypes.ModuleSDK) error {
	// url is the key: a URL named by a hundred bundles is requested once.
	_, err := sdk.Database.Exec(`
		CREATE TABLE IF NOT EXISTS fetches (
			url TEXT PRIMARY KEY,
			source TEXT NOT NULL,
			found_in TEXT NOT NULL,
			outcome TEXT NOT NULL,
			detail TEXT NOT NULL DEFAULT '',
			updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		);
		CREATE INDEX IF NOT EXISTS idx_fetches_outcome ON fetches(outcome, source);
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to create the fetches table")
	}

	return sdk.DBEventBus.Subscribe(sdk.Ctx, TopicFetch, "fetch", func(ctx context.Context, payload []byte) error {
		var c Candidate
		if err := json.Unmarshal(payload, &c); err != nil {
			return errutil.Wrap(err, "failed to unmarshal payload")
		}

		if _, err := FetchNow(ctx, sdk, c); err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrapf(err, "failed to fetch %s", c.URL))
		}
		return nil
	}, dbeventbus.Options{
		Concurrency:       m.concurrency,
		MaxRetries:        3,
		Backoff:           common.ExponentialBackoff,
		PollInterval:      1 * time.Second,
		HeartbeatInterval: 10 * time.Second,
	})
}

// ErrNotScript is an answer that is neither a page nor JavaScript.
var ErrNotScript = errors.New("the answer is not JavaScript")

// Queue records a candidate and has it fetched in the background. A URL
// already in the table is left as it is, whatever became of it: ingest is
// the way to try one again.
func Queue(ctx context.Context, sdk *jxscouttypes.ModuleSDK, c Candidate) error {
	const insert = `INSERT OR IGNORE INTO fetches (url, source, found_in, outcome) VALUES (?, ?, ?, ?)`

	if !sdk.Scope.IsInScope(c.URL) {
		_, err := sdk.Database.ExecContext(ctx, insert, c.URL, c.Source, c.FoundIn, OutcomeOutOfScope)
		return err
	}
	c.Headers = common.SameHostHeaders(c.FoundIn, c.URL, c.Headers)

	// One transaction: a row left as queued with no event behind it would never be fetched.
	tx, err := sdk.Database.BeginTxx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	res, err := tx.ExecContext(ctx, insert, c.URL, c.Source, c.FoundIn, OutcomeQueued)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil
	}
	if err := sdk.DBEventBus.Publish(ctx, tx, TopicFetch, c); err != nil {
		return err
	}
	return tx.Commit()
}

// Record writes what became of a URL, over what the table said before.
func Record(ctx context.Context, sdk *jxscouttypes.ModuleSDK, c Candidate, outcome, detail string) {
	_, err := sdk.Database.ExecContext(ctx, `
		INSERT INTO fetches (url, source, found_in, outcome, detail) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(url) DO UPDATE SET outcome = excluded.outcome, detail = excluded.detail, updated_at = CURRENT_TIMESTAMP`,
		c.URL, c.Source, c.FoundIn, outcome, detail)
	if err != nil {
		sdk.Logger.Error("failed to record a fetch", "url", c.URL, "err", err)
	}
}

// FetchNow fetches a candidate, saves what it is and records the outcome.
// The error is one worth another try: the network's or the database's.
func FetchNow(ctx context.Context, sdk *jxscouttypes.ModuleSDK, c Candidate) (outcome string, err error) {
	outcome, detail, err := fetch(ctx, sdk, c)
	Record(ctx, sdk, c, outcome, detail)
	return outcome, err
}

func fetch(ctx context.Context, sdk *jxscouttypes.ModuleSDK, c Candidate) (outcome, detail string, err error) {
	resp, err := sdk.AssetFetcher.Get(ctx, c.URL, c.Headers)
	switch {
	case errors.Is(err, assetfetcher.ErrOutOfScope):
		return OutcomeOutOfScope, "a redirect leaves the scope", nil
	case err != nil:
		return OutcomeError, err.Error(), err
	case resp.Status != 200:
		return fmt.Sprintf("http_%d", resp.Status), "", nil
	case c.Source == SourceManifest:
		return readManifest(ctx, sdk, c, resp.Body)
	}
	return saveScript(ctx, sdk, c, resp)
}

func saveScript(ctx context.Context, sdk *jxscouttypes.ModuleSDK, c Candidate, resp assetfetcher.Response) (outcome, detail string, err error) {
	body := resp.Body

	// Something that loads the URL as a script, or its extension, says more than a guess from the text:
	// the guess refuses short real scripts, as Next's _buildManifest.js. It is kept for a URL that says nothing.
	named := c.Source != SourceIngest || common.HasScriptExtension(c.URL)

	switch {
	case common.IsProbablyHTML([]byte(body)):
		// A single-page app answers 200 with its index page for any path, so a guessed URL is not a script.
		return OutcomeNotScript, "the answer is an HTML page", nil
	case strings.TrimSpace(body) == "":
		return OutcomeNotScript, "the answer is empty", nil
	case strings.HasSuffix(common.NormalizeURL(c.URL), ".map"):
		// A source map is fetched by the sourcemaps module, from the script that names it.
		return OutcomeNotScript, "a source map: it is fetched from the script that names it", nil
	case json.Valid([]byte(body)):
		return OutcomeNotScript, "the answer is JSON", nil
	case !named && common.DetectContentType(&body) != common.ContentTypeJS:
		return OutcomeNotScript, "", nil
	}

	// Kept in the file, where the sourcemaps module looks: the header is not stored anywhere else.
	if resp.SourceMap != "" && !strings.Contains(body, "sourceMappingURL=") {
		body += "\n//# sourceMappingURL=" + resp.SourceMap + "\n"
	}

	asset := &assetservice.Asset{
		URL:              common.ScriptURL(c.URL),
		Content:          &body,
		ContentType:      common.ContentTypeJS,
		Project:          sdk.Options.ProjectName,
		RequestHeaders:   c.Headers,
		ChunkFromAssetID: c.ChunkFromAssetID,
	}
	if c.ChunkFromAssetID != nil {
		asset.IsChunkDiscovered = common.ToPtr(true)
	}
	if c.Source == SourceScript {
		asset.Parent = &assetservice.Asset{URL: c.FoundIn}
	}

	if err := sdk.AssetService.SaveAsset(ctx, asset); err != nil {
		return OutcomeError, err.Error(), err
	}
	return OutcomeSaved, "", nil
}

// manifests are the build manifests that list every script of an
// application, at the places their tools write them: Create React App,
// Angular's service worker, Vite.
var manifests = []string{"asset-manifest.json", "ngsw.json", ".vite/manifest.json"}

var scriptPath = regexp.MustCompile(`\.m?js$`)

// readManifest queues every script a manifest lists. Only values are read:
// its keys are logical names, and so are Vite's imports.
func readManifest(ctx context.Context, sdk *jxscouttypes.ModuleSDK, c Candidate, body string) (outcome, detail string, err error) {
	var manifest any
	if json.Unmarshal([]byte(body), &manifest) != nil {
		return OutcomeNotScript, "not a manifest", nil
	}

	// Vite writes file names relative to the directory that holds .vite/.
	base, err := url.Parse(strings.Replace(c.URL, "/.vite/", "/", 1))
	if err != nil {
		return OutcomeError, err.Error(), nil
	}

	found := 0
	var walk func(v any) error
	walk = func(v any) error {
		switch v := v.(type) {
		case map[string]any:
			for key, value := range v {
				if key == "imports" || key == "dynamicImports" || key == "src" {
					continue
				}
				if err := walk(value); err != nil {
					return err
				}
			}
		case []any:
			for _, value := range v {
				if err := walk(value); err != nil {
					return err
				}
			}
		case string:
			ref, err := base.Parse(v)
			if err != nil || !scriptPath.MatchString(ref.Path) {
				return nil
			}
			found++
			return Queue(ctx, sdk, Candidate{URL: ref.String(), Source: SourceReference, FoundIn: c.URL, Headers: c.Headers})
		}
		return nil
	}
	if err := walk(manifest); err != nil {
		return OutcomeError, err.Error(), err
	}

	return OutcomeParsed, fmt.Sprintf("%d scripts listed", found), nil
}

// Ingest fetches one URL and saves it as a page or a script. A page's inline
// scripts are saved with it; the scripts it loads and the build manifests
// beside it are queued. The headers are sent with the request and kept with
// the asset, so that its chunks and source maps are asked for with the same
// session. A body the caller already holds, as a proxy recorded it, is taken
// as the answer: nothing is requested for that URL, only for what it loads.
func Ingest(ctx context.Context, sdk *jxscouttypes.ModuleSDK, rawURL string, headers map[string]string, body *string) (Result, error) {
	c := Candidate{URL: rawURL, Source: SourceIngest, Headers: headers}

	resp := assetfetcher.Response{Status: 200}
	if body != nil {
		resp.Body = *body
	} else {
		var err error
		resp, err = sdk.AssetFetcher.Get(ctx, rawURL, headers)
		switch {
		case errors.Is(err, assetfetcher.ErrOutOfScope):
			return Result{}, err // nothing was sent, or a redirect was refused: the scope is not a fetch to record
		case err != nil:
			Record(ctx, sdk, c, OutcomeError, err.Error())
			return Result{}, err
		}
	}

	// An error page is kept: it often loads the whole application, sign-in wall or not.
	isPage := common.DetectContentType(&resp.Body) == common.ContentTypeHTML
	if resp.Status != 200 && !isPage {
		Record(ctx, sdk, c, fmt.Sprintf("http_%d", resp.Status), "")
		return Result{}, fmt.Errorf("the answer is HTTP %d", resp.Status)
	}

	if !isPage {
		outcome, detail, err := saveScript(ctx, sdk, c, resp)
		Record(ctx, sdk, c, outcome, detail)
		if err != nil {
			return Result{}, err
		}
		if outcome != OutcomeSaved {
			return Result{}, ErrNotScript
		}
		return Result{URL: common.ScriptURL(rawURL), Kind: "js"}, nil
	}

	result, err := savePage(ctx, sdk, rawURL, headers, resp)
	if err != nil {
		Record(ctx, sdk, c, OutcomeError, err.Error())
		return Result{}, err
	}
	if resp.Status != 200 {
		result.Status = resp.Status
		Record(ctx, sdk, c, OutcomeSaved, fmt.Sprintf("the answer was HTTP %d", resp.Status))
		return result, nil
	}
	Record(ctx, sdk, c, OutcomeSaved, "")
	return result, nil
}

func savePage(ctx context.Context, sdk *jxscouttypes.ModuleSDK, rawURL string, headers map[string]string, resp assetfetcher.Response) (Result, error) {
	body := resp.Body
	htmlURL, err := common.NormalizeHTMLURL(rawURL)
	if err != nil {
		return Result{}, err
	}

	err = sdk.AssetService.SaveAsset(ctx, &assetservice.Asset{
		URL:            htmlURL,
		Content:        &body,
		ContentType:    common.ContentTypeHTML,
		Project:        sdk.Options.ProjectName,
		RequestHeaders: headers,
	})
	if err != nil {
		return Result{}, errutil.Wrap(err, "failed to save the page")
	}

	extracted, err := extractJS(body, rawURL)
	if err != nil {
		return Result{}, errutil.Wrap(err, "failed to extract JS")
	}

	result := Result{URL: htmlURL, Kind: "html", Inline: len(extracted.inlineScripts)}

	if policy := policyScript(resp.Policy, resp.ReportOnly, resp.Fetched, extracted.metaPolicy); policy != "" {
		extracted.inlineScripts = append(extracted.inlineScripts, policy)
	}

	for i, content := range extracted.inlineScripts {
		inlineURL, err := url.JoinPath(common.NormalizeURL(rawURL), fmt.Sprintf("(index).%d.inline.js", i))
		if err != nil {
			return Result{}, errutil.Wrap(err, "failed to join inline js path")
		}

		err = sdk.AssetService.SaveAsset(ctx, &assetservice.Asset{
			URL:            inlineURL,
			Content:        &content,
			ContentType:    common.ContentTypeJS,
			Project:        sdk.Options.ProjectName,
			RequestHeaders: headers,
			IsInlineJS:     true,
			Parent:         &assetservice.Asset{URL: htmlURL},
		})
		if err != nil {
			return Result{}, errutil.Wrap(err, "failed to save an inline script")
		}
	}

	for _, script := range extracted.scriptURLs {
		if sdk.Scope.IsInScope(script) {
			result.Scripts = append(result.Scripts, script)
		} else {
			result.OutOfScope = append(result.OutOfScope, script)
		}
		if err := Queue(ctx, sdk, Candidate{URL: script, Source: SourceScript, FoundIn: htmlURL, Headers: headers}); err != nil {
			return Result{}, errutil.Wrap(err, "failed to queue a script")
		}
	}

	// Beside the page and at the root: an application is served from either.
	page, err := url.Parse(rawURL)
	if err != nil {
		return Result{}, err
	}
	for _, dir := range []string{"./", "/"} {
		for _, name := range manifests {
			manifest, err := page.Parse(dir + name)
			if err != nil {
				continue
			}
			if err := Queue(ctx, sdk, Candidate{URL: manifest.String(), Source: SourceManifest, FoundIn: htmlURL, Headers: headers}); err != nil {
				return Result{}, errutil.Wrap(err, "failed to queue a manifest")
			}
		}
	}

	return result, nil
}
