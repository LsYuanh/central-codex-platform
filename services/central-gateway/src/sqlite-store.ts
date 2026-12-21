// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Only the offline worker imports node:sqlite. The live v1 gateway never opens this file.
import { closeSync, lstatSync, openSync } from "node:fs";
import { backup, DatabaseSync, type StatementSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { parseGatewayState, validateGatewayState, type GatewayState, type GatewayStore, type ThreadEntry } from "./gateway-state.js";
import { ProjectCatalog, projectInput } from "./projects.js";

type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const SCHEMA = `
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, min_reader INTEGER NOT NULL, applied_at TEXT NOT NULL
) STRICT;
CREATE TABLE snapshot (
  id INTEGER PRIMARY KEY CHECK(id=1), root_json TEXT NOT NULL, has_projects INTEGER NOT NULL
) STRICT;
CREATE TABLE owners (user_id TEXT PRIMARY KEY, position INTEGER NOT NULL UNIQUE) STRICT;
CREATE TABLE projects (id TEXT PRIMARY KEY, position INTEGER NOT NULL UNIQUE, data TEXT NOT NULL) STRICT;
CREATE TABLE threads (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES owners(user_id), position INTEGER NOT NULL,
  archived INTEGER NOT NULL, updated_at INTEGER, extra TEXT NOT NULL, summary TEXT NOT NULL,
  has_messages INTEGER NOT NULL, has_outputs INTEGER NOT NULL, UNIQUE(user_id,position)
) STRICT;
CREATE INDEX thread_page ON threads(user_id,archived,updated_at DESC,id);
CREATE TABLE thread_bindings (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, data TEXT NOT NULL
) STRICT;
CREATE TABLE project_versions (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, data TEXT NOT NULL
) STRICT;
CREATE TABLE submissions (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, client_id TEXT NOT NULL,
  position INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(thread_id,client_id), UNIQUE(thread_id,position)
) STRICT;
CREATE INDEX submission_status ON submissions(status,thread_id);
CREATE TABLE artifacts (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, artifact_id TEXT NOT NULL,
  position INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread_id,artifact_id), UNIQUE(thread_id,position)
) STRICT;`;
const digest = createHash("sha256").update(SCHEMA).digest("hex");

function key(value: unknown): string {
  if (typeof value !== "string" || !value || value.includes("\0") || !value.isWellFormed()) {
    throw Error("STATE_KEY_INVALID");
  }
  return value;
}

function object(value: unknown): Row {
  const result: unknown = JSON.parse(String(value));
  if (!record(result)) throw Error("STATE_ROW_INVALID");
  return result;
}

function reserve(path: string) {
  // Never initialize over a live DB, backup, linked path or a stale journal.
  for (const suffix of ["-wal","-shm","-journal"]) {
    if (lstatSync(path + suffix, {throwIfNoEntry:false})) throw Error("STATE_SIDECAR_EXISTS");
  }
  closeSync(openSync(path, "wx", 0o600));
}

function validateThread(owner: string, entry: ThreadEntry) {
  const { id, summary } = entry;
  key(id);
  if (summary.id !== undefined && summary.id !== id) throw Error("STATE_SUMMARY_ID_MISMATCH");
  const binding = summary.remoteWorkspace;
  if (binding !== undefined && (!record(binding) || binding.userId !== owner ||
    !key(binding.deviceId) || !key(binding.deviceKey) ||
    (summary.deviceId !== undefined && binding.deviceId !== summary.deviceId) ||
    (summary.deviceKey !== undefined && binding.deviceKey !== summary.deviceKey))) throw Error("STATE_BINDING_MISMATCH");
  if (summary.clientProject !== undefined) {
    const project = summary.clientProject;
    projectInput(project);
    if (!record(project) || !key(project.id) || !Number.isSafeInteger(project.revision) ||
      Number(project.revision) < 1) throw Error("STATE_PROJECT_REVISION_INVALID");
  }
  for (const field of ["attachmentSubmissions","outputs"]) {
    const list = summary[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw Error("STATE_ARRAY_INVALID");
    const seen = new Set<string>();
    for (const row of list) {
      if (!record(row)) throw Error("STATE_CHILD_INVALID");
      const child = key(field === "outputs" ? row.id : row.clientMessageId);
      if (seen.has(child)) throw Error("STATE_DUPLICATE_CHILD");
      seen.add(child);
      if (row.threadId !== undefined && row.threadId !== id) throw Error("STATE_CHILD_MISMATCH");
      if (field === "attachmentSubmissions") key(row.status);
    }
  }
}

/** Single writer on a private local disk. Never hold a transaction across I/O to another service. */
export class SqliteGatewayStore implements GatewayStore {
  private statements = new Map<string,StatementSync>();
  private constructor(private readonly db: DatabaseSync) {}

  static open(path: string, mode: "create" | "reopen") {
    if (mode === "create") reserve(path);
    else if (!lstatSync(path).isFile()) throw Error("STATE_NOT_REGULAR_FILE");
    const db = new DatabaseSync(path, {enableForeignKeyConstraints:true, enableDoubleQuotedStringLiterals:false});
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000");
      if (mode === "create") {
        if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") throw Error("STATE_WAL_UNAVAILABLE");
        db.exec("BEGIN IMMEDIATE");
        db.exec(SCHEMA);
        db.prepare("INSERT INTO schema_migrations VALUES (1,?,1,?)").run(digest,new Date().toISOString());
        db.exec("PRAGMA user_version=1; COMMIT");
      }
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      const schema = db.prepare("SELECT version, checksum, min_reader FROM schema_migrations ORDER BY version DESC LIMIT 1").get();
      if (version !== 1 || schema?.version !== 1 || schema.checksum !== digest || schema.min_reader !== 1 ||
          db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") throw Error("STATE_SCHEMA_INCOMPATIBLE");
      db.exec("PRAGMA synchronous=FULL");
      return new SqliteGatewayStore(db);
    } catch (e) {
      db.close();
      throw e;
    }
  }

  private sql(query: string) {
    let statement = this.statements.get(query);
    if (!statement) {
      statement = this.db.prepare(query);
      this.statements.set(query, statement);
    }
    return statement;
  }

  private transaction<T>(mode: "BEGIN" | "BEGIN IMMEDIATE", action: () => T) {
    this.db.exec(mode);
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  replace(state: GatewayState) {
    const { users, version, projects, ...extras } = parseGatewayState(JSON.stringify(state));
    const catalog = new ProjectCatalog(projects);
    this.transaction("BEGIN IMMEDIATE", () => {
      this.db.exec("DELETE FROM threads; DELETE FROM owners; DELETE FROM projects; DELETE FROM snapshot");
      this.sql("INSERT INTO snapshot VALUES (1,?,?)").run(JSON.stringify(extras), Number(projects !== undefined));
      catalog.snapshot().forEach((project,i) => {
        this.sql("INSERT INTO projects VALUES (?,?,?)").run(key(project.id), i, JSON.stringify(project));
      });
      Object.entries(users).forEach(([userId,entries],i) => {
        this.sql("INSERT INTO owners VALUES (?,?)").run(key(userId),i);
        entries.forEach((entry,j) => this.insertThread(userId,entry,j));
      });
    });
  }

  private insertThread(userId: string, entry: ThreadEntry, position: number) {
    validateThread(userId,entry);
    const {id,summary,...extras} = entry;
    const {attachmentSubmissions,outputs,remoteWorkspace,clientProject,...metadata} = summary;
    const updated = Number.isSafeInteger(metadata.updatedAt) ? Number(metadata.updatedAt) : null;
    const archived = metadata.isArchived === true || typeof metadata.archivedAt === "string";
    this.sql("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)").run(id,userId,position,Number(archived),
      updated,JSON.stringify(extras),JSON.stringify(metadata),Number(attachmentSubmissions !== undefined),Number(outputs !== undefined));
    if (remoteWorkspace) this.sql("INSERT INTO thread_bindings VALUES (?,?)").run(id,JSON.stringify(remoteWorkspace));
    if (clientProject) this.sql("INSERT INTO project_versions VALUES (?,?)").run(id,JSON.stringify(clientProject));
    if (Array.isArray(attachmentSubmissions)) attachmentSubmissions.forEach((item,i) => {
      this.sql("INSERT INTO submissions VALUES (?,?,?,?,?)").run(id,key(item.clientMessageId),i,key(item.status),JSON.stringify(item));
    });
    if (Array.isArray(outputs)) outputs.forEach((item,i) => {
      this.sql("INSERT INTO artifacts VALUES (?,?,?,?)").run(id,key(item.id),i,JSON.stringify(item));
    });
  }

  putThread(userId: string, entry: ThreadEntry) {
    this.transaction("BEGIN IMMEDIATE", () => {
      const old = this.sql("DELETE FROM threads WHERE user_id=? AND id=? RETURNING position").get(key(userId),key(entry.id));
      if (!old) throw Error("GATEWAY_THREAD_NOT_OWNED");
      this.insertThread(userId,entry,Number(old.position));
    });
  }

  private decodeThread(row: Row): ThreadEntry {
    const id = key(row.id);
    const summary = object(row.summary);
    if (row.binding !== null) summary.remoteWorkspace = object(row.binding);
    if (row.project !== null) summary.clientProject = object(row.project);
    if (row.has_messages) summary.attachmentSubmissions =
      this.sql("SELECT data FROM submissions WHERE thread_id=? ORDER BY position").all(id).map(v=>object(v.data));
    if (row.has_outputs) summary.outputs =
      this.sql("SELECT data FROM artifacts WHERE thread_id=? ORDER BY position").all(id).map(v=>object(v.data));
    const entry = { ...object(row.extra), id, summary };
    validateThread(key(row.user_id), entry);
    return entry;
  }

  private readonly selectThread = `SELECT t.*, b.data binding, p.data project
    FROM threads t LEFT JOIN thread_bindings b ON b.thread_id=t.id
    LEFT JOIN project_versions p ON p.thread_id=t.id`;

  readThread(userId: string, id: string) {
    return this.transaction("BEGIN", () => {
      const row = this.sql(this.selectThread + " WHERE t.user_id=? AND t.id=?").get(key(userId),key(id));
      return row ? this.decodeThread(row) : undefined;
    });
  }

  read(): GatewayState {
    return this.transaction("BEGIN", () => {
      const snapshot = this.sql("SELECT * FROM snapshot WHERE id=1").get();
      if (!snapshot) throw Error("STATE_IMPORT_INCOMPLETE");
      const root = object(snapshot.root_json);
      if (snapshot.has_projects) root.projects = this.sql("SELECT data FROM projects ORDER BY position").all().map(row=>object(row.data));
      const users = Object.create(null) as GatewayState["users"];
      for (const row of this.sql("SELECT user_id FROM owners ORDER BY position").iterate()) users[key(row.user_id)] = [];
      for (const row of this.sql(this.selectThread + " ORDER BY t.user_id, t.position").iterate()) {
        users[key(row.user_id)]!.push(this.decodeThread(row));
      }
      return validateGatewayState({ ...root,version:1,users:{...users} });
    });
  }

  check() {
    if (this.sql("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
        this.sql("PRAGMA foreign_key_check").get()) throw Error("STATE_INTEGRITY_CHECK_FAILED");
  }

  async backupTo(path: string) {
    reserve(path);
    await backup(this.db,path);
  }

  close() {
    this.statements.clear();
    this.db.close();
  }
}
