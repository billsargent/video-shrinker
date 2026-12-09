import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = path.resolve('data');
export const THUMB_DIR = path.join(DATA_DIR, 'thumbs');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');
for (const d of [THUMB_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'vr.db'));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS files(
  id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, size INTEGER, mtime INTEGER, seen INTEGER,
  status TEXT NOT NULL DEFAULT 'new',  -- new analyzing analyzed encoding done skipped failed
  decision TEXT, reason TEXT,
  codec TEXT, width INTEGER, height INTEGER, fps REAL, duration REAL, bitrate INTEGER, vbitrate INTEGER,
  acodec TEXT, pix_fmt TEXT,
  bpp REAL, pred_saving REAL, priority REAL,
  quality INTEGER, vmaf REAL, encoder TEXT,
  orig_size INTEGER, new_size INTEGER, tmp_path TEXT, error TEXT,
  qhash TEXT, hashes BLOB, hashed INTEGER DEFAULT 0, encoded_by_us INTEGER DEFAULT 0, updated INTEGER);
CREATE INDEX IF NOT EXISTS ix_status ON files(status, priority);
CREATE INDEX IF NOT EXISTS ix_hashed ON files(hashed);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, msg TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_log_ts ON log(ts);
CREATE TABLE IF NOT EXISTS dupes(grp INTEGER, file_id INTEGER, sim REAL, kind TEXT);
CREATE TABLE IF NOT EXISTS dupe_ignore(a INTEGER, b INTEGER, PRIMARY KEY(a,b)); -- pairs marked "not duplicates" (a<b)
`);

// migrations for columns added after the first release
const cols = new Set((db.prepare('PRAGMA table_info(files)').all() as any[]).map((c) => c.name));
for (const [c, t] of [['health', 'TEXT'], ['health_issue', 'TEXT'], ['fix', 'TEXT'], ['checked', 'INTEGER DEFAULT 0'], ['orig_path', 'TEXT'],
  ['done_at', 'INTEGER'], ['src_codec', 'TEXT'], ['abitrate', 'INTEGER'], ['achannels', 'INTEGER'], ['audio_lossless', 'INTEGER'],
  ['streams', 'TEXT'], ['audio_plan', 'TEXT'], ['track_notes', 'TEXT'],
  ['out_width', 'INTEGER'], ['out_height', 'INTEGER']]) // width/height stay those of the source (used for before/after compare)
  if (!cols.has(c)) db.exec(`ALTER TABLE files ADD COLUMN ${c} ${t}`);
db.exec('CREATE INDEX IF NOT EXISTS ix_checked ON files(checked)');

export type Row = Record<string, any>;
const norm = (v: any) => (v === undefined ? null : typeof v === 'boolean' ? +v : v);
export const q = {
  get: (sql: string, ...p: any[]) => db.prepare(sql).get(...p.map(norm)) as Row | undefined,
  all: (sql: string, ...p: any[]) => db.prepare(sql).all(...p.map(norm)) as Row[],
  run: (sql: string, ...p: any[]) => db.prepare(sql).run(...p.map(norm)),
};

export function update(id: number, f: Row) {
  const keys = Object.keys(f);
  if (!keys.length) return;
  q.run(`UPDATE files SET ${keys.map((k) => `${k}=?`).join(',')}, updated=? WHERE id=?`, ...keys.map((k) => f[k]), Date.now(), id);
}

export function tx(fn: () => void) {
  db.exec('BEGIN');
  try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}
