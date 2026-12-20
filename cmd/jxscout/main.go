package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"

	"github.com/herraristotle/jxscout/internal/mcp"
	"github.com/herraristotle/jxscout/pkg/constants"
	"github.com/herraristotle/jxscout/pkg/jxscout"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
)

const usage = `jxscout %s - the JavaScript of the hosts in scope, served to an agent over MCP

USAGE:
  jxscout mcp --scope <hosts> [flags]   Serve a project on standard input and output
  jxscout version

EXAMPLE:
  jxscout mcp --project-name acme --scope 'app.example.com,*.cdn.example.com'

FLAGS of mcp:
`

func main() {
	flags := flag.NewFlagSet("jxscout mcp", flag.ExitOnError)
	options := jxscouttypes.Options{}
	scope := ""

	flags.StringVar(&options.ProjectName, "project-name", constants.DefaultProjectName, "the project: its files are in ~/jxscout/<project>, its database in ~/.jxscout/<project>")
	flags.StringVar(&scope, "scope", "", "the hosts jxscout may fetch from, comma separated, exact or with *. Required: nothing else is ever fetched")
	flags.IntVar(&options.Concurrency, "concurrency", constants.DefaultConcurrency, "workers of each step of the pipeline")
	flags.IntVar(&options.RateLimitingMaxRequestsPerSecond, "rate-limit", constants.DefaultRateLimitingMaxRequestsPerSecond, "requests per second sent to the targets, 0 for no limit")
	flags.IntVar(&options.ChunkDiscovererBruteForceLimit, "chunk-brute-force-limit", constants.DefaultChunkDiscovererBruteForceLimit, "chunks tried at most when a bundle names them by number alone")
	flags.BoolVar(&options.DiscoverGoogleLazyChunks, "google-lazy-chunks", false, "also look for the lazy chunks of Google's Closure bundles")
	flags.BoolVar(&options.Debug, "debug", false, "log every step on standard error")
	flags.Usage = func() {
		fmt.Fprintf(os.Stderr, usage, constants.Version)
		flags.PrintDefaults()
	}

	if len(os.Args) > 1 && os.Args[1] == "version" {
		fmt.Println("jxscout", constants.Version)
		return
	}
	if len(os.Args) < 2 || os.Args[1] != "mcp" {
		flags.Usage()
		os.Exit(2)
	}
	flags.Parse(os.Args[2:])

	options.ScopePatterns = strings.Split(scope, ",")
	if strings.TrimSpace(scope) == "" {
		fmt.Fprintln(os.Stderr, "jxscout: --scope is required")
		os.Exit(2)
	}

	// Without them every saved file would fail in the background, where no caller sees it.
	for _, tool := range []string{"bun", "prettier"} {
		if _, err := exec.LookPath(tool); err != nil {
			fmt.Fprintf(os.Stderr, "jxscout: %s is not on PATH: the pipeline runs it on every file\n", tool)
			os.Exit(1)
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	sdk, err := jxscout.Start(ctx, options)
	if err != nil {
		fmt.Fprintln(os.Stderr, "jxscout:", err)
		os.Exit(1)
	}

	// The client closes standard input to end the session; the workers stop with ctx.
	if err := mcp.NewServer(sdk).Run(ctx, os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "jxscout:", err)
		os.Exit(1)
	}
}
