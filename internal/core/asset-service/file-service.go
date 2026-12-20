package assetservice

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"github.com/herraristotle/jxscout/internal/core/common"
	"github.com/herraristotle/jxscout/internal/core/errutil"
)

const (
	urlDelimiter = "/"
)

type SaveFileRequest struct {
	// PathURL is the path structure of the file to be saved, corresponds to a URL that maps into the filesystem.
	// This path should be / separated and internally we will handle the OS filesystem. This is for ease of use
	// because in reality this will be a URL
	PathURL string
	// Content is the file content
	Content *string
}

type FileService interface {
	SaveInSubfolder(ctx context.Context, subfolder string, req SaveFileRequest) (string, error)
	FileExists(pathURL string, subfolder string) (bool, error)
}

type fileServiceImpl struct {
	workingDirectory string
	log              *slog.Logger
}

func NewFileService(workingDirectory string, log *slog.Logger) FileService {
	return &fileServiceImpl{
		workingDirectory: workingDirectory,
		log:              log,
	}
}

func (s *fileServiceImpl) SaveInSubfolder(ctx context.Context, subfolder string, req SaveFileRequest) (string, error) {
	filePath := []string{
		s.workingDirectory,
		subfolder,
	}

	return s.save(ctx, filePath, req)
}

// cleanWindows strips characters NTFS forbids from a single path component.
// Parentheses are legal on Windows and common in JS filenames
// (e.g. `chunk(1).js`), so they are deliberately kept.
func cleanWindows(p string) string {
	m1 := regexp.MustCompile(`[?%*|:"<>]`)
	return m1.ReplaceAllString(p, "")
}

func (s *fileServiceImpl) save(_ context.Context, filePath []string, req SaveFileRequest) (string, error) {
	targetPath, err := s.urlToPath(req.PathURL, filePath)
	if err != nil {
		return "", errutil.Wrap(err, "failed to convert url to path")
	}

	targetPath, err = s.SimpleSave(targetPath, req.Content)
	if err != nil {
		return "", errutil.Wrap(err, "failed to write file")
	}

	return targetPath, nil
}

func (s *fileServiceImpl) urlToPath(pathURL string, filePath []string) (string, error) {
	parsedURL, err := url.Parse(pathURL)
	if err != nil {
		return "", errutil.Wrap(err, "failed to parse url")
	}

	root := filepath.Join(filePath...)

	filePath = append(filePath, parsedURL.Host)

	path := parsedURL.Path
	if parsedURL.RawQuery != "" {
		// Two URLs that differ by their query alone are two files. A hash, since a query can be longer than a file name may be.
		path += "." + common.Hash(parsedURL.RawQuery)[:8]
	}
	pathParts := strings.Split(path, urlDelimiter)

	filePath = append(filePath, pathParts...)

	targetPath := filepath.Join(filePath...)

	if runtime.GOOS == "windows" {
		base := filepath.Base(targetPath)
		dir := filepath.Dir(targetPath)
		cleanedBase := cleanWindows(base)
		targetPath = filepath.Join(dir, cleanedBase)
	}

	targetPath = filepath.Clean(targetPath)

	// The URL is the target's and its path is decoded: "/..%2f..%2fx" climbs out of the folder.
	if !common.Within(root, targetPath) {
		return "", fmt.Errorf("url %q maps outside %s", pathURL, root)
	}

	return targetPath, nil
}

func (s *fileServiceImpl) URLToPath(pathURL string, subfolder string) (string, error) {
	return s.urlToPath(pathURL, []string{
		s.workingDirectory,
		subfolder,
	})
}

func (s *fileServiceImpl) FileExists(pathURL string, subfolder string) (bool, error) {
	filePath, err := s.URLToPath(pathURL, subfolder)
	if err != nil {
		return false, errutil.Wrap(err, "failed to convert url to path")
	}

	_, err = os.Stat(filePath)
	if err == nil {
		return true, nil
	}
	if os.IsNotExist(err) {
		return false, nil
	}

	return false, errutil.Wrap(err, "failed to check if file exists")
}

func (s *fileServiceImpl) SimpleSave(filePath string, content *string) (string, error) {
	dir := filepath.Dir(filePath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return filePath, errutil.Wrap(err, "failed to create directory")
	}

	s.log.Debug("saving to file", "filepath", filePath, "dir", dir)

	err := os.WriteFile(filePath, []byte(*content), 0644)
	if err != nil {
		return filePath, errutil.Wrap(err, "failed to create file and write content")
	}

	return filePath, nil
}
