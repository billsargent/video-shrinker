import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, initDb } from './db.js';

/**
 * Libraries: fully separate work sets, each with its own database (settings, files, history, duplicates, log)
 * and thumbnails. One is open at a time. "Main" is the original data/vr.db, left exactly where it was.
 */
export interface Library { id: string; name: string; created: number }
interface Registry { active: string; libraries: Library[] }

const REG = path.join(DATA_DIR, 'libraries.json');
const MAIN: Library = { id: 'main', name: 'Main', created: 0 };

function read(): Registry {
  try {
    const r = JSON.parse(fs.readFileSync(REG, 'utf8')) as Registry;
    if (!r.libraries.some((l) => l.id === 'main')) r.libraries.unshift(MAIN);
    return r;
  } catch { return { active: 'main', libraries: [MAIN] }; }
}
function write(r: Registry) {
  fs.writeFileSync(REG + '.tmp', JSON.stringify(r, null, 2));
  fs.renameSync(REG + '.tmp', REG); // atomic replace
}

export const libDirOf = (id: string) => (id === 'main' ? DATA_DIR : path.join(DATA_DIR, 'libraries', id));
export const libraryExists = (id: string) => read().libraries.some((l) => l.id === id) && fs.existsSync(path.join(libDirOf(id), 'vr.db'));
export function activeLibrary(): Library {
  const r = read();
  return r.libraries.find((l) => l.id === r.active) || MAIN;
}
export function setActive(id: string) { const r = read(); r.active = id; write(r); }

/** All libraries with a quick summary read straight from each database (read-only). */
export function listLibraries() {
  const r = read();
  return r.libraries.map((l) => {
    const file = path.join(libDirOf(l.id), 'vr.db');
    let counts: any = null;
    if (fs.existsSync(file)) {
      try {
        const d = new DatabaseSync(file, { readOnly: true });
        counts = d.prepare(`SELECT COUNT(*) files, SUM(status='done') done, SUM(status IN ('new','analyzing','analyzed','encoding')) todo,
          SUM(CASE WHEN status='done' THEN COALESCE(orig_size,0)-COALESCE(new_size,0) ELSE 0 END) saved FROM files`).get();
        d.close();
      } catch { counts = null; }
    }
    return { ...l, active: l.id === r.active, counts };
  });
}

/** Settings that only make sense for one library and are never copied into a new one. */
const LIBRARY_SPECIFIC = ['folders', 'profiles', 'moveDir'];

export function createLibrary(name: string, opts: { copySettingsFrom?: Record<string, any>; importDb?: string }) {
  name = name.trim() || 'Library';
  const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'lib'}-${randomUUID().slice(0, 6)}`;
  const dir = libDirOf(id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'vr.db');
  try {
    if (opts.importDb) {
      // Copy another install's database (plus its write-ahead log, so recent changes come along), then validate it.
      if (!fs.existsSync(opts.importDb)) throw new Error('file not found');
      fs.copyFileSync(opts.importDb, file);
      for (const ext of ['-wal', '-shm']) if (fs.existsSync(opts.importDb + ext)) fs.copyFileSync(opts.importDb + ext, file + ext);
      const d = new DatabaseSync(file);
      try {
        if (!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='files'").get()) throw new Error('not a Video Shrinker database');
        initDb(d); // bring an older install's schema up to date
        // Temp paths and running states from the other install mean nothing here.
        d.exec("UPDATE files SET tmp_path=NULL; UPDATE files SET status='new' WHERE status='analyzing'; UPDATE files SET status='analyzed' WHERE status='encoding'");
      } finally { d.close(); }
    } else {
      const d = new DatabaseSync(file);
      try {
        initDb(d);
        if (opts.copySettingsFrom) {
          const s = { ...opts.copySettingsFrom };
          for (const k of LIBRARY_SPECIFIC) delete s[k];
          delete s.profileName;
          d.prepare("INSERT INTO kv(k,v) VALUES('settings',?)").run(JSON.stringify(s));
        }
      } finally { d.close(); }
    }
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  const r = read();
  r.libraries.push({ id, name, created: Date.now() });
  write(r);
  return id;
}

export function renameLibrary(id: string, name: string) {
  const r = read();
  const l = r.libraries.find((x) => x.id === id);
  if (!l) throw new Error('unknown library');
  l.name = name.trim() || l.name;
  write(r);
}

/** Removes an inactive library's app data (database, thumbnails). Video files are never touched. */
export function deleteLibrary(id: string) {
  const r = read();
  if (id === 'main') throw new Error('The Main library cannot be deleted');
  if (id === r.active) throw new Error('Switch to another library before deleting this one');
  if (!r.libraries.some((l) => l.id === id)) throw new Error('unknown library');
  fs.rmSync(libDirOf(id), { recursive: true, force: true });
  r.libraries = r.libraries.filter((l) => l.id !== id);
  write(r);
}
