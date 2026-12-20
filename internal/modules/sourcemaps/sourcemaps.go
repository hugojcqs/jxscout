package sourcemaps

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	assetservice "github.com/herraristotle/jxscout/internal/core/asset-service"
	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/dbeventbus"
	"github.com/herraristotle/jxscout/internal/core/errutil"
	"github.com/herraristotle/jxscout/internal/modules/ingestion"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
	"github.com/pkg/errors"
)

//go:embed sourcemaps.js
var sourcemapsBinary []byte

//go:embed mappings.wasm
var mappingsWasm []byte

const (
	SourceMapsFolder   = "sourcemaps"
	SourceMapsReversed = "reversed"
)

type sourceMapsModule struct {
	sdk                  *jxscouttypes.ModuleSDK
	concurrency          int
	sourcemapsBinaryPath string
}

func NewSourceMaps(concurrency int) *sourceMapsModule {
	return &sourceMapsModule{
		concurrency: concurrency,
	}
}

func (m *sourceMapsModule) Initialize(sdk *jxscouttypes.ModuleSDK) error {
	m.sdk = sdk

	err := initializeDatabase(m.sdk.Database)
	if err != nil {
		return errutil.Wrap(err, "failed to initialize database")
	}

	saveDir := filepath.Join(common.GetPrivateDirectoryRoot(), "extracted")

	// Create the directory if it doesn't exist
	if err := os.MkdirAll(saveDir, 0755); err != nil {
		return errutil.Wrap(err, "failed to create binaries directory")
	}

	mappingsWasmPath := filepath.Join(saveDir, "mappings.wasm")
	if err := os.WriteFile(mappingsWasmPath, mappingsWasm, 0755); err != nil {
		return errutil.Wrap(err, "failed to write mappings wasm file")
	}

	// Define the path for the extracted binary
	binaryPath := filepath.Join(saveDir, "sourcemaps.js")
	if err := os.WriteFile(binaryPath, sourcemapsBinary, 0755); err != nil {
		return errutil.Wrap(err, "failed to write sourcemaps file")
	}

	m.sourcemapsBinaryPath = binaryPath

	return m.subscribeAssetSavedEvent()
}

var validsourceMapsContentTypes = map[common.ContentType]bool{
	common.ContentTypeHTML: false,
	common.ContentTypeJS:   true,
}

func (m *sourceMapsModule) subscribeAssetSavedEvent() error {
	err := m.sdk.DBEventBus.Subscribe(m.sdk.Ctx, assetservice.TopicAssetSaved, "sourcemaps", func(ctx context.Context, payload []byte) error {
		// unmarshal payload
		var event assetservice.EventAssetSaved
		err := json.Unmarshal(payload, &event)
		if err != nil {
			return errutil.Wrap(err, "failed to unmarshal payload")
		}

		asset, err := m.sdk.AssetService.GetAssetByID(ctx, event.AssetID)
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to get asset"))
		}

		err = m.handleAssetSavedEvent(ctx, asset)
		if err != nil {
			return errutil.Wrapf(err, "failed to handle asset saved event for asset (%s)", asset.URL)
		}

		return nil
	}, dbeventbus.Options{
		Concurrency:       m.concurrency,
		MaxRetries:        3,
		Backoff:           common.ExponentialBackoff,
		PollInterval:      1 * time.Second,
		HeartbeatInterval: 10 * time.Second,
	})
	if err != nil {
		return errutil.Wrap(err, "failed to subscribe to ingestion request topic")
	}

	return nil
}

func (m *sourceMapsModule) handleAssetSavedEvent(ctx context.Context, asset assetservice.Asset) error {
	if isValid, ok := validsourceMapsContentTypes[asset.ContentType]; !ok || !isValid {
		return nil
	}

	return m.sourceMapDiscover(ctx, asset)
}

func (s *sourceMapsModule) sourceMapDiscover(ctx context.Context, asset assetservice.Asset) error {
	sourceMap, found, err := getSourceMapForAsset(ctx, asset, s.sdk)
	if err != nil {
		return errutil.Wrap(err, "failed to get source map for asset")
	}
	if !found {
		return nil
	}

	urlToSave := common.NormalizeURL(sourceMap.URL.String())
	if sourceMap.URL.Scheme == "data" {
		urlToSave = fmt.Sprintf("%s.map", asset.URL)
	}

	filePath, err := s.sdk.FileService.SaveInSubfolder(ctx, SourceMapsFolder, assetservice.SaveFileRequest{
		PathURL: urlToSave,
		Content: &sourceMap.OriginalContent,
	})
	if err != nil {
		return dbeventbus.NewRetriableError(errors.Wrapf(err, "failed to save source map for asset %s", asset.URL))
	}

	s.sdk.Logger.Info("discovered source map 💼", "path", filePath, "asset_url", asset.URL, "sourcemap_url", urlToSave)

	dbSourceMap := &Sourcemap{
		AssetID: asset.ID,
		URL:     common.NormalizeURL(sourceMap.URL.String()),
		Getter:  sourceMap.GetterName,
		Path:    filePath,
		Hash:    common.Hash(sourceMap.OriginalContent),
	}

	sourceMapID, err := SaveSourcemap(ctx, s.sdk.Database, dbSourceMap)
	if err != nil {
		return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to save source map"))
	}

	reverseSourceMapsDir := []string{
		common.GetWorkingDirectory(s.sdk.Options.ProjectName),
		SourceMapsFolder,
		SourceMapsReversed,
		sourceMap.URL.Host,
		dbSourceMap.Hash[:8], // Use first 8 chars of bundle hash for isolation
	}

	reversedSourceMapsDir := filepath.Join(reverseSourceMapsDir...)

	sourcemaps, missing, err := s.execSourcemapsReverse(filePath, reversedSourceMapsDir)
	if err != nil {
		return errutil.Wrap(err, "failed to execute sourcemaps reverse")
	}

	// A map without sourcesContent only names its sources; a server that left the map up often serves them too.
	if len(missing) > maxMissingSources {
		s.sdk.Logger.Warn("source map names more sources without content than are tried", "map", sourceMap.URL.String(), "sources", len(missing), "tried", maxMissingSources)
		missing = missing[:maxMissingSources]
	}
	headers := common.SameHostHeaders(asset.URL, sourceMap.URL.String(), asset.RequestHeaders)
	for _, source := range missing {
		// webpack:// and its like name no place to ask.
		u, err := sourceMap.URL.Parse(source)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
			continue
		}
		err = ingestion.Queue(ctx, s.sdk, ingestion.Candidate{URL: u.String(), Source: ingestion.SourceOriginal, FoundIn: sourceMap.URL.String(), Headers: headers})
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to queue a source"))
		}
	}

	for _, sourcemap := range sourcemaps {
		reversedSourceMap := &ReversedSourcemap{
			SourcemapID: sourceMapID,
			Path:        sourcemap,
		}

		reversedSourceMapID, err := SaveReversedSourcemap(ctx, s.sdk.Database, reversedSourceMap)
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to save reversed source map"))
		}

		err = s.sdk.DBEventBus.Publish(ctx, s.sdk.Database, TopicSourcemapsReversedSourcemapSaved, EventSourcemapsReversedSourcemapSaved{
			ReversedSourcemapID: reversedSourceMapID,
		})
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to publish reversed source map"))
		}
	}

	return nil
}

// shortcut: at most 200 sources without content are asked for per map, raise it when a target is seen to serve more.
const maxMissingSources = 200

// execSourcemapsReverse writes the sources a map holds and gives their
// paths, then the names of the sources it holds no content for.
func (s *sourceMapsModule) execSourcemapsReverse(sourcemapPath string, sourcemapOutputDir string) (written, missing []string, err error) {
	// Prepare the command to run the JavaScript script with Bun
	cmd := exec.CommandContext(s.sdk.Ctx, "bun", "run", s.sourcemapsBinaryPath, sourcemapPath, sourcemapOutputDir)

	s.sdk.Logger.Debug("executing sourcemaps reverse", "command", cmd.String())

	out, err := cmd.Output()
	if err != nil {
		return nil, nil, errutil.Wrap(common.ExecError(err), "error running sourcemaps reverse")
	}

	// The script names what it wrote; a name outside the directory it was given is never recorded.
	for _, p := range strings.FieldsFunc(string(out), func(r rune) bool { return r == '\n' || r == '\r' }) {
		if source, ok := strings.CutPrefix(p, "fetch:"); ok {
			missing = append(missing, source)
		} else if common.Within(sourcemapOutputDir, p) {
			written = append(written, p)
		}
	}

	return written, missing, nil
}
