// Package ingestion is the way in: it fetches a URL and hands what it finds
// to the asset service, whose saved assets the rest of the pipeline follows.
package ingestion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	assetfetcher "github.com/herraristotle/jxscout/internal/core/asset-fetcher"
	assetservice "github.com/herraristotle/jxscout/internal/core/asset-service"
	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/dbeventbus"
	"github.com/herraristotle/jxscout/internal/core/errutil"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
)

// TopicScriptFound carries one script a page loads. The page is answered at
// once and its scripts are fetched behind it, at the rate limit, by the bus:
// counted as pending work, and tried again after a network error.
const TopicScriptFound = "ingestion.script_found"

type EventScriptFound struct {
	URL     string            `json:"url"`
	Parent  string            `json:"parent"`
	Headers map[string]string `json:"headers"`
}

// Result is what one URL became.
type Result struct {
	URL  string `json:"url"`
	Kind string `json:"kind"` // html or js
	// Scripts are the in-scope script URLs an HTML page loads, queued for fetching.
	Scripts []string `json:"scripts,omitempty"`
	// OutOfScope are the script URLs left alone, for the caller to widen the scope knowingly.
	OutOfScope []string `json:"out_of_scope,omitempty"`
	Inline     int      `json:"inline_scripts,omitempty"`
}

type module struct {
	sdk         *jxscouttypes.ModuleSDK
	concurrency int
}

func NewModule(concurrency int) jxscouttypes.Module {
	return &module{concurrency: concurrency}
}

func (m *module) Initialize(sdk *jxscouttypes.ModuleSDK) error {
	m.sdk = sdk

	return sdk.DBEventBus.Subscribe(sdk.Ctx, TopicScriptFound, "ingestion", func(ctx context.Context, payload []byte) error {
		var event EventScriptFound
		if err := json.Unmarshal(payload, &event); err != nil {
			return errutil.Wrap(err, "failed to unmarshal payload")
		}

		_, err := fetchScript(ctx, sdk, event.URL, event.Parent, event.Headers)
		if errors.Is(err, ErrNotScript) || errors.Is(err, assetfetcher.ErrOutOfScope) {
			sdk.Logger.Debug("script not saved", "url", event.URL, "err", err)
			return nil
		}
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrapf(err, "failed to fetch script %s", event.URL))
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

var ErrNotScript = errors.New("the answer is not 200 with JavaScript")

// Ingest fetches one URL and saves it as a page or a script. A page's inline
// scripts are saved with it and the scripts it loads are queued. The headers
// are sent with the request and kept with the asset, so that its chunks and
// source maps are asked for with the same session.
func Ingest(ctx context.Context, sdk *jxscouttypes.ModuleSDK, rawURL string, headers map[string]string) (Result, error) {
	body, ok, err := sdk.AssetFetcher.RateLimitedGet(ctx, rawURL, headers)
	if err != nil {
		return Result{}, err
	}
	if !ok {
		return Result{}, errors.New("the answer is not 200")
	}

	if common.DetectContentType(&body) != common.ContentTypeHTML {
		return saveScript(ctx, sdk, rawURL, "", headers, body)
	}

	htmlURL, err := common.NormalizeHTMLURL(rawURL)
	if err != nil {
		return Result{}, err
	}

	sdk.AssetService.SaveAsset(ctx, &assetservice.Asset{
		URL:            htmlURL,
		Content:        &body,
		ContentType:    common.ContentTypeHTML,
		Project:        sdk.Options.ProjectName,
		RequestHeaders: headers,
	})

	extracted, err := extractJS(body, rawURL)
	if err != nil {
		return Result{}, errutil.Wrap(err, "failed to extract JS")
	}

	result := Result{URL: htmlURL, Kind: "html", Inline: len(extracted.inlineScripts)}

	for i, content := range extracted.inlineScripts {
		inlineURL, err := url.JoinPath(common.NormalizeURL(rawURL), fmt.Sprintf("(index).%d.inline.js", i))
		if err != nil {
			return Result{}, errutil.Wrap(err, "failed to join inline js path")
		}

		sdk.AssetService.SaveAsset(ctx, &assetservice.Asset{
			URL:            inlineURL,
			Content:        &content,
			ContentType:    common.ContentTypeJS,
			Project:        sdk.Options.ProjectName,
			RequestHeaders: headers,
			IsInlineJS:     true,
			Parent:         &assetservice.Asset{URL: htmlURL},
		})
	}

	for _, script := range extracted.scriptURLs {
		if !sdk.Scope.IsInScope(script) {
			result.OutOfScope = append(result.OutOfScope, script)
			continue
		}
		err := sdk.DBEventBus.Publish(ctx, sdk.Database, TopicScriptFound, EventScriptFound{
			URL:     script,
			Parent:  htmlURL,
			Headers: common.SameHostHeaders(rawURL, script, headers),
		})
		if err != nil {
			return Result{}, errutil.Wrap(err, "failed to queue script")
		}
		result.Scripts = append(result.Scripts, script)
	}

	return result, nil
}

func fetchScript(ctx context.Context, sdk *jxscouttypes.ModuleSDK, rawURL, parent string, headers map[string]string) (Result, error) {
	body, ok, err := sdk.AssetFetcher.RateLimitedGet(ctx, rawURL, headers)
	if err != nil {
		return Result{}, err
	}
	if !ok {
		return Result{}, ErrNotScript
	}
	return saveScript(ctx, sdk, rawURL, parent, headers, body)
}

func saveScript(ctx context.Context, sdk *jxscouttypes.ModuleSDK, rawURL, parent string, headers map[string]string, body string) (Result, error) {
	// A source map is fetched by the sourcemaps module, from the script that names it.
	if strings.HasSuffix(common.NormalizeURL(rawURL), ".map") || common.DetectContentType(&body) != common.ContentTypeJS {
		return Result{}, ErrNotScript
	}

	asset := &assetservice.Asset{
		URL:            common.NormalizeURL(rawURL),
		Content:        &body,
		ContentType:    common.ContentTypeJS,
		Project:        sdk.Options.ProjectName,
		RequestHeaders: headers,
	}
	if parent != "" {
		asset.Parent = &assetservice.Asset{URL: parent}
	}
	sdk.AssetService.SaveAsset(ctx, asset)

	return Result{URL: asset.URL, Kind: "js"}, nil
}
