package sourcemaps

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"

	assetfetcher "github.com/herraristotle/jxscout/internal/core/asset-fetcher"
	assetservice "github.com/herraristotle/jxscout/internal/core/asset-service"
	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/dbeventbus"
	"github.com/herraristotle/jxscout/internal/core/errutil"
	"github.com/herraristotle/jxscout/internal/modules/ingestion"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
)

// mostly based on https://github.com/denandz/sourcemapper/blob/master/main.go

type sourceMap struct {
	URL             *url.URL // parsed URL for the sourcemap
	GetterName      string
	OriginalContent string

	Version        int      `json:"version"`
	Sources        []string `json:"sources"`
	SourcesContent []string `json:"sourcesContent"`
}

func parseSourceMap(sourceMapContent []byte) (sourceMap, error) {
	var sm sourceMap

	err := json.Unmarshal(sourceMapContent, &sm)
	if err != nil {
		return sm, errutil.Wrap(err, "failed to unmarshal source map")
	}

	return sm, nil
}

// The line form and the block form: /*# sourceMappingURL=x */ is valid, and some bundlers write it.
var sourceMappingURL = regexp.MustCompile(`(?://|/\*)[@#] sourceMappingURL=([^\s*]+)`)

type sourceMapURLGetter func(ctx context.Context, asset assetservice.Asset, sdk *jxscouttypes.ModuleSDK) (string, error)

type namedSourceMapURLGetter struct {
	name   string
	getter sourceMapURLGetter
}

func getSourceMapForAsset(ctx context.Context, asset assetservice.Asset, sdk *jxscouttypes.ModuleSDK) (sourceMap, bool, error) {
	// Define the priority queue of sourcemap URL getters
	getters := []namedSourceMapURLGetter{
		{
			name: "sourceMappingURL_comment",
			getter: func(ctx context.Context, asset assetservice.Asset, sdk *jxscouttypes.ModuleSDK) (string, error) {
				asset, err := sdk.AssetService.GetAssetByID(ctx, asset.ID)
				if err != nil {
					return "", errutil.Wrap(err, "failed to get asset")
				}

				body, err := os.ReadFile(asset.Path)
				if err != nil {
					return "", errutil.Wrap(err, "failed to read asset")
				}

				match := sourceMappingURL.FindAllSubmatch(body, -1)

				if len(match) == 0 {
					return "", errors.New("no sourceMappingURL comment found")
				}

				// only the sourcemap at the end of the file should be valid
				return string(match[len(match)-1][1]), nil
			},
		},
		{
			name: "url_dot_map",
			getter: func(ctx context.Context, asset assetservice.Asset, sdk *jxscouttypes.ModuleSDK) (string, error) {
				if !worthGuessing(ctx, sdk, asset.URL) {
					return "", errors.New("no script of this directory has a map")
				}
				return fmt.Sprintf("%s.map", asset.URL), nil
			},
		},
	}

	jsURL, err := url.Parse(asset.URL)
	if err != nil {
		return sourceMap{}, false, errutil.Wrap(err, "failed to parse asset URL")
	}

	// Try each getter in sequence
	for _, namedGetter := range getters {
		sourceMapURL, err := namedGetter.getter(ctx, asset, sdk)
		if err != nil {
			sdk.Logger.DebugContext(ctx, "failed to get source map URL", "error", err, "getter_name", namedGetter.name)
			continue // Try next getter
		}

		var sourceMapParsedURL *url.URL
		// handle absolute/relative rules
		sourceMapParsedURL, err = url.ParseRequestURI(sourceMapURL)
		if err != nil {
			sdk.Logger.DebugContext(ctx, "failed to parse source map URL", "error", err, "sourceMapURL", sourceMapURL, "jsURL", jsURL)
			sourceMapParsedURL, err = jsURL.Parse(sourceMapURL)
			if err != nil {
				sdk.Logger.DebugContext(ctx, "failed to parse relative source map URL", "error", err, "sourceMapURL", sourceMapURL, "jsURL", jsURL)
				continue
			}
		}

		if sourceMapParsedURL.Scheme == "data" {
			sourceMapContent, err := getSourceMapContentFromDataURI(sourceMapParsedURL)
			if err != nil {
				sdk.Logger.DebugContext(ctx, "failed to get source map content from data URI", "error", err, "sourceMapURL", sourceMapURL, "jsURL", jsURL)
				continue
			}

			sm, err := parseSourceMap([]byte(sourceMapContent))
			if err != nil {
				sdk.Logger.DebugContext(ctx, "failed to parse source map content from data URI", "error", err, "sourceMapURL", sourceMapURL, "jsURL", jsURL)
				continue
			}

			sm.URL = sourceMapParsedURL
			sm.GetterName = namedGetter.name
			sm.OriginalContent = sourceMapContent

			return sm, true, nil
		}

		candidate := ingestion.Candidate{URL: sourceMapParsedURL.String(), Source: ingestion.SourceMap, FoundIn: asset.URL}
		resp, err := sdk.AssetFetcher.Get(ctx, candidate.URL, common.SameHostHeaders(asset.URL, candidate.URL, asset.RequestHeaders))
		if errors.Is(err, assetfetcher.ErrOutOfScope) {
			ingestion.Record(ctx, sdk, candidate, ingestion.OutcomeOutOfScope, "")
			continue // a map on another host is not ours to fetch; the next getter may stay on this one
		}
		if err != nil {
			ingestion.Record(ctx, sdk, candidate, ingestion.OutcomeError, err.Error())
			return sourceMap{}, false, dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to fetch source map"))
		}
		if resp.Status != 200 {
			ingestion.Record(ctx, sdk, candidate, fmt.Sprintf("http_%d", resp.Status), "")
			continue // Try next getter
		}

		sm, err := parseSourceMap([]byte(resp.Body))
		if err != nil {
			ingestion.Record(ctx, sdk, candidate, ingestion.OutcomeNotScript, "not a source map")
			continue // Try next getter
		}
		ingestion.Record(ctx, sdk, candidate, ingestion.OutcomeSaved, "")

		sm.URL = sourceMapParsedURL
		sm.GetterName = namedGetter.name
		sm.OriginalContent = resp.Body

		sdk.Logger.DebugContext(ctx, "found source map", "sourceMapURL", sourceMapURL, "jsURL", jsURL, "getter", namedGetter.name)

		return sm, true, nil
	}

	return sourceMap{}, false, nil // All methods failed
}

// mapGuessMisses is how many scripts of one directory may have no map before the rest are not asked.
const mapGuessMisses = 3

// worthGuessing says whether a script's map is still worth a request: a build
// publishes its maps for a whole directory or for none of it.
func worthGuessing(ctx context.Context, sdk *jxscouttypes.ModuleSDK, scriptURL string) bool {
	directory := scriptURL[:strings.LastIndex(scriptURL, "/")+1]
	var saved, missed int
	err := sdk.Database.QueryRowContext(ctx, `
		SELECT COALESCE(SUM(outcome = ?), 0), COALESCE(SUM(outcome LIKE 'http_4%'), 0)
		FROM fetches
		WHERE source = ? AND substr(url, 1, ?) = ? AND instr(substr(url, ?), '/') = 0`,
		ingestion.OutcomeSaved, ingestion.SourceMap, len(directory), directory, len(directory)+1,
	).Scan(&saved, &missed)
	if err != nil {
		sdk.Logger.ErrorContext(ctx, "failed to count the source maps of a directory", "err", err)
		return true
	}
	return saved > 0 || missed < mapGuessMisses
}

func getSourceMapContentFromDataURI(sourceMapParsedURL *url.URL) (string, error) {
	urlchunks := strings.Split(sourceMapParsedURL.Opaque, ",")
	if len(urlchunks) < 2 {
		return "", errors.New("failed to parse data URI, expected atleast 2 chunks but got " + strconv.Itoa(len(urlchunks)))
	}

	data, err := base64.StdEncoding.DecodeString(urlchunks[1])
	if err != nil {
		return "", errutil.Wrap(err, "failed to base64 decode data URI")
	}

	body := []byte(data)

	return string(body), nil
}
