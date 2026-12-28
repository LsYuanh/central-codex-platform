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
COMMIT;
