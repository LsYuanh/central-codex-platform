-- SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
PRAGMA trusted_schema=OFF;
PRAGMA journal_mode=DELETE;
PRAGMA temp_store=MEMORY;
PRAGMA max_page_count=12288;
BEGIN IMMEDIATE;
-- One last observed point per bucket. Never interpolate across gaps.
CREATE TABLE IF NOT EXISTS history (
 step INTEGER, at INTEGER, sample TEXT NOT NULL, PRIMARY KEY(step,at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS incidents (
 id TEXT PRIMARY KEY, code TEXT NOT NULL, severity INTEGER,
 first INTEGER, last INTEGER, occurrences INTEGER, healthy INTEGER,
 ack TEXT, acknowledged INTEGER, resolved INTEGER, evidence TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS active_fault ON incidents(code) WHERE resolved IS NULL;
CREATE INDEX IF NOT EXISTS incident_history ON incidents(resolved,last);
COMMIT;
