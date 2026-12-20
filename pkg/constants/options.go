package constants

import "time"

// Default values for jxscout options
const (
	DefaultProjectName = "default"

	DefaultConcurrency = 5

	DefaultChunkDiscovererBruteForceLimit = 3000

	// How long a saved page or script is kept before a changed copy replaces it.
	DefaultJavascriptRequestsCacheTTL = 10 * time.Minute
	DefaultHTMLRequestsCacheTTL       = 10 * time.Minute

	DefaultRateLimitingMaxRequestsPerSecond = 2
)
