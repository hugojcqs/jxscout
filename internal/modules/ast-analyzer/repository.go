package astanalyzer

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/herraristotle/jxscout/internal/core/errutil"
	"github.com/jmoiron/sqlx"
)

const (
	AssetTypeOriginalAsset     = "asset"
	AssetTypeReversedSourcemap = "reversed_sourcemap"
)

// asset is a file to analyse: a saved script, or a source reversed from a map.
type asset struct {
	ID        int64
	Path      string
	AssetType string
}

type astAnalyzerRepository struct {
	db *sqlx.DB
}

func newAstAnalyzerRepository(db *sqlx.DB) (*astAnalyzerRepository, error) {
	// ast_analysis_results says which files were analysed and by which version.
	// Its results column held every match of a file as one JSON text; they are
	// rows of matches now, and the column stays for databases made before.
	_, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS ast_analysis_results (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			asset_id INTEGER NOT NULL,
			asset_type TEXT NOT NULL,
			asset_path TEXT NOT NULL,
			analyzer_version INTEGER NOT NULL,
			results TEXT NOT NULL,
			created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
			updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
			deleted_at TIMESTAMP,
			UNIQUE(asset_id, asset_type)
		);

		CREATE TABLE IF NOT EXISTS matches (
			id INTEGER PRIMARY KEY,
			asset_id INTEGER NOT NULL,
			asset_type TEXT NOT NULL,
			host TEXT NOT NULL,
			file TEXT NOT NULL, -- relative to the project's working directory
			analyzer TEXT NOT NULL,
			value TEXT NOT NULL,
			line INTEGER NOT NULL, -- 1-based
			col INTEGER NOT NULL, -- 0-based
			tags TEXT NOT NULL, -- JSON array of names
			extra TEXT -- JSON object, analyzer specific
		);

		-- When a host first showed a value. A build renames its files, so a match is new by its host, not by its file.
		CREATE TABLE IF NOT EXISTS seen (
			host TEXT NOT NULL,
			analyzer TEXT NOT NULL,
			value TEXT NOT NULL,
			first_seen TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
			PRIMARY KEY (host, analyzer, value)
		) WITHOUT ROWID;
		-- For a database made before the table: what it holds was seen before now.
		INSERT OR IGNORE INTO seen (host, analyzer, value) SELECT DISTINCT host, analyzer, value FROM matches;

		CREATE INDEX IF NOT EXISTS idx_matches_asset ON matches(asset_id, asset_type);
		CREATE INDEX IF NOT EXISTS idx_matches_analyzer ON matches(analyzer, host);
		CREATE INDEX IF NOT EXISTS idx_matches_file ON matches(file, line);
	`)
	if err != nil {
		return nil, errutil.Wrap(err, "failed to create the analysis tables")
	}

	return &astAnalyzerRepository{db: db}, nil
}

func (r *astAnalyzerRepository) isAnalysed(ctx context.Context, asset asset) (bool, error) {
	var n int
	err := r.db.GetContext(ctx, &n,
		`SELECT COUNT(*) FROM ast_analysis_results
		 WHERE asset_id = ? AND asset_type = ? AND analyzer_version = ? AND deleted_at IS NULL`,
		asset.ID, asset.AssetType, analyzerVersion)
	return n > 0, err
}

// saveAnalysis replaces the file's matches in one transaction, so a reader
// never sees half of an analysis and a second run leaves no duplicate.
func (r *astAnalyzerRepository) saveAnalysis(ctx context.Context, asset asset, file, host string, matches []AnalyzerMatch) error {
	tx, err := r.db.BeginTxx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	_, err = tx.ExecContext(ctx, `
		INSERT INTO ast_analysis_results (asset_id, asset_type, asset_path, analyzer_version, results)
		VALUES (?, ?, ?, ?, '')
		ON CONFLICT(asset_id, asset_type) DO UPDATE SET
			asset_path = excluded.asset_path,
			analyzer_version = excluded.analyzer_version,
			results = '',
			updated_at = CURRENT_TIMESTAMP`,
		asset.ID, asset.AssetType, asset.Path, analyzerVersion)
	if err != nil {
		return err
	}

	if _, err := tx.ExecContext(ctx, `DELETE FROM matches WHERE asset_id = ? AND asset_type = ?`, asset.ID, asset.AssetType); err != nil {
		return err
	}

	insert, err := tx.PrepareContext(ctx, `
		INSERT INTO matches (asset_id, asset_type, host, file, analyzer, value, line, col, tags, extra)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer insert.Close()

	see, err := tx.PrepareContext(ctx, `INSERT OR IGNORE INTO seen (host, analyzer, value) VALUES (?, ?, ?)`)
	if err != nil {
		return err
	}
	defer see.Close()

	for _, m := range matches {
		tags := make([]string, 0, len(m.Tags))
		for tag := range m.Tags {
			tags = append(tags, tag)
		}
		slices.Sort(tags)
		tagsJSON, _ := json.Marshal(tags)

		var extra *string
		if len(m.Extra) > 0 && string(m.Extra) != "null" {
			s := string(m.Extra)
			extra = &s
		}

		_, err := insert.ExecContext(ctx, asset.ID, asset.AssetType, host, file, m.AnalyzerName, m.Value, m.Start.Line, m.Start.Column, string(tagsJSON), extra)
		if err != nil {
			return err
		}
		if _, err := see.ExecContext(ctx, host, m.AnalyzerName, m.Value); err != nil {
			return err
		}
	}

	return tx.Commit()
}
