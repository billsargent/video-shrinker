import fs from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { db, q, update, tx, TMP_DIR, thumbDir, DATA_DIR, openLibrary, Row } from './db.js';
import { libDirOf, setActive, activeLibrary } from './libraries.js';
import { getSettings, settingsFor, resetSettingsCache, audioTarget, scratchDir, Settings } from './settings.js';
import { applyBin, probe, quickHash, frameHashes, run, killAll, encodeArgs, remuxArgs, tailCheck, deepCheck, lengthProblem, progressParser, audioNeedsReencode, BIN, EncOpts } from './ff.js';
import { score } from './scorer.js';
import { sample } from './sampler.js';
import { dispose } from './dispose.js';
import { planAudio, trackArgs, type Streams, type APlan } from './tracks.js';
import { buildDupes } from './dupes.js';

export type Phase = 'analyze' | 'hash' | 'check' | 'encode' | 'repair';
export const PHASES: Phase[] = ['analyze', 'hash', 'check', 'encode', 'repair'];
export interface Job { id: number; kind: Phase; name: string; stage: string; pct: number; speed: string; started: number }
export const state = {
  run: { analyze: false, hash: false, check: false, encode: false, repair: false } as Record<Phase, boolean>,
  scanning: 0, scanFound: 0, lowDisk: false, gen: 0, encRate: 0, dupesDirty: false, buildingDupes: false, stopping: false, shuttingDown: false, switching: false,
  dupeProgress: null as null | { stage: string; pct: number; started: number },
  checkQueue: new Set<number>(), // single-file health checks requested from the Health tab
  jobs: new Map<number, Job>(), log: [] as string[],
};

/** Rebuild duplicate groups in the background with progress; returns false if a rebuild is already running. */
export function startDupeRebuild(why: 'auto' | 'manual') {
  if (state.buildingDupes) return false;
  state.buildingDupes = true;
  state.dupesDirty = false;
  const t = Date.now();
  state.dupeProgress = { stage: 'Starting', pct: 0, started: t };
  if (why === 'manual') log('Rebuilding duplicate groups…');
  const g = state.gen, alive = () => g === state.gen; // a library switch bumps gen
  new Promise((r) => setImmediate(r)) // return to the caller first; loading fingerprints takes a moment
    .then(() => buildDupes((stage, pct) => { state.dupeProgress = { stage, pct, started: t }; }, alive))
    .then((n) => log(`Duplicate scan: ${n} groups (${((Date.now() - t) / 1000).toFixed(1)}s)`))
    .catch((e) => { if (alive()) log('Duplicate scan failed: ' + errMsg(e)); })
    .finally(() => { state.buildingDupes = false; state.dupeProgress = null; });
  return true;
}
const busy = new Set<number>();
let aActive = 0, eActive = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const fmtB = (b: number) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(0) + ' MB');
const errMsg = (e: any) => String(e?.message || e).slice(0, 500);

const LOG_DAYS = 90;
const logLine = (ts: number, m: string) => `${new Date(ts).toLocaleTimeString()}  ${m}`;
export function log(m: string) {
  const ts = Date.now();
  try { q.run('INSERT INTO log(ts,msg) VALUES(?,?)', ts, m); } catch { /* never let logging break a job */ }
  const line = logLine(ts, m);
  state.log.push(line);
  if (state.log.length > 300) state.log.splice(0, 100);
  console.log(line);
}

async function cleanupTmp() {
  // Temp encodes/test clips, plus transcripts from language checks that were killed while Windows still held the file.
  const whisperDir = path.join(DATA_DIR, 'whisper');
  for (const d of new Set([TMP_DIR, scratchDir(), whisperDir])) {
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) try { fs.rmSync(path.join(d, f), { force: true }); } catch { /* still locked – next cleanup */ }
  }
  for (const r of q.all('SELECT id,path,tmp_path FROM files WHERE tmp_path IS NOT NULL')) {
    const bak = r.path + '.vrbak';
    if (!fs.existsSync(r.path) && fs.existsSync(bak)) { await fsp.rename(bak, r.path).catch(() => {}); log(`Restored original from backup: ${r.path}`); }
    else if (!fs.existsSync(r.path) && r.tmp_path.endsWith('.vrnew') && fs.existsSync(r.tmp_path)) {
      // Crashed after the original was disposed but before the final rename: the finished encode is the only copy – promote it.
      const fin = r.tmp_path.slice(0, -6);
      await fsp.rename(r.tmp_path, fin).catch(() => {});
      update(r.id, { tmp_path: null, status: 'new', path: fin, encoded_by_us: 1 });
      log(`Recovered finished encode: ${fin}`);
      continue;
    }
    await fsp.rm(r.tmp_path, { force: true }).catch(() => {});
    update(r.id, { tmp_path: null });
  }
}
function resetRunning() {
  q.run("UPDATE files SET status='new' WHERE status='analyzing'");
  q.run("UPDATE files SET status='analyzed' WHERE status='encoding'");
  q.run('UPDATE files SET hashed=0 WHERE hashed=2');
  q.run('UPDATE files SET checked=0 WHERE checked=2');
}

/** Close the current library and open another; its queue, settings, log and history pick up where they left off. */
export async function switchLibrary(id: string) {
  if (state.switching) throw new Error('A library switch is already in progress');
  if (state.scanning) throw new Error('Wait for "Load files" to finish first');
  state.switching = true;
  try {
    await stopNow(); // cancels jobs (gen++), removes temp files, re-queues interrupted files, turns steps off
    for (let i = 0; i < 100 && (state.jobs.size || state.buildingDupes); i++) await sleep(100); // let cancelled work unwind
    openLibrary(libDirOf(id));
    resetSettingsCache();
    applyBin(getSettings());
    Object.assign(state, { encRate: 0, dupesDirty: false, lowDisk: false, scanFound: 0, dupeProgress: null });
    state.checkQueue.clear();
    setActive(id);
    await recover();
    log(`Opened library "${activeLibrary().name}"`);
    backfillOutputSize().catch((e) => log('Output size backfill failed: ' + errMsg(e)));
  } finally { state.switching = false; }
}

export async function recover() {
  // Keep LOG_DAYS of history in the database; the dashboard shows the latest lines, reloaded across restarts.
  q.run('DELETE FROM log WHERE ts < ?', Date.now() - LOG_DAYS * 86400_000);
  state.log = q.all('SELECT ts, msg FROM (SELECT * FROM log ORDER BY id DESC LIMIT 300) ORDER BY id').map((r) => logLine(r.ts, r.msg));
  resetRunning(); await cleanupTmp(); pruneThumbs();
}

/** Drop cached thumbnails whose file is gone or has changed (an encode changes the size, which is part of the key). */
function pruneThumbs() {
  const keep = new Set(q.all('SELECT id, size FROM files').map((r) => `${r.id}_${r.size}.jpg`));
  let n = 0;
  for (const f of fs.readdirSync(thumbDir())) if (!keep.has(f)) { fs.rmSync(path.join(thumbDir(), f), { force: true }); n++; }
  if (n) log(`Removed ${n} outdated thumbnail(s)`);
}

export async function stopNow(keepPhases = false) {
  if (!keepPhases) for (const p of PHASES) state.run[p] = false;
  state.gen++;
  killAll();
  await sleep(1500);
  await cleanupTmp();
  resetRunning();
  log(keepPhases ? 'Schedule window ended – running jobs cancelled, will resume next window' : 'Stopped – running jobs cancelled and returned to the queue');
}

export function setPhase(phase: Phase | 'all', on: boolean) {
  for (const p of phase === 'all' ? PHASES : [phase]) state.run[p] = on;
  log(`${on ? 'Started' : 'Paused'} ${phase === 'all' ? 'all steps' : phase}${on ? '' : ' (running jobs will finish)'}`);
}

/** Re-run analysis for automatically skipped files (e.g. after changing settings or a scoring fix). */
export function requeueSkipped() {
  return q.run(`UPDATE files SET status='new', reason=NULL, vmaf=NULL WHERE status='skipped' AND encoded_by_us=0 AND COALESCE(reason,'') NOT IN ('skipped manually','ignored problem')`).changes;
}

export function inSchedule(s: Settings) {
  if (!s.scheduleOn) return true;
  const h = new Date().getHours();
  if (s.scheduleStart === s.scheduleEnd) return true; // same hour = no restriction
  return s.scheduleStart < s.scheduleEnd ? h >= s.scheduleStart && h < s.scheduleEnd : h >= s.scheduleStart || h < s.scheduleEnd;
}
function freeGB(dir: string) {
  try { const st = fs.statfsSync(dir); return (st.bavail * st.bsize) / 1e9; } catch { return Infinity; }
}
const busyList = () => [...busy].join(',') || '-1';
const READY = `status IN ('analyzed','done','skipped')`;

export function tick() {
  if (state.shuttingDown || state.switching) return; // don't start anything new while exiting or switching library
  const s = getSettings();
  if (!inSchedule(s)) {
    if (s.scheduleHardStop && state.jobs.size && !state.stopping) { state.stopping = true; stopNow(true).finally(() => (state.stopping = false)); }
    return;
  }
  // Light workers (analysis, fingerprints, health checks) share the analysis slots.
  while (aActive < s.analyzeConcurrency) {
    let r: Row | undefined;
    if (state.run.analyze && (r = q.get(`SELECT * FROM files WHERE status='new' LIMIT 1`))) { update(r.id, { status: 'analyzing' }); start('analyze', r, analyze); continue; }
    if (state.run.hash && s.dupes && (r = q.get(`SELECT * FROM files WHERE hashed=0 AND ${READY} AND id NOT IN (${busyList()}) LIMIT 1`))) { update(r.id, { hashed: 2 }); start('hash', r, hashJob); continue; }
    // Health checks asked for one file at a time run even when the Health check step is off, using the same slots.
    if (state.checkQueue.size) {
      const id = state.checkQueue.values().next().value as number;
      state.checkQueue.delete(id);
      r = q.get('SELECT * FROM files WHERE id=?', id);
      if (r && !busy.has(id) && !['analyzing', 'encoding'].includes(r.status)) { update(id, { checked: 2 }); start('check', r, checkJob); }
      continue;
    }
    if (state.run.check && (r = q.get(`SELECT * FROM files WHERE checked=0 AND ${READY} AND id NOT IN (${busyList()}) LIMIT 1`))) { update(r.id, { checked: 2 }); start('check', r, checkJob); continue; }
    break;
  }
  if (aActive === 0 && state.dupesDirty && !state.buildingDupes) startDupeRebuild('auto');
  // Heavy workers (encode / repair).
  while (eActive < s.encodeConcurrency) {
    const dec = state.run.encode ? `('encode','sample','audio','repair')` : state.run.repair ? `('repair')` : null;
    if (!dec) break;
    const r = q.get(`SELECT * FROM files WHERE status='analyzed' AND decision IN ${dec} AND id NOT IN (${busyList()}) ORDER BY (decision='repair') DESC, priority DESC LIMIT 1`);
    if (!r) break;
    const need = s.minFreeGB + (r.size || 0) / 1e9;
    if (freeGB(path.dirname(r.path)) < need || (s.encodeInScratch && freeGB(scratchDir()) < need)) {
      if (!state.lowDisk) log(`Low disk space near ${path.dirname(r.path)} – encoding held`);
      state.lowDisk = true;
      break;
    }
    state.lowDisk = false;
    update(r.id, { status: 'encoding' });
    start(r.decision === 'repair' ? 'repair' : 'encode', r, r.decision === 'repair' ? repairJob : encodeJob);
  }
  if (state.run.repair && eActive === 0 && !q.get(`SELECT 1 FROM files WHERE status='analyzed' AND decision='repair' LIMIT 1`)) state.run.repair = false;
}

function start(kind: Phase, r: Row, fn: (r: Row, alive: () => boolean, job: Job) => Promise<void>) {
  const g = state.gen;
  const job: Job = { id: r.id, kind, name: path.basename(r.path), stage: kind, pct: 0, speed: '', started: Date.now() };
  busy.add(r.id);
  state.jobs.set(r.id, job);
  kind === 'encode' || kind === 'repair' ? eActive++ : aActive++;
  fn(r, () => g === state.gen, job)
    .catch((e) => log('Unexpected: ' + errMsg(e)))
    .finally(() => { busy.delete(r.id); kind === 'encode' || kind === 'repair' ? eActive-- : aActive--; state.jobs.delete(r.id); });
}

function markBroken(r: Row, health: 'broken' | 'junk', issue: string, fix: 'remux' | 'reencode' | 'audio' | 'none', extra: Row = {}) {
  update(r.id, { ...extra, status: 'broken', health, health_issue: issue, fix, decision: null, reason: issue });
  log(`Problem: ${path.basename(r.path)} – ${issue}`);
}

async function analyze(r: Row, alive: () => boolean, job: Job) {
  const s = settingsFor(r.path); // folder profile applies
  try {
    job.stage = 'reading';
    const st = await fsp.stat(r.path);
    if (st.size === 0) return void (alive() && markBroken(r, 'junk', 'empty file (0 bytes)', 'none', { size: 0 }));
    let p;
    try { p = await probe(r.path); } catch (e) {
      if (!alive()) return;
      const m = errMsg(e);
      if (m === 'no video stream') return markBroken(r, 'junk', 'no video stream (audio-only or not a video)', 'none', { size: st.size });
      const moov = /moov atom not found/i.test(m);
      return markBroken(r, 'broken', moov ? 'truncated MP4 – index (moov atom) is missing; needs a reference file to rebuild' : 'cannot be opened: ' + m, moov ? 'none' : 'remux', { size: st.size });
    }
    job.pct = 40;
    const qh = await quickHash(r.path, st.size);
    const base = { ...p, size: st.size, qhash: qh };
    if (!p.duration) return void (alive() && markBroken(r, 'broken', 'missing duration / index', 'remux', base));
    if (s.tailCheck) {
      job.stage = 'checking end of file'; job.pct = 70;
      if (!(await tailCheck(r.path, p.duration))) return void (alive() && markBroken(r, 'broken', 'end of file unreadable (truncated or corrupt)', 'remux', base));
    }
    const streams: Streams = JSON.parse(p.streams);
    const ap = await planAudio(r.path, p.duration, streams, s, s.container, (m) => (job.stage = m));
    const sc = score(p, st.size, s, !!r.encoded_by_us, ap);
    if (!alive()) return;
    update(r.id, { ...base, audio_plan: JSON.stringify(ap.plan), out_width: null, out_height: null, bpp: sc.bpp, pred_saving: sc.pred, priority: sc.priority, decision: sc.decision, reason: sc.reason + (s.profileName ? ` · profile: ${s.profileName}` : ''), error: null,
      health: r.health === 'repaired' ? 'repaired' : null, fix: null, health_issue: r.health === 'repaired' ? r.health_issue : null, status: sc.decision === 'skip' ? 'skipped' : 'analyzed' });
  } catch (e) {
    if (alive()) update(r.id, { status: 'failed', decision: 'skip', error: errMsg(e) });
  }
}

async function hashJob(r: Row, alive: () => boolean, job: Job) {
  job.stage = 'fingerprinting keyframes';
  try {
    const h = await frameHashes(r.path);
    if (alive()) { update(r.id, { hashes: h, hashed: 1 }); state.dupesDirty = true; }
  } catch (e) {
    if (alive()) update(r.id, { hashed: -1, error: errMsg(e) });
  }
  if (!alive()) update(r.id, { hashed: 0 });
}

async function checkJob(r: Row, alive: () => boolean, job: Job) {
  job.stage = 'decoding whole file';
  try {
    const res = await deepCheck(r.path, progressParser(r.duration, (pct, sp) => { job.pct = pct; job.speed = sp; }));
    if (!alive()) return void update(r.id, { checked: 0 });
    if (res.errors || res.failed) {
      if (r.status === 'done') return void update(r.id, { checked: 1, health: 'issues', health_issue: `${res.errors} decode errors: ${res.first}` });
      // Keep "not repairable" (e.g. missing MP4 index) rather than suggesting a re-encode that can't open the file.
      markBroken(r, 'broken', `${res.errors} decode error${res.errors === 1 ? '' : 's'}: ${res.first}`, r.fix === 'none' ? 'none' : res.tsOnly ? 'remux' : 'reencode', { checked: 1 });
    } else if (r.status === 'broken') {
      // Flagged as a problem earlier, but every frame decodes: send it back through analysis.
      update(r.id, { checked: 1, health: 'ok', status: 'new', fix: null, health_issue: null, reason: null, decision: null });
      log(`Health check: ${path.basename(r.path)} decodes cleanly – re-queued for analysis`);
    } else update(r.id, { checked: 1, health: r.health === 'repaired' ? 'repaired' : 'ok' });
  } catch (e) {
    if (alive()) update(r.id, { checked: -1, error: errMsg(e) }); else update(r.id, { checked: 0 });
  }
}

/** Run an ffmpeg job with progress, retrying without hw decode, then without subtitles. */
/** Stream layout + audio plan for a file; older rows (analyzed before per-track handling) are probed on the fly. */
async function getTracks(r: Row, s: Settings, job: Job): Promise<{ st: Streams; plan: APlan[] }> {
  if (r.streams && r.audio_plan) return { st: JSON.parse(r.streams), plan: JSON.parse(r.audio_plan) };
  const p = await probe(r.path);
  const st: Streams = JSON.parse(p.streams);
  const ap = await planAudio(r.path, p.duration, st, s, s.container, (m) => (job.stage = m));
  update(r.id, { streams: p.streams, audio_plan: JSON.stringify(ap.plan) });
  return { st, plan: ap.plan };
}

/** Thrown when an encode has already outgrown the largest size worth keeping. */
class TooBig extends Error {}
const pctOf = (x: number) => `${(Math.abs(x) * 100).toFixed(1)}%`;

/**
 * Run an ffmpeg job with progress. Retries step down gently: software decode, then without attachments,
 * then without subtitles – whatever had to be dropped comes back as notes so it's visible on the file.
 */
async function encodeWithRetries(r: Row, o: EncOpts, job: Job, alive: () => boolean, label: string, tracks: { st: Streams; plan: APlan[] }, maxBytes = Infinity): Promise<string[]> {
  const s = settingsFor(r.path);
  // Last resort: rebuild the audio (decode to PCM and re-encode, tolerating errors, re-syncing to timestamps). Copied audio
  // with bad frames or timestamps otherwise fails every attempt the same way.
  const hasAudio = tracks.plan.some((p) => p.keep);
  const all = [{ hwdec: !!o.hwdec, subs: true, attach: true, audioFix: false }, { hwdec: false, subs: true, attach: true, audioFix: false },
    { hwdec: false, subs: true, attach: false, audioFix: false }, { hwdec: false, subs: false, attach: false, audioFix: false },
    { hwdec: false, subs: true, attach: true, audioFix: true }, { hwdec: false, subs: false, attach: false, audioFix: true }];
  const tries = all.filter((t, i) => all.findIndex((x) => x.hwdec === t.hwdec && x.subs === t.subs && x.attach === t.attach && x.audioFix === t.audioFix) === i)
    .filter((t) => (t.attach || tracks.st.attachments > 0) && (t.subs || tracks.st.subs.length > 0) && (!t.audioFix || hasAudio)); // skip variants that change nothing
  let err = '';
  for (const [i, t] of tries.entries()) {
    job.stage = label + (i ? ` (retry ${i}: ${[t.hwdec ? '' : 'sw decode', t.attach ? '' : 'no fonts', t.subs ? '' : 'no subs', t.audioFix ? 'audio rebuilt' : ''].filter(Boolean).join(', ')})` : '');
    job.pct = 0;
    const ta = trackArgs(tracks.st, tracks.plan, o.container, s, t);
    let proc: ChildProcess | undefined, tooBig = false;
    const res = await run(BIN.ffmpeg, encodeArgs({ ...o, hwdec: t.hwdec, repair: o.repair || t.audioFix, trackArgs: ta.args, progress: true }), {
      onSpawn: (p) => { proc = p; },
      onStdout: progressParser(r.duration, (pct, sp, bytes) => {
        job.pct = pct; job.speed = sp;
        if (bytes > maxBytes && !tooBig) { tooBig = true; proc?.kill('SIGKILL'); } // output only grows: no point finishing
      }),
    });
    if (!alive()) return [];
    if (tooBig) throw new TooBig(`stopped at ${Math.round(job.pct)}%: new file already too big to be worth keeping, original kept`);
    if (res.code === 0) return ta.notes;
    err = res.stderr.trim().split('\n').slice(-3).join(' ');
    if (i < tries.length - 1) log(`Retrying ${job.name} (attempt ${i + 1} failed): ${err.slice(0, 300) || 'ffmpeg failed'}`);
  }
  throw new Error(err || 'ffmpeg failed');
}

async function finalize(id: number, orig: string, tmp: string, ext: string, _jobSettings: Settings) {
  // Re-read settings now: long encodes may have started before the user changed what happens to originals.
  const s = getSettings();
  const st = await fsp.stat(orig);
  const dir = path.dirname(orig), base = path.basename(orig, path.extname(orig));
  let target = path.join(dir, base + ext);
  const same = target.toLowerCase() === orig.toLowerCase();
  if (!same) for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${base} (${i})${ext}`);
  // 1) Stage the new file next to the original first (this is the slow cross-drive copy when encoding in scratch).
  //    Nothing has happened to the original yet, so any failure here is harmless.
  const staged = target + '.vrnew';
  await moveFile(tmp, staged);
  update(id, { tmp_path: staged });
  // 2) Only now touch the original, then a same-folder rename (instant) puts the new file in place.
  let origPath: string | null = null;
  if (s.originals === 'replace') {
    const bak = orig + '.vrbak';
    await fsp.rename(orig, bak);
    try { await fsp.rename(staged, target); } catch (e) { await fsp.rename(bak, orig).catch(() => {}); throw e; }
    await fsp.unlink(bak);
  } else {
    origPath = await dispose(orig, s.originals, s);
    await fsp.rename(staged, target); // if this ever fails, startup recovery promotes the .vrnew file
  }
  if (s.keepDates) await fsp.utimes(target, st.atime, st.mtime).catch(() => {});
  const nst = await fsp.stat(target);
  return { target, mtime: Math.floor(nst.mtimeMs), origPath };
}

function baseOpts(r: Row, s: Settings, tmp: string): EncOpts {
  return {
    enc: s.encoder, q: s.quality[s.encoder], src: r.path, out: tmp, container: s.container, width: r.width, height: r.height, fps: r.fps,
    acodec: r.acodec, abitrate: r.abitrate, achannels: r.achannels, audioCodec: s.audioCodec, audioTarget: audioTarget(s, r.achannels || 2),
    maxHeight: s.maxHeight, maxFps: s.maxFps, hwdec: s.hwDecode,
    amfQuality: s.amfQuality, x265Preset: s.x265Preset, svtPreset: s.svtPreset, tenBit: s.tenBit,
  };
}
/** Temp output: next to the source, or in the scratch folder when "encode in scratch" is on. */
const tmpFor = (r: Row, ext: string) => getSettings().encodeInScratch
  ? path.join(scratchDir(), `${r.id}_${path.basename(r.path, path.extname(r.path)).slice(0, 80)}.vrtmp${ext}`)
  : path.join(path.dirname(r.path), `${path.basename(r.path, path.extname(r.path))}.${r.id}.vrtmp${ext}`); // id avoids clashes (a.mp4 + a.avi)
/** Rename, or copy + delete when the scratch folder is on another drive. */
async function moveFile(from: string, to: string) {
  try { await fsp.rename(from, to); } catch (e: any) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.copyFile(from, to + '.vrpart');
    await fsp.rename(to + '.vrpart', to);
    await fsp.rm(from, { force: true });
  }
}

async function failJob(r: Row, job: Job, e: any, alive: () => boolean, extra: Row = {}) {
  if (!alive()) return;
  const t = q.get('SELECT tmp_path FROM files WHERE id=?', r.id)?.tmp_path;
  if (t) await fsp.rm(t, { force: true }).catch(() => {});
  update(r.id, { status: 'failed', tmp_path: null, error: errMsg(e), ...extra });
  log(`Failed ${job.name}: ${errMsg(e)}`);
}

function commitDone(r: Row, target: string, mtime: number, origPath: string | null, newSize: number, f: Row) {
  tx(() => {
    q.run('DELETE FROM files WHERE path=? AND id<>?', target, r.id);
    update(r.id, { status: 'done', path: target, mtime, orig_size: r.size, size: newSize, new_size: newSize, tmp_path: null, encoded_by_us: 1,
      src_codec: r.src_codec || r.codec, orig_path: origPath, done_at: Date.now(), error: null, hashed: 0, ...f });
  });
}

async function encodeJob(r: Row, alive: () => boolean, job: Job) {
  const s = settingsFor(r.path);
  try {
    const audioOnly = r.decision === 'audio';
    const minSave = audioOnly ? 0.03 : s.minSaving;
    let enc = s.encoder, qv = s.quality[enc], vm: number | null = null;
    if (r.decision === 'sample' && s.useSampling) {
      job.kind = 'encode';
      const res = await sample(r, s, (m, pct) => { job.stage = m; job.pct = pct; });
      if (!alive()) return;
      if (!res.ok) { update(r.id, { status: 'skipped', reason: res.reason, vmaf: res.vmaf }); log(`Skip ${job.name}: ${res.reason}`); return; }
      enc = res.encoder; qv = res.q; vm = res.vmaf;
    }
    const ext = '.' + s.container;
    const tmp = tmpFor(r, ext);
    update(r.id, { tmp_path: tmp });
    const o = { ...baseOpts(r, s, tmp), enc, q: qv, videoCopy: audioOnly };
    const tracks = await getTracks(r, s, job);
    if (audioOnly && !tracks.plan.some((p) => !p.keep || p.reencode)) throw new Error('no audio changes left to make');
    const notes = await encodeWithRetries(r, o, job, alive, audioOnly ? 'audio only (video copied)' : `encoding ${enc} q${qv}`, tracks, r.size * (1 - minSave));
    if (!alive()) return;

    job.stage = 'verifying'; job.pct = 100;
    const newSize = (await fsp.stat(tmp)).size;
    const p2 = await probe(tmp);
    if (Math.abs(p2.duration - r.duration) > Math.max(2, r.duration * 0.01)) {
      job.stage = 'verifying track lengths';
      const problem = await lengthProblem(r.path, tmp, tracks.plan.filter((p) => p.keep).map((p) => p.aidx));
      if (!alive()) return;
      if (problem) throw new Error(`duration mismatch: ${p2.duration.toFixed(1)}s vs ${r.duration.toFixed(1)}s (${problem})`);
    }
    const saving = 1 - newSize / r.size;
    if (saving < minSave) {
      await fsp.rm(tmp, { force: true });
      const why = saving < 0 ? `would be ${pctOf(saving)} larger, original kept` : `only ${pctOf(saving)} smaller, original kept`;
      update(r.id, { status: 'skipped', tmp_path: null, new_size: newSize, reason: why });
      log(`Skip ${job.name}: ${why}`);
      return;
    }
    job.stage = 'finalizing';
    const { target, mtime, origPath } = await finalize(r.id, r.path, tmp, ext, s);
    const qh = await quickHash(target, newSize).catch(() => null);
    commitDone(r, target, mtime, origPath, newSize, {
      duration: p2.duration, quality: audioOnly ? null : qv, encoder: audioOnly ? 'copy' : enc, vmaf: vm, codec: p2.codec, bitrate: p2.bitrate, vbitrate: p2.vbitrate, out_width: p2.width, out_height: p2.height,
      abitrate: p2.abitrate, acodec: p2.acodec, audio_lossless: p2.audio_lossless, qhash: qh, reason: audioOnly ? 'audio-only job' : r.reason, track_notes: notes.join(' · ') || null,
    });
    if (!audioOnly) { const sp = r.duration / ((Date.now() - job.started) / 1000); state.encRate = state.encRate ? state.encRate * 0.8 + sp * 0.2 : sp; }
    log(`Done ${job.name}: ${fmtB(r.size)} → ${fmtB(newSize)} (−${(saving * 100).toFixed(0)}%)${audioOnly ? ' [audio]' : ''}`);
  } catch (e) {
    if (e instanceof TooBig && alive()) {
      const t = q.get('SELECT tmp_path FROM files WHERE id=?', r.id)?.tmp_path;
      if (t) await fsp.rm(t, { force: true }).catch(() => {});
      update(r.id, { status: 'skipped', tmp_path: null, reason: e.message });
      log(`Skip ${job.name}: ${e.message}`);
      return;
    }
    await failJob(r, job, e, alive);
  }
}

async function repairJob(r: Row, alive: () => boolean, job: Job) {
  const s = settingsFor(r.path);
  const fix = r.fix === 'reencode' ? 'reencode' : r.fix === 'audio' ? 'audio' : 'remux';
  const prev = r.health_issue || (r.error ? String(r.error).slice(0, 200) : 'problem'); // failed encodes carry their reason in error
  try {
    if (fix === 'remux') {
      const tmp = tmpFor(r, '.mkv');
      update(r.id, { tmp_path: tmp });
      job.stage = 'repair: rebuilding container';
      const res = await run(BIN.ffmpeg, remuxArgs(r.path, tmp), { onStdout: progressParser(r.duration || 0, (pct, sp) => { job.pct = pct; job.speed = sp; }) });
      if (!alive()) return;
      if (res.code) throw new Error(res.stderr.trim().split('\n').slice(-2).join(' ') || 'remux failed');
      job.stage = 'verifying';
      const p2 = await probe(tmp);
      if (!p2.duration || !(await tailCheck(tmp, p2.duration))) throw new Error('remuxed file still unreadable');
      const { target, mtime, origPath } = await finalize(r.id, r.path, tmp, '.mkv', s);
      const st = await fsp.stat(target);
      tx(() => {
        q.run('DELETE FROM files WHERE path=? AND id<>?', target, r.id);
        update(r.id, { status: 'new', path: target, size: st.size, mtime, tmp_path: null, orig_path: origPath, health: 'repaired', health_issue: `repaired by remux (was: ${prev})`,
          fix: null, checked: 0, hashed: 0, decision: null, error: null });
      });
      log(`Repaired ${job.name} by remux – queued for analysis`);
    } else if (fix === 'audio') {
      // Video copied untouched; audio decoded and re-encoded with error tolerance and timestamp re-sync.
      const p = r.width ? r : { ...r, ...(await probe(r.path)) };
      const tracks = await getTracks(p, s, job);
      if (!tracks.plan.some((x) => x.keep)) throw new Error('no audio track to repair');
      const tmp = tmpFor(r, '.mkv');
      update(r.id, { tmp_path: tmp });
      job.stage = 'repair: rebuilding audio (video copied)';
      const ta = trackArgs(tracks.st, tracks.plan, 'mkv', s, { subs: true, attach: true, audioFix: true });
      const res = await run(BIN.ffmpeg, encodeArgs({ ...baseOpts(p, s, tmp), container: 'mkv', videoCopy: true, repair: true, hwdec: false, trackArgs: ta.args, progress: true }),
        { onStdout: progressParser(p.duration || 0, (pct, sp) => { job.pct = pct; job.speed = sp; }) });
      if (!alive()) return;
      if (res.code) throw new Error(res.stderr.trim().split('\n').slice(-2).join(' ') || 'audio rebuild failed');
      job.stage = 'verifying';
      const p2 = await probe(tmp);
      if (!p2.duration) throw new Error('rebuilt file unreadable');
      const { target, mtime, origPath } = await finalize(r.id, r.path, tmp, '.mkv', s);
      const st = await fsp.stat(target);
      tx(() => {
        q.run('DELETE FROM files WHERE path=? AND id<>?', target, r.id);
        update(r.id, { status: 'new', path: target, size: st.size, mtime, tmp_path: null, orig_path: origPath, health: 'repaired', health_issue: `audio rebuilt (was: ${prev})`,
          fix: null, checked: 0, hashed: 0, decision: null, error: null, track_notes: ta.notes.join(' · ') || null });
      });
      log(`Repaired ${job.name}: audio rebuilt – queued for analysis`);
    } else {
      const p = r.width ? r : { ...r, ...(await probe(r.path)) };
      const ext = '.' + s.container;
      const tmp = tmpFor(r, ext);
      update(r.id, { tmp_path: tmp });
      const notes = await encodeWithRetries(p, { ...baseOpts(p, s, tmp), repair: true, hwdec: false }, job, alive, 'repair: re-encoding with error concealment', await getTracks(p, s, job));
      if (!alive()) return;
      job.stage = 'verifying';
      const p2 = await probe(tmp);
      if (!p2.duration) throw new Error('re-encoded file unreadable');
      const newSize = (await fsp.stat(tmp)).size;
      const { target, mtime, origPath } = await finalize(r.id, r.path, tmp, ext, s);
      commitDone(p, target, mtime, origPath, newSize, {
        encoder: s.encoder, quality: s.quality[s.encoder], codec: p2.codec, bitrate: p2.bitrate, vbitrate: p2.vbitrate, out_width: p2.width, out_height: p2.height, duration: p2.duration,
        reason: 'repaired by re-encode', track_notes: notes.join(' · ') || null, health: 'repaired', health_issue: `repaired by re-encode (was: ${prev})`, fix: null, checked: 0,
      });
      log(`Repaired ${job.name} by re-encode`);
    }
  } catch (e) {
    // Escalate: a failed remux suggests a re-encode; a failed re-encode means it's not fixable here.
    await failJob(r, job, e, alive, { status: 'broken', fix: fix === 'reencode' ? 'none' : 'reencode', health_issue: `${prev} | ${fix} failed: ${errMsg(e)}` });
  }
}

/** Queue full-decode health checks for specific files (runs alongside the other workers). */
export function queueCheck(ids: number[]) {
  for (const id of ids) state.checkQueue.add(+id);
  if (ids.length) log(`Queued ${ids.length} health check(s)`);
  return ids.length;
}

export function queueRepair(ids: number[] | 'all', fix?: 'remux' | 'reencode' | 'audio') {
  const where = ids === 'all' ? `status='broken' AND fix IN ('remux','reencode','audio')` : `status IN ('broken','failed') AND id IN (${ids.map(Number).join(',') || -1})`;
  const n = q.run(`UPDATE files SET status='analyzed', decision='repair', priority=1e18${fix ? `, fix='${fix}'` : ''} WHERE ${where}`).changes;
  if (n) { state.run.repair = true; log(`Queued ${n} file(s) for repair`); }
  return n;
}

/** Encodes finished before output size was recorded: read it from the files, one at a time, in the background. */
export async function backfillOutputSize() {
  const rows = q.all("SELECT id, path FROM files WHERE status='done' AND out_height IS NULL");
  let n = 0;
  const g = state.gen;
  for (const r of rows) {
    if (state.shuttingDown || g !== state.gen) return; // exiting, or library switched
    try {
      const p = await probe(r.path);
      // Only if it's still the same finished file (it may have been re-queued or removed meanwhile).
      n += Number(q.run("UPDATE files SET out_width=?, out_height=? WHERE id=? AND path=? AND status='done'", p.width, p.height, r.id, r.path).changes);
    } catch { /* unreadable right now: retried next start */ }
  }
  if (rows.length) log(`Recorded output resolution of ${n} of ${rows.length} earlier encode(s)`);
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
      checked=CASE WHEN files.size=excluded.size AND files.mtime=excluded.mtime THEN files.checked ELSE 0 END,
      size=excluded.size, mtime=excluded.mtime`);
  let batch: any[][] = [];
  const flush = () => { const b = batch; batch = []; tx(() => { for (const x of b) ins.run(...x); }); };
  async function walk(d: string) {
    if (skipDir && d.toLowerCase() === skipDir) return;
    let ents: fs.Dirent[];
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { log(`Cannot read ${d}`); return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!e.name.startsWith('$') && e.name !== 'System Volume Information' && e.name !== 'video-shrinker-tmp') await walk(p); }
      else if (e.isFile() && exts.has(path.extname(e.name).toLowerCase()) && !e.name.includes('.vrtmp.')) {
        try { const st = await fsp.stat(p); batch.push([p, st.size, Math.floor(st.mtimeMs), scanId, Date.now()]); state.scanFound++; if (batch.length >= 500) flush(); } catch {}
      }
    }
  }
  state.scanning++;
  state.scanFound = 0;
  try {
    for (const f of folders) {
      const root = path.resolve(f);
      log(`Loading ${root}…`);
      await walk(root);
      flush();
      const gone = q.run(`DELETE FROM files WHERE substr(lower(path),1,?)=? AND (seen IS NULL OR seen<>?) AND status NOT IN ('encoding','analyzing')`, root.length, root.toLowerCase(), scanId);
      if (gone.changes) log(`Removed ${gone.changes} entries for files no longer on disk`);
    }
    log(`Load complete: ${state.scanFound} videos found`);
  } finally { state.scanning--; }
}

export function summary() {
  return q.get(`SELECT COUNT(*) total, COALESCE(SUM(size),0) bytes,
    SUM(status IN ('new','analyzing')) pending,
    SUM(status='analyzed' AND decision='encode') toEncode, SUM(status='analyzed' AND decision='sample') toTest, SUM(status='analyzed' AND decision='audio') toAudio,
    SUM(CASE WHEN status='analyzed' AND decision IN ('encode','sample','audio') THEN size ELSE 0 END) queuedBytes,
    SUM(CASE WHEN status='analyzed' AND decision IN ('encode','sample','audio') THEN size*COALESCE(pred_saving,0) ELSE 0 END) pred,
    SUM(CASE WHEN status IN ('analyzed','encoding') AND decision IN ('encode','sample') THEN duration ELSE 0 END) queuedDur,
    SUM(status='encoding') encoding, SUM(status='done') done,
    SUM(CASE WHEN status='done' THEN COALESCE(orig_size,0)-COALESCE(new_size,0) ELSE 0 END) saved,
    SUM(status='skipped') skipped, SUM(status='failed') failed, SUM(status='broken') broken,
    SUM(status='broken' AND fix IN ('remux','reencode')) fixable,
    SUM(${READY}) ready, SUM(${READY} AND hashed IN (1,-1)) hashed, SUM(${READY} AND checked IN (1,-1)) checked
    FROM files`)!;
}

export function snapshot() {
  const s = getSettings();
  const sum = summary();
  return {
    library: { id: activeLibrary().id, name: activeLibrary().name }, switching: state.switching,
    run: state.run, scanning: state.scanning > 0, scanFound: state.scanFound, lowDisk: state.lowDisk, inSchedule: inSchedule(s), buildingDupes: state.buildingDupes, dupeProgress: state.dupeProgress,
    jobs: [...state.jobs.values()], log: state.log.slice(-80), sum, encRate: state.encRate, dupesOn: s.dupes, folders: s.folders.length,
    eta: state.encRate && sum.queuedDur ? sum.queuedDur / (state.encRate * s.encodeConcurrency) : null,
  };
}
