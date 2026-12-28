-- SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
PRAGMA foreign_keys = ON;
PRAGMA trusted_schema = OFF;
PRAGMA journal_mode = DELETE;
PRAGMA synchronous = FULL;
PRAGMA temp_store = MEMORY;
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), password TEXT);
CREATE TABLE IF NOT EXISTS launch_profile(singleton INTEGER PRIMARY KEY CHECK(singleton=1),account TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY, pubkey BLOB UNIQUE NOT NULL, phrase TEXT, created INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','approved','trusted'))
);
CREATE TABLE IF NOT EXISTS platform_grants (
 device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
 admin TEXT NOT NULL, revision INTEGER NOT NULL, granted INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS challenges (
    nonce TEXT PRIMARY KEY, device TEXT REFERENCES devices ON DELETE CASCADE, purpose TEXT, expires INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
    device TEXT PRIMARY KEY REFERENCES devices ON DELETE CASCADE,
    access TEXT UNIQUE NOT NULL, expires INTEGER, refresh TEXT UNIQUE NOT NULL, rotation INTEGER
);
CREATE TABLE IF NOT EXISTS spent (
    digest TEXT PRIMARY KEY, device TEXT REFERENCES sessions ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS throttle (name TEXT PRIMARY KEY, until INTEGER, attempts INTEGER);
CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, actor TEXT, action TEXT, result TEXT, target TEXT
);
CREATE TABLE IF NOT EXISTS operations (
    id TEXT PRIMARY KEY, actor TEXT NOT NULL, request TEXT NOT NULL, fingerprint TEXT NOT NULL,
    action TEXT NOT NULL, state TEXT NOT NULL, code TEXT, instance TEXT, created INTEGER, updated INTEGER,
    UNIQUE(actor,request)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_mutation ON operations((1)) WHERE state IN ('running','waiting');
-- An intent is valid only in its original management generation. A new
-- process never infers permission to start from historical evidence.
CREATE TABLE IF NOT EXISTS recovery (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL DEFAULT 1,
 locked INTEGER NOT NULL DEFAULT 0, op TEXT, instance TEXT, revision INTEGER,
 account TEXT, eligible INTEGER, due INTEGER, reason TEXT, maintenance INTEGER
);
INSERT OR IGNORE INTO recovery(singleton) VALUES(1);
CREATE TABLE IF NOT EXISTS backup_plan (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), destination TEXT NOT NULL, marker TEXT NOT NULL,
 hold TEXT, due INTEGER, overdue INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS migration (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), archive TEXT NOT NULL, fingerprint TEXT NOT NULL,
 phase TEXT NOT NULL CHECK(phase IN ('prepared','ready','opened','aborted')), profile TEXT
);
CREATE TABLE IF NOT EXISTS restore_review (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), review TEXT NOT NULL, archive TEXT NOT NULL, preserved TEXT NOT NULL,
 revision INTEGER NOT NULL, source_hash TEXT NOT NULL, staged_hash TEXT NOT NULL, version TEXT NOT NULL,
 phase TEXT NOT NULL CHECK(phase IN ('review','writing','sealed','undoing'))
);
CREATE TABLE IF NOT EXISTS archives (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, created INTEGER NOT NULL, revision INTEGER NOT NULL,
 files INTEGER NOT NULL, bytes INTEGER NOT NULL, key_ref TEXT NOT NULL, drilled INTEGER, invalid INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS attempts (op TEXT PRIMARY KEY, at INTEGER NOT NULL);
COMMIT;
