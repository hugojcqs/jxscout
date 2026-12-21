package chunkdiscoverer

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	assetservice "github.com/herraristotle/jxscout/internal/core/asset-service"
	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/dbeventbus"
	"github.com/herraristotle/jxscout/internal/core/errutil"
	"github.com/herraristotle/jxscout/internal/modules/ingestion"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
)

//go:embed chunk-discoverer.js
var chunkDiscovererBinary []byte

type chunkDiscovererModule struct {
	sdk                       *jxscouttypes.ModuleSDK
	concurrency               int
	chunkDiscovererBinaryPath string
}

func NewChunkDiscovererModule(concurrency int, chunkBruteForceLimit int) *chunkDiscovererModule {
	return &chunkDiscovererModule{
		concurrency: concurrency,
	}
}

func (m *chunkDiscovererModule) Initialize(sdk *jxscouttypes.ModuleSDK) error {
	m.sdk = sdk

	saveDir := filepath.Join(common.GetPrivateDirectoryRoot(), "extracted")

	// Create the directory if it doesn't exist
	if err := os.MkdirAll(saveDir, 0755); err != nil {
		return errutil.Wrap(err, "failed to create binaries directory")
	}

	// Define the path for the extracted binary
	binaryPath := filepath.Join(saveDir, "chunk-discoverer.js")
	if err := os.WriteFile(binaryPath, chunkDiscovererBinary, 0755); err != nil {
		return errutil.Wrap(err, "failed to write chunk discoverer file")
	}

	m.chunkDiscovererBinaryPath = binaryPath

	return m.subscribeAssetSavedEvent()
}

var validChunkDiscovererContentTypes = map[common.ContentType]bool{
	common.ContentTypeJS: true,
}

func (m *chunkDiscovererModule) subscribeAssetSavedEvent() error {
	err := m.sdk.DBEventBus.Subscribe(m.sdk.Ctx, assetservice.TopicAssetSaved, "chunkdiscoverer", func(ctx context.Context, payload []byte) error {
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

func (m *chunkDiscovererModule) handleAssetSavedEvent(ctx context.Context, asset assetservice.Asset) error {
	// Inline scripts are searched too: a page often inlines the webpack runtime, which holds the chunk map.
	if isValid, ok := validChunkDiscovererContentTypes[asset.ContentType]; !ok || !isValid {
		return nil
	}

	return m.discoverPossibleChunks(ctx, asset)
}

// inlineName is what ingestion adds to a page's URL to name its inline scripts.
var inlineName = regexp.MustCompile(`/\(index\)\.\d+\.inline\.js$`)

func (s *chunkDiscovererModule) discoverPossibleChunks(ctx context.Context, asset assetservice.Asset) error {
	chunksRaw, err := s.execChunkDiscoverer(ctx, asset)
	if err != nil {
		return errutil.Wrap(err, "failed to exec chunk discoverer")
	}

	chunks := []string{}

	// An inline script's references are relative to its page.
	parsedURL, err := url.Parse(inlineName.ReplaceAllString(asset.URL, ""))
	if err != nil {
		return errutil.Wrap(err, "failed to parse original url")
	}

	for _, chunk := range chunksRaw {
		// A reference is a URL as the script wrote it, resolved as a browser does.
		// A chunk is a file name from the bundler's table, placed by the guess below.
		if ref, ok := strings.CutPrefix(chunk, "ref:"); ok {
			if u, err := parsedURL.Parse(ref); err == nil {
				u.Fragment = ""
				err := ingestion.Queue(ctx, s.sdk, ingestion.Candidate{
					URL: u.String(), Source: ingestion.SourceReference, FoundIn: asset.URL,
					Headers: asset.RequestHeaders, ChunkFromAssetID: &asset.ID,
				})
				if err != nil {
					return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to queue a reference"))
				}
			}
			continue
		}
		originalPathParts := strings.Split(parsedURL.Path, "/")
		chunkParts := strings.Split(chunk, "/")

		// Find the common part between the original path and the chunk
		commonIndex := -1
		for i := len(originalPathParts) - 1; i >= 0; i-- {
			firstPart := ""

			for _, part := range chunkParts {
				if strings.TrimSpace(part) != "" {
					firstPart = part
					break
				}
			}

			if len(chunkParts) > 0 && originalPathParts[i] == firstPart && strings.TrimSpace(originalPathParts[i]) != "" && strings.TrimSpace(firstPart) != "" {
				commonIndex = i
				break
			}
		}

		var newPathParts []string
		if commonIndex != -1 {
			// If there's a common part, use the original path up to that point
			newPathParts = originalPathParts[:commonIndex]
		} else {
			// If there's no common part, use the original path except the last segment
			newPathParts = originalPathParts[:len(originalPathParts)-1]
		}

		// Append the chunk parts
		newPathParts = append(newPathParts, chunkParts...)

		newPath := strings.Join(newPathParts, "/")
		newURL := &url.URL{
			Scheme: parsedURL.Scheme,
			Host:   parsedURL.Host, // with the port: a bundle on :8443 loads its chunks there
			Path:   newPath,
		}
		chunks = append(chunks, newURL.String())
	}

	s.sdk.Logger.Debug("discovered possible chunks", "chunks", len(chunks), "asset_url", asset.URL)

	for _, chunk := range chunks {
		err := ingestion.Queue(ctx, s.sdk, ingestion.Candidate{
			URL: chunk, Source: ingestion.SourceChunk, FoundIn: asset.URL,
			Headers: asset.RequestHeaders, ChunkFromAssetID: &asset.ID,
		})
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to queue a chunk"))
		}
	}

	return nil
}

func (s *chunkDiscovererModule) execChunkDiscoverer(ctx context.Context, asset assetservice.Asset) ([]string, error) {
	defer common.OneLargeFile(asset.Path)()

	// Prepare the command to run the JavaScript script with Bun
	googleLazyChunks := "false"
	if s.sdk.Options.DiscoverGoogleLazyChunks {
		googleLazyChunks = "true"
	}
	cmd := exec.CommandContext(ctx, "bun", "run", s.chunkDiscovererBinaryPath, asset.Path, fmt.Sprintf("%d", s.sdk.Options.ChunkDiscovererBruteForceLimit), googleLazyChunks)

	// Output keeps stderr for the error of a failed run; a warning on stderr alone loses no chunk.
	out, err := cmd.Output()
	if err != nil {
		return nil, errutil.Wrap(common.ExecError(err), "error running chunk discoverer")
	}

	return strings.FieldsFunc(string(out), func(r rune) bool { return r == '\n' || r == '\r' }), nil
}
