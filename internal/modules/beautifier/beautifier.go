package beautifier

import (
	"context"
	"encoding/json"
	"os/exec"
	"strings"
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

	// A file prettier cannot format is still analysed as it came: the parsers differ, and one failure must not hide the file.
	err := beautify(ctx, asset.Path, asset.ContentType)
	if err != nil {
		m.sdk.Logger.Warn("left as received, prettier failed", "asset_url", asset.URL, "err", err)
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

func beautify(ctx context.Context, filePath string, contentType common.ContentType) error {
	parser := "babel"
	if contentType == common.ContentTypeHTML {
		parser = "html"
	} else if strings.HasSuffix(filePath, ".ts") || strings.HasSuffix(filePath, ".tsx") {
		// An original file fetched from beside its source map.
		parser = "babel-ts"
	}

	_, err := exec.CommandContext(ctx, "prettier", filePath, "--write", "--parser="+parser).Output()
	return common.ExecError(err)
}
