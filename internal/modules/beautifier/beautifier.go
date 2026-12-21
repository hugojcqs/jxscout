package beautifier

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	assetservice "github.com/herraristotle/jxscout/internal/core/asset-service"
	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/dbeventbus"
	"github.com/herraristotle/jxscout/internal/core/errutil"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
)

type beautifierModule struct {
	sdk         *jxscouttypes.ModuleSDK
	concurrency int
}

func NewBeautifier(concurrency int) *beautifierModule {
	return &beautifierModule{
		concurrency: concurrency,
	}
}

func (m *beautifierModule) Initialize(sdk *jxscouttypes.ModuleSDK) error {
	m.sdk = sdk

	return m.subscribeAssetSavedEvent()
}

var validBeautifierContentTypes = map[common.ContentType]bool{
	common.ContentTypeHTML: true,
	common.ContentTypeJS:   true,
}

func (m *beautifierModule) subscribeAssetSavedEvent() error {
	err := m.sdk.DBEventBus.Subscribe(m.sdk.Ctx, assetservice.TopicAssetSaved, "beautifier", func(ctx context.Context, payload []byte) error {
		var event assetservice.EventAssetSaved
		err := json.Unmarshal(payload, &event)
		if err != nil {
			return errutil.Wrap(err, "failed to unmarshal payload")
		}

		asset, err := m.sdk.AssetService.GetAssetByID(ctx, event.AssetID)
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to get asset"))
		}

		err = m.handleAssetSavedEvent(ctx, asset, event.Updated)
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
		return errutil.Wrap(err, "failed to subscribe to asset saved topic")
	}

	return nil
}

func (m *beautifierModule) handleAssetSavedEvent(ctx context.Context, asset assetservice.Asset, updated bool) error {
	if isValid, ok := validBeautifierContentTypes[asset.ContentType]; !ok || !isValid {
		return nil
	}

	// A file oxfmt cannot format is still analysed as it came: the parsers differ, and one failure must not hide the file.
	err := beautify(ctx, asset.Path, asset.ContentType)
	if err != nil {
		m.sdk.Logger.Warn("left as received, oxfmt failed", "asset_url", asset.URL, "err", err)
	} else if err := assetservice.UpdateAssetIsBeautified(ctx, m.sdk.Database, asset.ID, true); err != nil {
		return errutil.Wrap(err, "failed to update asset is beautified")
	}

	err = m.sdk.DBEventBus.Publish(ctx, m.sdk.Database, TopicBeautifierAssetSaved, EventBeautifierAssetSaved{
		AssetID: asset.ID,
		Updated: updated,
	})
	if err != nil {
		return errutil.Wrap(err, "failed to publish asset saved event")
	}

	return nil
}

// beautify rewrites a file one statement to a line. A reader of the MCP asks
// for lines, and a bundle as it is served is one line of megabytes.
func beautify(ctx context.Context, filePath string, contentType common.ContentType) error {
	defer common.OneLargeFile(filePath)()

	name := "x.js"
	if contentType == common.ContentTypeHTML {
		name = "x.html"
	} else if ext := filepath.Ext(filePath); ext == ".ts" || ext == ".tsx" {
		// An original file fetched from beside its source map.
		name = "x" + ext
	}

	in, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer in.Close()

	// The text goes in on stdin and the formatter runs in a directory the
	// target writes nothing to. Given the file's path, it would load the
	// configuration beside it, and a configuration is code: a site that serves
	// /oxfmt.config.ts would run it on this machine.
	cmd := exec.CommandContext(ctx, "oxfmt", "--stdin-filepath", name)
	cmd.Stdin = in
	cmd.Dir = common.GetPrivateDirectoryRoot()
	out, err := cmd.Output()
	if err != nil {
		return common.ExecError(err)
	}
	if len(out) == 0 {
		return errors.New("oxfmt printed nothing")
	}
	return os.WriteFile(filePath, out, 0644)
}
