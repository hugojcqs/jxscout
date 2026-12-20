package jxscout

import (
	"context"
	"log/slog"
	"os"

	assetfetcher "github.com/herraristotle/jxscout/internal/core/asset-fetcher"
	assetservice "github.com/herraristotle/jxscout/internal/core/asset-service"
	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/database"
	dbeventbus "github.com/herraristotle/jxscout/internal/core/dbeventbus"
	"github.com/herraristotle/jxscout/internal/core/errutil"
	astanalyzer "github.com/herraristotle/jxscout/internal/modules/ast-analyzer"
	"github.com/herraristotle/jxscout/internal/modules/beautifier"
	chunkdiscoverer "github.com/herraristotle/jxscout/internal/modules/chunk-discoverer"
	"github.com/herraristotle/jxscout/internal/modules/ingestion"
	"github.com/herraristotle/jxscout/internal/modules/sourcemaps"
	"github.com/herraristotle/jxscout/pkg/constants"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
)

// Start opens the project's database and starts the pipeline on it: every
// saved asset is beautified, searched for chunks and source maps, then
// analysed, by workers that stop with ctx. Nothing here listens on a port.
func Start(ctx context.Context, options jxscouttypes.Options) (*jxscouttypes.ModuleSDK, error) {
	scope, err := newScope(options.ScopePatterns)
	if err != nil {
		return nil, err
	}

	level := slog.LevelInfo
	if options.Debug {
		level = slog.LevelDebug
	}
	// stderr: stdout belongs to the MCP protocol.
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))

	db, err := database.GetDatabase(options.ProjectName)
	if err != nil {
		return nil, errutil.Wrap(err, "failed to initialize database")
	}

	bus, err := dbeventbus.NewEventBus(db, logger)
	if err != nil {
		return nil, errutil.Wrap(err, "failed to initialize db event bus")
	}

	fileService := assetservice.NewFileService(common.GetWorkingDirectory(options.ProjectName), logger)

	assetService, err := assetservice.NewAssetService(assetservice.AssetServiceConfig{
		EventBus:        bus,
		Logger:          logger,
		FileService:     fileService,
		Database:        db,
		ProjectName:     options.ProjectName,
		HTMLCacheTTL:    constants.DefaultHTMLRequestsCacheTTL,
		JSAssetCacheTTL: constants.DefaultJavascriptRequestsCacheTTL,
	})
	if err != nil {
		return nil, errutil.Wrap(err, "failed to initialize asset service")
	}

	sdk := &jxscouttypes.ModuleSDK{
		Ctx:          ctx,
		DBEventBus:   bus,
		AssetService: assetService,
		AssetFetcher: assetfetcher.NewAssetFetcher(assetfetcher.AssetFetcherOptions{
			RateLimitingMaxRequestsPerSecond: options.RateLimitingMaxRequestsPerSecond,
			InScope:                          scope.IsInScope,
		}),
		Options:     options,
		Logger:      logger,
		Scope:       scope,
		FileService: fileService,
		Database:    db,
	}

	modules := []jxscouttypes.Module{
		ingestion.NewModule(options.Concurrency),
		beautifier.NewBeautifier(options.Concurrency),
		chunkdiscoverer.NewChunkDiscovererModule(options.Concurrency, options.ChunkDiscovererBruteForceLimit),
		sourcemaps.NewSourceMaps(options.Concurrency),
		astanalyzer.NewAstAnalyzerModule(options.Concurrency),
	}
	for _, module := range modules {
		if err := module.Initialize(sdk); err != nil {
			return nil, errutil.Wrap(err, "failed to initialize module")
		}
	}

	return sdk, nil
}
