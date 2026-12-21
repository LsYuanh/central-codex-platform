// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Offline only. Never open SQLite on the source, even read-only: opening WAL
// databases can create or update shared-memory files beside them.
import {createHash} from 'node:crypto';
import {closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync, renameSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import {parseGatewayState, writeGatewayState} from '../../services/central-gateway/dist/gateway-state.js';

function requireOk(ok, code) {
  if (!ok) throw Error('RESTORE_' + code);
}

function copyTree(source, destination) {
  const info = lstatSync(source);
  requireOk(!info.isSymbolicLink() && realpathSync(source) === source, 'UNSAFE_PATH');
  if (info.isDirectory()) {
    mkdirSync(destination, {mode: 0o700});
    for (const name of readdirSync(source)) copyTree(join(source, name), join(destination, name));
  } else {
    requireOk(info.isFile() && info.nlink === 1, 'UNSAFE_FILE');
    copyFileSync(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const after = lstatSync(source);
    requireOk(after.ino === info.ino && after.size === info.size && after.mtimeMs === info.mtimeMs, 'SOURCE_CHANGED');
  }
}

function suffixUnder(base, path) {
  requireOk(typeof path === 'string' && isAbsolute(path), 'INVALID_PATH');
  const suffix = relative(base, path);
  requireOk(suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep)
    && join(base, suffix) === path, 'WRONG_ROOT');
  return suffix;
}

// Use the copied file's identity, not a filename match or a path from a different user.
function checkSession(file, id) {
  requireOk(existsSync(file) && lstatSync(file).isFile(), 'MISSING_ROLLOUT');
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(65536);
    const chunks = [];
    for (let i = 0; i < 256; i++) {
      const size = readSync(fd, buffer);
      const line = buffer.subarray(0, size);
      const end = line.indexOf(10);
      chunks.push(Buffer.from(end < 0 ? line : line.subarray(0, end)));
      if (end >= 0 || !size) {
        const meta = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        requireOk(meta.type === 'session_meta' && meta.payload?.id === id, 'ROLLOUT_ID');
        return;
      }
    }
    throw Error('RESTORE_HEADER_TOO_LARGE');
  } finally { closeSync(fd); }
}

function rolloutSuffix(base, path) {
  const suffix = suffixUnder(join(base, 'home'), path);
  requireOk(['sessions', 'archived_sessions'].includes(suffix.split(sep)[0])
    && suffix.endsWith('.jsonl'), 'ROLLOUT_LOCATION');
  return suffix;
}

function relocateWorker({dir, from, to, entries, owners, key, seen, counts}) {
  const home = join(dir, 'home');
  const indexes = readdirSync(home).filter(name => /^state_\d+\.sqlite$/.test(name));
  if (!indexes.length && !entries.some(e => e.summary.path)) return;
  requireOk(indexes.length === 1 && indexes[0] === 'state_5.sqlite', 'UNSUPPORTED_INDEX');
  requireOk(lstatSync(join(dir, 'runtime')).isDirectory(), 'MISSING_RUNTIME');
  const db = new DatabaseSync(join(home, indexes[0]));
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
    const update = db.prepare('UPDATE threads SET rollout_path=?, cwd=? WHERE id=?');
    const index = new Map();
    for (const {id, rollout_path, cwd} of db.prepare('SELECT id, rollout_path, cwd FROM threads').all()) {
      requireOk(!seen.has(id) && (!owners.has(id) || owners.get(id) === key), 'OWNER_MISMATCH');
      seen.add(id);
      const suffix = rolloutSuffix(from, rollout_path);
      checkSession(join(home, suffix), id);
      requireOk(cwd === join(from, 'runtime'), 'UNEXPECTED_CWD');
      const next = join(to, 'home', suffix);
      requireOk(update.run(next, join(to, 'runtime'), id).changes === 1, 'UPDATE_FAILED');
      index.set(id, next);
      counts.rollouts++;
    }
    for (const {id, summary} of entries) {
      // An archived thread may have moved from sessions into archived_sessions.
      // The verified worker index is authoritative for the new location.
      if (summary.path != null) {
        rolloutSuffix(from, summary.path);
        requireOk(index.has(id), 'MISSING_INDEX_ENTRY');
        summary.path = index.get(id);
        counts.summaries++;
      }
      if (summary.cwd === join(from, 'runtime')) summary.cwd = join(to, 'runtime');
    }
    requireOk(db.prepare('PRAGMA quick_check').get().quick_check === 'ok', 'INDEX_CHECK_FAILED');
    db.exec('COMMIT');
    requireOk(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy === 0, 'INDEX_BUSY');
  } finally { db.close(); }
}

export function restore({snapshot, original, output}) {
  requireOk([snapshot, original, output].every(p => p && isAbsolute(p) && resolve(p) === p), 'ABSOLUTE_PATHS_REQUIRED');
  requireOk(realpathSync(snapshot) === snapshot && realpathSync(dirname(output)) === dirname(output), 'UNSAFE_PATH');
  for (const base of [snapshot, original]) {
    const rel = relative(base, output);
    requireOk(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep), 'NESTED_OUTPUT');
  }
  // Exclusive parent ensures rename never replaces another restore or an existing profile.
  mkdirSync(output, {mode: 0o700});
  const pending = join(output, 'pending'), data = join(output, 'data');
  copyTree(snapshot, pending);
  const file = join(pending, 'gateway-state.json');
  const state = parseGatewayState(new TextDecoder('utf8', {fatal:true}).decode(readFileSync(file)));
  requireOk(state.workerLayout === 'per-user/v1', 'UNSUPPORTED_LAYOUT');
  const owners = new Map(), users = new Map(), seen = new Set();
  for (const [user, entries] of Object.entries(state.users)) {
    const key = createHash('sha256').update(user).digest('hex');
    users.set(key, entries);
    for (const {id} of entries) owners.set(id, key);
  }
  const counts = {workers:0, rollouts:0, summaries:0};
  for (const key of readdirSync(join(pending, 'workers'))) {
    requireOk(/^[a-f0-9]{64}$/.test(key), 'INVALID_WORKER');
    relocateWorker({dir:join(pending, 'workers', key), from:join(original, 'workers', key),
      to:join(data, 'workers', key), entries:users.get(key) ?? [], owners, key, seen, counts});
    users.delete(key);
    counts.workers++;
  }
  for (const entries of users.values()) requireOk(!entries.some(e => e.summary.path), 'MISSING_WORKER');
  writeGatewayState(file, state);
  renameSync(pending, data);
  return counts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const {values} = parseArgs({options:{snapshot:{type:'string'},original:{type:'string'},output:{type:'string'},help:{type:'boolean'}}});
    if (values.help) console.log('Offline: --snapshot <stopped copy> --original <original data root> --output <new directory>. Use absolute paths. Result: <output>/data');
    else console.log(JSON.stringify({ok:true, ...restore(values)}));
  } catch (error) {
    // Do not emit paths, contents, device identifiers or raw database diagnostics.
    const code = /^RESTORE_[A-Z_]+$/.test(error.message) ? error.message : error.code === 'EEXIST' ? 'OUTPUT_EXISTS' : 'RESTORE_FAILED';
    console.error(JSON.stringify({ok:false,code}));
    process.exitCode = 1;
  }
}
