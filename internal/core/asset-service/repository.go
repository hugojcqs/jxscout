package assetservice

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/herraristotle/jxscout/internal/core/errutil"

	"github.com/jmoiron/sqlx"
	_ "github.com/mattn/go-sqlite3"
)

type queryer interface {
	sqlx.PreparerContext
	sqlx.ExecerContext
	sqlx.QueryerContext
}

type DBAsset struct {
	ID                int64     `db:"id"`
	URL               string    `db:"url"`
	ContentHash       string    `db:"content_hash"`
	ContentType       string    `db:"content_type"`
	FileSystemPath    string    `db:"fs_path"`
	Project           string    `db:"project"`
	RequestHeaders    string    `db:"request_headers"`
	CreatedAt         time.Time `db:"created_at"`
	UpdatedAt         time.Time `db:"updated_at"`
	IsInlineJS        bool      `db:"is_inline_js"`
	IsChunkDiscovered *bool     `db:"is_chunk_discovered"`
	ChunkFromAssetID  *int64    `db:"chunk_from_asset_id"`
	IsBeautified      bool      `db:"is_beautified"`
	IsOptimized       bool      `db:"is_optimized"`
	OptimizedFrom     *int64    `db:"optimized_from"`
	IsUnpacked        bool      `db:"is_unpacked"`
	UnpackedFrom      *int64    `db:"unpacked_from"`
	ScreenshotPath    *string   `db:"screenshot_path"`
	Parent            *DBAsset
}

type AssetRelationship struct {
	ID       int64 `db:"id"`
	ParentID int64 `db:"parent_id"`
	ChildID  int64 `db:"child_id"`
}

func initializeRepo(db *sqlx.DB) error {
	_, err := db.Exec(
		`
		CREATE TABLE IF NOT EXISTS assets (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			url TEXT NOT NULL UNIQUE,
			content_hash TEXT NOT NULL,
			content_type TEXT NOT NULL,
			fs_path TEXT NOT NULL,
			project TEXT NOT NULL,
			request_headers TEXT,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    		updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			is_inline_js BOOLEAN DEFAULT FALSE,
			is_chunk_discovered BOOLEAN DEFAULT FALSE,
			chunk_from_asset_id INTEGER,
			is_beautified BOOLEAN DEFAULT FALSE,
			is_optimized BOOLEAN DEFAULT FALSE,
			optimized_from INTEGER,
			is_unpacked BOOLEAN DEFAULT FALSE,
			unpacked_from INTEGER
		);

		CREATE INDEX IF NOT EXISTS idx_assets_project ON assets(project);

		CREATE TABLE IF NOT EXISTS asset_relationships (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			parent_id INTEGER NOT NULL,
			child_id INTEGER NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    	updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			UNIQUE (parent_id, child_id),
			FOREIGN KEY (parent_id) REFERENCES assets (id) ON DELETE CASCADE ON UPDATE CASCADE,
			FOREIGN KEY (child_id) REFERENCES assets (id) ON DELETE CASCADE ON UPDATE CASCADE
		)
		`,
	)
	if err != nil {
		return errutil.Wrap(err, "failed to create schema")
	}

	// Run migrations
	if err := migrateAddIsInlineJS(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	if err := migrateAddIsChunkDiscovered(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	if err := migrateIsBeautified(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	if err := migrateAddChunkFromAssetID(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	if err := migrateAddIsOptimized(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	if err := migrateAddOptimizedFrom(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	if err := migrateAddIsUnpacked(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	if err := migrateAddUnpackedFrom(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	if err := migrateAddScreenshotPath(db); err != nil {
		return errutil.Wrap(err, "failed to run migrations")
	}

	return nil
}

// migrateAddIsInlineJS safely adds the is_inline_js column if it doesn't exist
func migrateAddIsInlineJS(db *sqlx.DB) error {
	// Check if column exists
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets') 
		WHERE name = 'is_inline_js'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	// If column doesn't exist, add it
	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets 
			ADD COLUMN is_inline_js BOOLEAN DEFAULT FALSE
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add is_inline_js column")
		}
	}

	return nil
}

// migrateAddIsChunkDiscovered safely adds the is_chunk_discovered column if it doesn't exist
func migrateAddIsChunkDiscovered(db *sqlx.DB) error {
	// Check if column exists
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets') 
		WHERE name = 'is_chunk_discovered'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	// If column doesn't exist, add it
	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets 
			ADD COLUMN is_chunk_discovered BOOLEAN DEFAULT FALSE
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add is_chunk_discovered column")
		}
	}

	return nil
}

// migrateIsBeautified safely adds the is_beautified column if it doesn't exist
func migrateIsBeautified(db *sqlx.DB) error {
	// Check if column exists
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets') 
		WHERE name = 'is_beautified'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	// If column doesn't exist, add it
	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets 
			ADD COLUMN is_beautified BOOLEAN DEFAULT FALSE
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add is_beautified column")
		}
	}

	return nil
}

func migrateAddChunkFromAssetID(db *sqlx.DB) error {
	// Check if column exists
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets')
		WHERE name = 'chunk_from_asset_id'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	// If column doesn't exist, add it
	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets
			ADD COLUMN chunk_from_asset_id INTEGER
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add chunk_from_asset_id column")
		}
	}

	return nil
}

func migrateAddIsOptimized(db *sqlx.DB) error {
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets')
		WHERE name = 'is_optimized'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets
			ADD COLUMN is_optimized BOOLEAN DEFAULT FALSE
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add is_optimized column")
		}
	}

	return nil
}

func migrateAddIsUnpacked(db *sqlx.DB) error {
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets')
		WHERE name = 'is_unpacked'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets
			ADD COLUMN is_unpacked BOOLEAN DEFAULT FALSE
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add is_unpacked column")
		}
	}

	return nil
}

func migrateAddOptimizedFrom(db *sqlx.DB) error {
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets')
		WHERE name = 'optimized_from'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets
			ADD COLUMN optimized_from INTEGER
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add optimized_from column")
		}
	}

	return nil
}

func migrateAddUnpackedFrom(db *sqlx.DB) error {
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets')
		WHERE name = 'unpacked_from'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets
			ADD COLUMN unpacked_from INTEGER
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add unpacked_from column")
		}
	}

	return nil
}

func SaveAsset(ctx context.Context, db queryer, asset DBAsset) (int64, error) {
	var assetID int64
	err := sqlx.GetContext(ctx, db, &assetID, `
	INSERT INTO assets (url, content_hash, content_type, fs_path, project, request_headers, is_inline_js, is_chunk_discovered, chunk_from_asset_id, is_beautified, is_optimized, optimized_from, is_unpacked, unpacked_from, created_at, updated_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
	ON CONFLICT(url) DO UPDATE SET content_hash = ?, content_type = ?, fs_path = ?, project = ?, request_headers = ?, is_inline_js = ?, is_chunk_discovered = ?, chunk_from_asset_id = ?, is_beautified = ?, is_optimized = ?, optimized_from = ?, is_unpacked = ?, unpacked_from = ?, updated_at = CURRENT_TIMESTAMP
	RETURNING id
	`, asset.URL, asset.ContentHash, asset.ContentType, asset.FileSystemPath, asset.Project, asset.RequestHeaders, asset.IsInlineJS, asset.IsChunkDiscovered,
		asset.ChunkFromAssetID, asset.IsBeautified, asset.IsOptimized, asset.OptimizedFrom, asset.IsUnpacked, asset.UnpackedFrom, asset.ContentHash, asset.ContentType, asset.FileSystemPath, asset.Project, asset.RequestHeaders, asset.IsInlineJS, asset.IsChunkDiscovered, asset.ChunkFromAssetID, asset.IsBeautified, asset.IsOptimized, asset.OptimizedFrom, asset.IsUnpacked, asset.UnpackedFrom)
	if err != nil {
		return 0, errutil.Wrap(err, "failed to insert the asset")
	}

	// Check if we got a valid ID
	if assetID == 0 {
		// Try to get the ID directly to see if the row exists
		var existingID int64
		err = sqlx.GetContext(ctx, db, &existingID, `SELECT id FROM assets WHERE url = ?`, asset.URL)
		if err != nil {
			return 0, errutil.Wrapf(err, "failed to get asset ID after insert (url: %s)", asset.URL)
		}

		if existingID == 0 {
			return 0, errutil.Wrapf(errors.New("no ID returned from INSERT and no row found for URL"), "url: %s", asset.URL)
		}

		// If we found an ID, use it
		assetID = existingID
	}

	if assetID == 0 {
		return 0, errutil.Wrapf(errors.New("asset id is 0 for asset url even after trying to get it: "+asset.URL), "failed to get inserted asset")
	}

	if asset.Parent != nil && strings.TrimSpace(asset.Parent.URL) != "" {
		var parentID int64
		err = sqlx.GetContext(ctx, db, &parentID, `SELECT id FROM assets WHERE url = ?`, asset.Parent.URL)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				parentID, err = SaveAsset(ctx, db, *asset.Parent)
				if err != nil {
					return 0, errutil.Wrap(err, "failed to save parent asset")
				}
			} else {
				return 0, errutil.Wrap(err, "parent asset not found")
			}
		}

		_, err = db.ExecContext(ctx, `
		INSERT INTO asset_relationships (parent_id, child_id, created_at, updated_at)
		VALUES (?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
		ON CONFLICT(parent_id, child_id) DO UPDATE SET updated_at = CURRENT_TIMESTAMP
	`, parentID, assetID)
		if err != nil {
			return 0, errutil.Wrap(err, "failed to insert asset relationship")
		}
	}

	return assetID, nil
}

func SaveAssetRelationship(ctx context.Context, db queryer, asset DBAsset) error {
	if asset.Parent == nil || strings.TrimSpace(asset.Parent.URL) == "" {
		return nil
	}

	var parentID int64
	err := sqlx.GetContext(ctx, db, &parentID, `SELECT id FROM assets WHERE url = ?`, asset.Parent.URL)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			parentID, err = SaveAsset(ctx, db, *asset.Parent)
			if err != nil {
				return errutil.Wrap(err, "failed to save parent asset")
			}
		}
		return errutil.Wrap(err, "parent asset not found")
	}

	_, err = db.ExecContext(ctx, `
		INSERT INTO asset_relationships (parent_id, child_id, created_at, updated_at)
		VALUES (?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
		ON CONFLICT(parent_id, child_id) DO UPDATE SET updated_at = CURRENT_TIMESTAMP
	`, parentID, asset.ID)
	if err != nil {
		return errutil.Wrap(err, "failed to insert asset relationship")
	}

	return nil
}

func GetAssetByURLAndProjectName(ctx context.Context, db queryer, url string, projectName string) (DBAsset, bool, error) {
	query := `
		SELECT *
		FROM assets
		WHERE url = ? AND project = ?
		`

	var asset DBAsset
	err := sqlx.GetContext(ctx, db, &asset, query, url, projectName)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return DBAsset{}, false, nil
		}
		return DBAsset{}, false, errutil.Wrap(err, "failed to query asset by URL")
	}

	return asset, true, nil
}

func GetAssetByID(ctx context.Context, db queryer, id int64) (DBAsset, error) {
	query := `
		SELECT * FROM assets WHERE id = ?
	`

	var asset DBAsset
	err := sqlx.GetContext(ctx, db, &asset, query, id)
	if err != nil {
		return DBAsset{}, errutil.Wrap(err, "failed to get asset by ID")
	}

	return asset, nil
}

func UpdateAssetIsBeautified(ctx context.Context, db queryer, assetID int64, isBeautified bool) error {
	query := `
		UPDATE assets
		SET is_beautified = ?
		WHERE id = ?
	`

	_, err := db.ExecContext(ctx, query, isBeautified, assetID)
	if err != nil {
		return errutil.Wrap(err, "failed to update asset is beautified")
	}

	return nil
}

func migrateAddScreenshotPath(db *sqlx.DB) error {
	var count int
	err := db.Get(&count, `
		SELECT COUNT(*) FROM pragma_table_info('assets')
		WHERE name = 'screenshot_path'
	`)
	if err != nil {
		return errutil.Wrap(err, "failed to check if column exists")
	}

	if count == 0 {
		_, err := db.Exec(`
			ALTER TABLE assets
			ADD COLUMN screenshot_path TEXT
		`)
		if err != nil {
			return errutil.Wrap(err, "failed to add screenshot_path column")
		}
	}

	return nil
}
