import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { db, q, update, tx, TMP_DIR, Row } from './db.js';
import { getSettings, Settings } from './settings.js';
import { probe, quickHash, frameHashes, run, killAll, encodeArgs, BIN } from './ff.js';
import { score } from './scorer.js';
import { sample } from './sampler.js';
import { dispose } from './dispose.js';
import { buildDupes } from './dupes.js';

export interface Job { id: number; name: string; stage: string; pct: number; speed: string; started: number }
export const state = {
  paused: true, scanning: 0, lowDisk: false, gen: 0, encRate: 0, dupesDirty: false, buildingDupes: false,
  jobs: new Map<number, Job>(), log: [] as string[],
};
const busy = new Set<number>();
let aActive = 0, eActive = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const fmtB = (b: number) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(0) + ' MB');
const errMsg = (e: any) => String(e?.message || e).slice(0, 500);

export function log(m: string) {
  const line = `${new Date().toLocaleTimeString()}  ${m}`;
  state.log.push(line);
  if (state.log.length > 300) state.log.splice(0, 100);
  console.log(line);
}

async function cleanupTmp() {
  for (const f of fs.readdirSync(TMP_DIR)) fs.rmSync(path.join(TMP_DIR, f), { force: true });
  for (const r of q.all('SELECT id,path,tmp_path FROM files WHERE tmp_path IS NOT NULL')) {
    const bak = r.path + '.vrbak';
    if (!fs.existsSync(r.path) && fs.existsSync(bak)) { await fsp.rename(bak, r.path).catch(() => {}); log(`Restored original from backup: ${r.path}`); }
    await fsp.rm(r.tmp_path, { force: true }).catch(() => {});
    update(r.id, { tmp_path: null });
  }
}
function resetRunning() {
  q.run("UPDATE files SET status='new' WHERE status='analyzing'");
  q.run("UPDATE files SET status='analyzed' WHERE status='encoding'");
  q.run('UPDATE files SET hashed=0 WHERE hashed=2'); // fingerprinting interrupted
}

/** Re-run analysis for automatically skipped files (e.g. after changing settings or a scoring fix). */
export function requeueSkipped() {
  return q.run(`UPDATE files SET status='new', reason=NULL, vmaf=NULL WHERE status='skipped' AND encoded_by_us=0 AND COALESCE(reason,'')<>'skipped manually'`).changes;
}

export async function recover() { resetRunning(); await cleanupTmp(); }

export async function stopNow() {
  state.paused = true;
  state.gen++;
  killAll();
  await sleep(1500);
  await cleanupTmp();
  resetRunning();
  log('Stopped – running jobs cancelled and returned to the queue');
}

function inSchedule(s: Settings) {
  if (!s.scheduleOn) return true;
  const h = new Date().getHours();
  return s.scheduleStart <= s.scheduleEnd ? h >= s.scheduleStart && h < s.scheduleEnd : h >= s.scheduleStart || h < s.scheduleEnd;
}
function freeGB(dir: string) {
  try { const st = fs.statfsSync(dir); return (st.bavail * st.bsize) / 1e9; } catch { return Infinity; }
}
const busyList = () => [...busy].join(',') || '-1';

export function tick() {
  const s = getSettings();
  if (state.paused || !inSchedule(s)) return;
  while (aActive < s.analyzeConcurrency) {
    let r = q.get(`SELECT * FROM files WHERE status='new' LIMIT 1`);
    if (r) { update(r.id, { status: 'analyzing' }); start('a', r, analyze); continue; }
    if (s.dupes) {
      r = q.get(`SELECT * FROM files WHERE hashed=0 AND status IN ('analyzed','done','skipped') AND id NOT IN (${busyList()}) LIMIT 1`);
      if (r) { update(r.id, { hashed: 2 }); start('a', r, hashJob); continue; } // 2 = in progress
    }
    break;
  }
  if (aActive === 0 && state.dupesDirty && !state.buildingDupes) {
    state.buildingDupes = true;
    setImmediate(() => {
      try { const t = Date.now(); const n = buildDupes(); log(`Duplicate scan: ${n} groups (${((Date.now() - t) / 1000).toFixed(1)}s)`); }
      catch (e) { log('Duplicate scan failed: ' + errMsg(e)); }
      state.dupesDirty = false; state.buildingDupes = false;
    });
  }
  if (s.waitForAnalysis && q.get(`SELECT 1 FROM files WHERE status IN ('new','analyzing') LIMIT 1`)) return;
  while (eActive < s.encodeConcurrency) {
    const r = q.get(`SELECT * FROM files WHERE status='analyzed' AND decision IN ('encode','sample') AND id NOT IN (${busyList()}) ORDER BY priority DESC LIMIT 1`);
    if (!r) break;
    const need = s.minFreeGB + r.size / 1e9;
    if (freeGB(path.dirname(r.path)) < need) {
      if (!state.lowDisk) log(`Low disk space near ${path.dirname(r.path)} – encoding held`);
      state.lowDisk = true;
      break;
    }
    state.lowDisk = false;
    update(r.id, { status: 'encoding' });
    start('e', r, encodeJob);
  }
}

function start(kind: 'a' | 'e', r: Row, fn: (r: Row, alive: () => boolean) => Promise<void>) {
  const g = state.gen;
  busy.add(r.id);
  kind === 'a' ? aActive++ : eActive++;
  fn(r, () => g === state.gen)
    .catch((e) => log('Unexpected: ' + errMsg(e)))
    .finally(() => { busy.delete(r.id); kind === 'a' ? aActive-- : eActive--; state.jobs.delete(r.id); });
}

async function analyze(r: Row, alive: () => boolean) {
  const s = getSettings();
  try {
    const st = await fsp.stat(r.path);
    const p = await probe(r.path);
    const qh = await quickHash(r.path, st.size);
    const sc = score(p, st.size, s, !!r.encoded_by_us);
    if (!alive()) return;
    update(r.id, { ...p, size: st.size, qhash: qh, bpp: sc.bpp, pred_saving: sc.pred, priority: sc.priority, decision: sc.decision, reason: sc.reason, error: null,
      status: sc.decision === 'skip' ? 'skipped' : 'analyzed' });
  } catch (e) {
    if (alive()) update(r.id, { status: 'failed', decision: 'skip', error: errMsg(e) });
  }
}

async function hashJob(r: Row, alive: () => boolean) {
  try {
    const h = await frameHashes(r.path);
    if (alive()) { update(r.id, { hashes: h, hashed: 1 }); state.dupesDirty = true; }
  } catch (e) {
    if (alive()) update(r.id, { hashed: -1, error: errMsg(e) });
  }
  if (!alive()) update(r.id, { hashed: 0 });
}

async function doEncode(r: Row, enc: any, qv: number, tmp: string, container: 'mkv' | 'mp4', subs: boolean, job: Job) {
  let buf = '';
  const res = await run(BIN.ffmpeg, encodeArgs({ enc, q: qv, src: r.path, out: tmp, container, acodec: r.acodec, subs, width: r.width, height: r.height, progress: true }), {
    onStdout: (b) => {
      buf += b.toString();
      const lines = buf.split('\n');
      buf = lines.pop()!;
      for (const l of lines) {
        const [k, v] = l.split('=');
        if (k === 'out_time_us' && r.duration) job.pct = Math.min(100, (+v / 1e6 / r.duration) * 100) || job.pct;
        else if (k === 'speed') job.speed = v.trim();
      }
    },
  });
  return { ok: res.code === 0, err: res.stderr.trim().split('\n').slice(-3).join(' ') };
}

async function finalize(orig: string, tmp: string, ext: string, s: Settings) {
  const st = await fsp.stat(orig);
  const dir = path.dirname(orig), base = path.basename(orig, path.extname(orig));
  let target = path.join(dir, base + ext);
  const same = target.toLowerCase() === orig.toLowerCase();
  if (!same) for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${base} (${i})${ext}`);
  if (s.originals === 'replace') {
    // Never delete the original before the new file is in place: park it as a backup first.
    const bak = orig + '.vrbak';
    await fsp.rename(orig, bak);
    try { await fsp.rename(tmp, target); } catch (e) { await fsp.rename(bak, orig).catch(() => {}); throw e; }
    await fsp.unlink(bak);
  } else {
    await dispose(orig, s.originals, s);
    await fsp.rename(tmp, target);
  }
  await fsp.utimes(target, st.atime, st.mtime).catch(() => {});
  return { target, mtime: Math.floor(st.mtimeMs) };
}

async function encodeJob(r: Row, alive: () => boolean) {
  const s = getSettings();
  const job: Job = { id: r.id, name: path.basename(r.path), stage: 'starting', pct: 0, speed: '', started: Date.now() };
  state.jobs.set(r.id, job);
  try {
    let enc = s.encoder, qv = s.quality[enc], vm: number | null = null;
    if (r.decision === 'sample' && s.useSampling) {
      job.stage = 'sampling';
      const res = await sample(r, s, (m) => (job.stage = m));
      if (!alive()) return;
      if (!res.ok) { update(r.id, { status: 'skipped', reason: res.reason, vmaf: res.vmaf }); log(`Skip ${job.name}: ${res.reason}`); return; }
      enc = res.encoder; qv = res.q; vm = res.vmaf;
    }
    const ext = '.' + s.container;
    const tmp = path.join(path.dirname(r.path), `${path.basename(r.path, path.extname(r.path))}.vrtmp${ext}`);
    update(r.id, { tmp_path: tmp });
    job.stage = `encoding ${enc} q${qv}`;
    let res = await doEncode(r, enc, qv, tmp, s.container, true, job);
    if (!res.ok && s.container === 'mkv' && alive()) { job.stage += ' (no subs)'; res = await doEncode(r, enc, qv, tmp, 'mkv', false, job); }
    if (!alive()) return;
    if (!res.ok) throw new Error(res.err || 'ffmpeg failed');

    job.stage = 'verifying';
    const newSize = (await fsp.stat(tmp)).size;
    const p2 = await probe(tmp);
    if (Math.abs(p2.duration - r.duration) > Math.max(2, r.duration * 0.01)) throw new Error(`duration mismatch: ${p2.duration.toFixed(1)}s vs ${r.duration.toFixed(1)}s`);
    const saving = 1 - newSize / r.size;
    if (saving < s.minSaving) {
      await fsp.rm(tmp, { force: true });
      update(r.id, { status: 'skipped', tmp_path: null, new_size: newSize, reason: `only ${(saving * 100).toFixed(1)}% smaller after encode` });
      log(`Skip ${job.name}: only ${(saving * 100).toFixed(1)}% smaller`);
      return;
    }
    job.stage = 'finalizing';
    const { target, mtime } = await finalize(r.path, tmp, ext, s);
    const qh = await quickHash(target, newSize).catch(() => null);
    tx(() => {
      q.run('DELETE FROM files WHERE path=? AND id<>?', target, r.id);
      update(r.id, { status: 'done', path: target, mtime, orig_size: r.size, size: newSize, new_size: newSize, tmp_path: null, quality: qv, encoder: enc, vmaf: vm,
        encoded_by_us: 1, codec: p2.codec, bitrate: p2.bitrate, vbitrate: p2.vbitrate, qhash: qh, error: null });
    });
    const sp = r.duration / ((Date.now() - job.started) / 1000);
    state.encRate = state.encRate ? state.encRate * 0.8 + sp * 0.2 : sp;
    log(`Done ${job.name}: ${fmtB(r.size)} → ${fmtB(newSize)} (−${(saving * 100).toFixed(0)}%)`);
  } catch (e) {
    if (!alive()) return;
    const t = q.get('SELECT tmp_path FROM files WHERE id=?', r.id)?.tmp_path;
    if (t) await fsp.rm(t, { force: true }).catch(() => {});
    update(r.id, { status: 'failed', tmp_path: null, error: errMsg(e) });
    log(`Failed ${job.name}: ${errMsg(e)}`);
  }
}

export async function scan(folders: string[]) {
  const s = getSettings();
  const exts = new Set(s.extensions.map((e) => '.' + e.toLowerCase().replace(/^\./, '')));
  const skipDir = s.moveDir ? path.resolve(s.moveDir).toLowerCase() : '';
  const scanId = Date.now();
  const ins = db.prepare(`INSERT INTO files(path,size,mtime,seen,updated) VALUES(?,?,?,?,?)
    ON CONFLICT(path) DO UPDATE SET seen=excluded.seen,
      status=CASE WHEN files.size=excluded.size AND files.mtime=excluded.mtime THEN files.status ELSE 'new' END,
      hashed=CASE WHEN files.size=excluded.size AND files.mtime=excluded.mtime THEN files.hashed ELSE 0 END,
      size=excluded.size, mtime=excluded.mtime`);
  let batch: any[][] = [], found = 0;
  const flush = () => { const b = batch; batch = []; tx(() => { for (const x of b) ins.run(...x); }); };
  async function walk(d: string) {
    if (skipDir && d.toLowerCase() === skipDir) return;
    let ents: fs.Dirent[];
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { log(`Cannot read ${d}`); return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!e.name.startsWith('$') && e.name !== 'System Volume Information') await walk(p); }
      else if (e.isFile() && exts.has(path.extname(e.name).toLowerCase()) && !e.name.includes('.vrtmp.')) {
        try { const st = await fsp.stat(p); batch.push([p, st.size, Math.floor(st.mtimeMs), scanId, Date.now()]); found++; if (batch.length >= 500) flush(); } catch {}
      }
    }
  }
  state.scanning++;
  try {
    for (const f of folders) {
      const root = path.resolve(f);
      log(`Scanning ${root}…`);
      await walk(root);
      flush();
      const gone = q.run(`DELETE FROM files WHERE substr(lower(path),1,?)=? AND (seen IS NULL OR seen<>?) AND status NOT IN ('encoding','analyzing')`, root.length, root.toLowerCase(), scanId);
      if (gone.changes) log(`Removed ${gone.changes} entries for files no longer on disk`);
    }
    log(`Scan complete: ${found} videos found`);
  } finally { state.scanning--; }
}

export function snapshot() {
  const s = getSettings();
  const groups = q.all(`SELECT status, COUNT(*) n, SUM(size) bytes, SUM(COALESCE(orig_size,0)-COALESCE(new_size,0)) saved,
    SUM(size*COALESCE(pred_saving,0)) pred, SUM(duration) dur FROM files GROUP BY status`);
  const toHash = s.dupes ? (q.get(`SELECT COUNT(*) n FROM files WHERE hashed=0 AND status<>'failed'`)?.n ?? 0) : 0;
  const queuedDur = groups.filter((g) => g.status === 'analyzed' || g.status === 'encoding').reduce((a, g) => a + (g.dur || 0), 0);
  return {
    paused: state.paused, scanning: state.scanning > 0, lowDisk: state.lowDisk, inSchedule: inSchedule(s), buildingDupes: state.buildingDupes,
    jobs: [...state.jobs.values()], log: state.log.slice(-60), groups, toHash, encRate: state.encRate,
    eta: state.encRate ? queuedDur / (state.encRate * s.encodeConcurrency) : null,
  };
}
