package astanalyzer

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/dbeventbus"
	"github.com/herraristotle/jxscout/internal/core/errutil"
	"github.com/herraristotle/jxscout/internal/modules/beautifier"
	"github.com/herraristotle/jxscout/internal/modules/sourcemaps"
	jxscouttypes "github.com/herraristotle/jxscout/pkg/types"
)

// Raised whenever the analyzers or the way their matches are stored change:
// a file analysed by an older version is analysed again the next time it is saved.
const analyzerVersion = 9

//go:embed ast-analyzer.js
var astAnalyzerBinary []byte

//go:embed parser.darwin-arm64.node
var parserDarwinArm64 []byte

//go:embed parser.darwin-x64.node
var parserDarwinX64 []byte

//go:embed parser.linux-arm-gnueabihf.node
var parserLinuxArmGnueabihf []byte

//go:embed parser.linux-arm64-gnu.node
var parserLinuxArm64Gnu []byte

//go:embed parser.linux-arm64-musl.node
var parserLinuxArm64Musl []byte

//go:embed parser.linux-x64-gnu.node
var parserLinuxX64Gnu []byte

//go:embed parser.linux-x64-musl.node
var parserLinuxX64Musl []byte

//go:embed parser.win32-arm64-msvc.node
var parserWin32Arm64Msvc []byte

//go:embed parser.win32-x64-msvc.node
var parserWin32X64Msvc []byte

type astAnalyzerModule struct {
	sdk               *jxscouttypes.ModuleSDK
	repo              *astAnalyzerRepository
	scriptPath        string
	nativeLibraryPath string
	// Empty without webcrack on PATH: an obfuscated file then stays as it came.
	webcrack    string
	concurrency int
}

// The analyzer script tags a file that starts with this line `deobfuscated`.
const decodedMark = "// jxscout: decoded by webcrack\n"

func NewAstAnalyzerModule(concurrency int) *astAnalyzerModule {
	return &astAnalyzerModule{concurrency: concurrency}
}

func (m *astAnalyzerModule) Initialize(sdk *jxscouttypes.ModuleSDK) error {
	m.sdk = sdk

	repo, err := newAstAnalyzerRepository(sdk.Database)
	if err != nil {
		return errutil.Wrap(err, "failed to create ast analyzer repository")
	}
	m.repo = repo

	parser, parserName, err := nativeParser()
	if err != nil {
		return err
	}

	saveDir := filepath.Join(common.GetPrivateDirectoryRoot(), "extracted")
	if err := os.MkdirAll(saveDir, 0755); err != nil {
		return errutil.Wrap(err, "failed to create binaries directory")
	}

	m.webcrack, _ = exec.LookPath("webcrack")
	m.scriptPath = filepath.Join(saveDir, "ast-analyzer.js")
	m.nativeLibraryPath = filepath.Join(saveDir, parserName)
	for path, content := range map[string][]byte{m.scriptPath: astAnalyzerBinary, m.nativeLibraryPath: parser} {
		if err := os.WriteFile(path, content, 0755); err != nil {
			return errutil.Wrapf(err, "failed to write %s", path)
		}
	}

	return m.subscribe()
}

func (m *astAnalyzerModule) subscribe() error {
	options := dbeventbus.Options{
		Concurrency:       m.concurrency,
		MaxRetries:        3,
		Backoff:           common.ExponentialBackoff,
		PollInterval:      1 * time.Second,
		HeartbeatInterval: 10 * time.Second,
	}

	err := m.sdk.DBEventBus.Subscribe(m.sdk.Ctx, beautifier.TopicBeautifierAssetSaved, "ast-analyzer", func(ctx context.Context, payload []byte) error {
		var event beautifier.EventBeautifierAssetSaved
		if err := json.Unmarshal(payload, &event); err != nil {
			return errutil.Wrap(err, "failed to unmarshal payload")
		}

		saved, err := m.sdk.AssetService.GetAssetByID(ctx, event.AssetID)
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to get asset"))
		}
		if saved.ContentType != common.ContentTypeJS {
			return nil
		}

		return m.analyzeAsset(ctx, asset{ID: saved.ID, Path: saved.Path, AssetType: AssetTypeOriginalAsset}, event.Updated)
	}, options)
	if err != nil {
		return err
	}

	// A second queue name, so that the two show as two steps of the pipeline.
	return m.sdk.DBEventBus.Subscribe(m.sdk.Ctx, sourcemaps.TopicSourcemapsReversedSourcemapSaved, "ast-analyzer-sources", func(ctx context.Context, payload []byte) error {
		var event sourcemaps.EventSourcemapsReversedSourcemapSaved
		if err := json.Unmarshal(payload, &event); err != nil {
			return errutil.Wrap(err, "failed to unmarshal payload")
		}

		var reversed sourcemaps.ReversedSourcemap
		err := m.sdk.Database.GetContext(ctx, &reversed, "SELECT * FROM reversed_sourcemaps WHERE id = ?", event.ReversedSourcemapID)
		if err != nil {
			return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to get reversed sourcemap"))
		}

		return m.analyzeAsset(ctx, asset{ID: reversed.ID, Path: reversed.Path, AssetType: AssetTypeReversedSourcemap}, false)
	}, options)
}

// AnalyzerMatch is one match as the analyzer script prints it.
type AnalyzerMatch struct {
	AnalyzerName string          `json:"analyzerName"`
	Value        string          `json:"value"`
	Start        Position        `json:"start"`
	Tags         map[string]bool `json:"tags"`
	Extra        json.RawMessage `json:"extra,omitempty"`
}

type Position struct {
	/** 1-based */
	Line int64 `json:"line"`
	/** 0-based */
	Column int64 `json:"column"`
}

func (m *astAnalyzerModule) analyzeAsset(ctx context.Context, asset asset, force bool) error {
	upToDate, err := m.repo.isAnalysed(ctx, asset)
	if err != nil {
		return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to get existing analysis"))
	}
	if upToDate && !force {
		return nil
	}

	matches, err := m.matchesOf(ctx, asset)
	if err != nil {
		return err
	}

	hidden := func(match AnalyzerMatch) bool {
		return match.AnalyzerName == "obfuscation" && match.Value == "string-array" && !match.Tags["deobfuscated"]
	}
	if m.webcrack != "" && slices.ContainsFunc(matches, hidden) && m.deobfuscate(ctx, asset.Path) {
		if matches, err = m.matchesOf(ctx, asset); err != nil {
			return err
		}
	}

	file, host := common.SplitFile(common.GetWorkingDirectory(m.sdk.Options.ProjectName), asset.Path)
	if err := m.repo.saveAnalysis(ctx, asset, file, host, matches); err != nil {
		return dbeventbus.NewRetriableError(errutil.Wrap(err, "failed to store ast analysis results"))
	}

	return nil
}

func (m *astAnalyzerModule) matchesOf(ctx context.Context, asset asset) ([]AnalyzerMatch, error) {
	out, err := m.execASTAnalyzer(ctx, asset)
	if err != nil {
		return nil, errutil.Wrapf(err, "failed to analyze %s", asset.Path)
	}

	var matches []AnalyzerMatch
	if err := json.Unmarshal(out, &matches); err != nil {
		return nil, errutil.Wrapf(err, "failed to parse ast analyzer output for %s", asset.Path)
	}
	return matches, nil
}

// deobfuscate rewrites a file as webcrack reads it, its strings decoded, and
// says whether it did. A file webcrack fails on stays as it is.
func (m *astAnalyzerModule) deobfuscate(ctx context.Context, path string) bool {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()

	// No JSX and no unpacking: the analyzers read the calls a bundler writes.
	out, err := exec.CommandContext(ctx, m.webcrack, "--no-jsx", "--no-unpack", path).Output()
	if err != nil || len(out) == 0 {
		m.sdk.Logger.Warn("left obfuscated, webcrack failed", "path", path, "err", common.ExecError(err))
		return false
	}
	if err := os.WriteFile(path, append([]byte(decodedMark), out...), 0644); err != nil {
		m.sdk.Logger.Warn("left obfuscated, the decoded file was not written", "path", path, "err", err)
		return false
	}
	return true
}

// nativeParser is the oxc binding of this platform, of the nine embedded.
func nativeParser() ([]byte, string, error) {
	libc := "gnu"
	if runtime.GOOS == "linux" {
		// ldd names its libc; a failure to run it means glibc, the common case.
		out, _ := exec.Command("ldd", "--version").CombinedOutput()
		if strings.Contains(strings.ToLower(string(out)), "musl") {
			libc = "musl"
		}
	}

	switch runtime.GOOS + "-" + runtime.GOARCH + "-" + libc {
	case "darwin-arm64-gnu":
		return parserDarwinArm64, "parser.darwin-arm64.node", nil
	case "darwin-amd64-gnu":
		return parserDarwinX64, "parser.darwin-x64.node", nil
	case "linux-arm-gnu":
		return parserLinuxArmGnueabihf, "parser.linux-arm-gnueabihf.node", nil
	case "linux-arm64-gnu":
		return parserLinuxArm64Gnu, "parser.linux-arm64-gnu.node", nil
	case "linux-arm64-musl":
		return parserLinuxArm64Musl, "parser.linux-arm64-musl.node", nil
	case "linux-amd64-gnu":
		return parserLinuxX64Gnu, "parser.linux-x64-gnu.node", nil
	case "linux-amd64-musl":
		return parserLinuxX64Musl, "parser.linux-x64-musl.node", nil
	case "windows-arm64-gnu":
		return parserWin32Arm64Msvc, "parser.win32-arm64-msvc.node", nil
	case "windows-amd64-gnu":
		return parserWin32X64Msvc, "parser.win32-x64-msvc.node", nil
	}
	return nil, "", fmt.Errorf("unsupported platform: %s-%s", runtime.GOOS, runtime.GOARCH)
}

func (m *astAnalyzerModule) execASTAnalyzer(ctx context.Context, asset asset) ([]byte, error) {
	defer common.OneLargeFile(asset.Path)()

	cmd := exec.CommandContext(ctx, "bun", "run", m.scriptPath, asset.Path)
	cmd.Env = append(os.Environ(), "NAPI_RS_NATIVE_LIBRARY_PATH="+m.nativeLibraryPath)

	out, err := cmd.Output()
	return out, common.ExecError(err)
}
