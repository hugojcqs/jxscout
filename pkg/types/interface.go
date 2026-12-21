package jxscouttypes

import (
	"context"
	"log/slog"

	assetfetcher "github.com/hugojcqs/jxscout/internal/core/asset-fetcher"
	assetservice "github.com/hugojcqs/jxscout/internal/core/asset-service"
	dbeventbus "github.com/hugojcqs/jxscout/internal/core/dbeventbus"

	"github.com/jmoiron/sqlx"
)

type DBEventBus = *dbeventbus.EventBus

// Scope interface
type Scope interface {
	IsInScope(url string) bool
}

// JXScout Options
type Options struct {
	ProjectName string
	// ScopePatterns are host names, exact or with *: "app.example.com", "*.example.com".
	ScopePatterns []string
	Debug         bool
	// Concurrency is the number of workers of each step of the pipeline.
	Concurrency                      int
	ChunkDiscovererBruteForceLimit   int
	RateLimitingMaxRequestsPerSecond int
	DiscoverGoogleLazyChunks         bool
	// Headers are sent on every request to a target, whatever a tool call asked for.
	Headers map[string]string
}

// AssetService interface
type AssetService = assetservice.AssetService
type Asset = assetservice.Asset

// AssetFetcher interface
type AssetFetcher = assetfetcher.AssetFetcher

type FileService = assetservice.FileService

// ModuleSDK are the exposed dependencies that modules can use
type ModuleSDK struct {
	Ctx          context.Context
	DBEventBus   DBEventBus
	AssetService AssetService
	AssetFetcher AssetFetcher
	Options      Options
	Logger       *slog.Logger
	Scope        Scope
	FileService  FileService
	Database     *sqlx.DB
}

type Module interface {
	Initialize(sdk *ModuleSDK) error
}
