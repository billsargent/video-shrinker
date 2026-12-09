import Fastify from 'fastify';
import fstatic from '@fastify/static';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { db, q, tx, thumbDir, openLibrary } from './db.js';
import { activeLibrary, libDirOf, libraryExists, setActive, listLibraries, createLibrary, renameLibrary, deleteLibrary } from './libraries.js';
import { getSettings, saveSettings, scratchDir, resetSettingsCache } from './settings.js';
import { state, tick, recover, stopNow, scan, snapshot, log, requeueSkipped, setPhase, queueRepair, PHASES, Phase, startDupeRebuild, backfillOutputSize, queueCheck, switchLibrary } from './queue.js';
import { autoPlan } from './dupes.js';
import { dispose } from './dispose.js';
import { calibration } from './scorer.js';
import { modelReady, MODEL_PATH, MODEL_URL } from './tracks.js';
import { thumb, checkTools, applyBin, pickPath, frameAt, streamArgs, probe, BIN } from './ff.js';

const PORT = +(process.env.PORT || 5174);
const app = Fastify();
// Open the library that was active last time (db.ts opened "Main" on import).
{ const lib = activeLibrary(); if (lib.id !== 'main') { if (libraryExists(lib.id)) { openLibrary(libDirOf(lib.id)); resetSettingsCache(); } else setActive('main'); } }
await recover();
applyBin(getSettings());
let toolIssues = await checkTools();
for (const i of toolIssues) log('⚠ ' + i);
setInterval(() => { if (!toolIssues.some((i) => i.includes('not found'))) tick(); }, 500);

const idOf = (req: any) => +(req.params as any).id;
const fileRow = (id: number) => q.get('SELECT * FROM files WHERE id=?', id);

app.get('/api/health', async () => ({ issues: toolIssues }));
app.get('/api/state', async () => snapshot());
app.get('/api/events', (req, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = () => { try { reply.raw.write(`data: ${JSON.stringify(snapshot())}\n\n`); } catch { /* mid library switch: next tick */ } };
  send();
  const t = setInterval(send, 1000);
  req.raw.on('close', () => clearInterval(t));
});

// While a library switch is in progress, everything but the switch itself and the live stream waits.
app.addHook('onRequest', async (req, reply) => {
  if (state.switching && req.url.startsWith('/api/') && !req.url.startsWith('/api/events') && !req.url.startsWith('/api/libraries'))
    return reply.code(503).send({ message: 'Switching library – try again in a moment' });
});

// ---- libraries ----
app.get('/api/libraries', async () => ({ libraries: listLibraries(), switching: state.switching }));
app.post('/api/libraries', async (req) => {
  const { name, copySettings, importDb } = req.body as { name: string; copySettings?: boolean; importDb?: string };
  return { id: createLibrary(name, { importDb: importDb || undefined, copySettingsFrom: copySettings ? getSettings() : undefined }) };
});
app.post('/api/libraries/:id/switch', async (req, reply) => {
  const id = String((req.params as any).id);
  if (!libraryExists(id)) return reply.code(404).send({ message: 'Unknown library' });
  if (id === activeLibrary().id) return { ok: true };
  const jobs = [...state.jobs.values()].map((j) => `${j.kind}: ${j.name}`);
  if (jobs.length && !(req.body as any)?.cancelRunning) return reply.code(409).send({ message: 'Jobs are running', jobs });
  await switchLibrary(id);
  return { ok: true };
});
app.patch('/api/libraries/:id', async (req) => { renameLibrary(String((req.params as any).id), String((req.body as any).name || '')); return { ok: true }; });
app.delete('/api/libraries/:id', async (req) => { deleteLibrary(String((req.params as any).id)); return { ok: true }; });

app.post('/api/pick', async (req) => {
  const { kind, title, start } = req.body as any;
  if (kind === 'db') return { path: await pickPath('file', title || 'Choose a Video Shrinker database', start, 'Video Shrinker database (vr.db)|vr.db;*.db|All files (*.*)|*.*') };
  return { path: await pickPath(kind === 'file' ? 'file' : 'folder', title || 'Choose', start) };
});

app.post('/api/control', async (req) => {
  const { action, phase = 'all' } = req.body as { action: string; phase?: Phase | 'all' };
  if (phase !== 'all' && !PHASES.includes(phase)) throw new Error('unknown phase');
  if (action === 'start') setPhase(phase, true);
  else if (action === 'pause') setPhase(phase, false);
  else if (action === 'stop') await stopNow();
  return snapshot();
});

app.post('/api/scan', async () => {
  const { folders } = getSettings();
  if (!folders.length) throw new Error('Add folders in Settings first');
  if (state.scanning) throw new Error('Already loading');
  scan(folders).catch((e) => log('Load failed: ' + e.message));
  return { ok: true };
});

const SORTS = new Set(['priority', 'size', 'pred_saving', 'bpp', 'duration', 'path', 'updated', 'new_size', 'abitrate', 'done_at']);
const FILE_COLS = `id,path,size,status,decision,reason,codec,src_codec,width,height,fps,duration,bitrate,bpp,pred_saving,priority,quality,vmaf,encoder,
  orig_size,new_size,orig_path,error,health,health_issue,fix,acodec,abitrate,achannels,audio_lossless,done_at,audio_plan,track_notes,out_width,out_height`;
app.get('/api/files', async (req) => {
  const p = req.query as any;
  const where: string[] = [], args: any[] = [];
  if (p.status) { where.push('status=?'); args.push(p.status); }
  if (p.decision) { where.push('decision=?'); args.push(p.decision); }
  if (p.codec) { where.push('codec=?'); args.push(p.codec); }
  if (p.q) { where.push('path LIKE ?'); args.push(`%${p.q}%`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const sort = SORTS.has(p.sort) ? p.sort : 'priority';
  const dir = p.dir === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(500, +p.limit || 100), offset = +p.offset || 0;
  const rows = q.all(`SELECT ${FILE_COLS} FROM files ${w} ORDER BY ${sort} ${dir} NULLS LAST LIMIT ? OFFSET ?`, ...args, limit, offset);
  const total = q.get(`SELECT COUNT(*) n FROM files ${w}`, ...args)!.n;
  return { rows, total };
});

app.post('/api/files/:id', async (req) => {
  const id = idOf(req);
  const { action } = req.body as any;
  const guard = `AND status NOT IN ('encoding','analyzing')`;
  if (action === 'encode') q.run(`UPDATE files SET status='analyzed', decision='encode', priority=1e18, reason='forced' WHERE id=? ${guard} AND status<>'new'`, id);
  else if (action === 'skip') q.run(`UPDATE files SET status='skipped', reason='skipped manually' WHERE id=? ${guard}`, id);
  else if (action === 'reanalyze') q.run(`UPDATE files SET status='new', encoded_by_us=0, health=NULL, fix=NULL WHERE id=? ${guard}`, id);
  else if (action === 'ignore') q.run(`UPDATE files SET status='skipped', reason='ignored problem', health='ignored' WHERE id=? ${guard}`, id);
  return { ok: true };
});

// Full activity history (the dashboard only shows the latest lines). Newest first; page with before=<id>.
app.get('/api/log', async (req) => {
  const p = req.query as any;
  const where: string[] = [], args: any[] = [];
  if (p.q) { where.push('msg LIKE ?'); args.push(`%${p.q}%`); }
  if (+p.before) { where.push('id < ?'); args.push(+p.before); }
  const rows = q.all(`SELECT id, ts, msg FROM log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...args, Math.min(1000, +p.limit || 300));
  return { rows, total: q.get('SELECT COUNT(*) n FROM log')!.n };
});
app.post('/api/check', async (req) => ({ queued: queueCheck(((req.body as any).ids || []).map(Number).filter(Number.isFinite)) }));
app.post('/api/repair', async (req) => {
  const { ids, fix } = req.body as { ids: number[] | 'all'; fix?: 'remux' | 'reencode' | 'audio' };
  return { queued: queueRepair(ids, fix === 'remux' || fix === 'reencode' || fix === 'audio' ? fix : undefined) };
});
app.post('/api/requeue-skipped', async () => ({ changed: requeueSkipped() }));
app.post('/api/retry-failed', async () => ({ changed: q.run(`UPDATE files SET status='new', error=NULL WHERE status='failed'`).changes }));

// Track list (audio / subtitles / attachments) of the current file and, when kept, its original.
app.get('/api/tracks/:id', async (req, reply) => {
  const r = fileRow(idOf(req));
  if (!r) return reply.code(404).send('not found');
  const read = async (p?: string | null) => {
    if (!p || !fs.existsSync(p)) return null;
    try { const x = await probe(p); return { ...JSON.parse(x.streams), video: `${x.codec} ${x.width}×${x.height}`, size: fs.statSync(p).size }; }
    catch (e: any) { return { error: e.message }; }
  };
  return { cur: await read(r.path), orig: await read(r.orig_path), notes: r.track_notes };
});

// Open the file in the default Windows video player (which handles every subtitle format).
app.post('/api/open/:id', async (req, reply) => {
  const r = fileRow(idOf(req));
  const p = (req.query as any).which === 'orig' ? r?.orig_path : r?.path;
  if (!p || !fs.existsSync(p)) return reply.code(404).send('file not available');
  spawn('explorer', [`"${path.normalize(p)}"`], { detached: true, windowsVerbatimArguments: true }).on('error', () => {});
  return { ok: true };
});

app.post('/api/reveal/:id', async (req) => {
  const r = fileRow(idOf(req));
  const which = (req.query as any).which;
  const p = which === 'orig' ? r?.orig_path : r?.path;
  if (p) spawn('explorer', [`/select,"${path.normalize(p)}"`], { detached: true, windowsVerbatimArguments: true }).on('error', () => {});
  return { ok: true };
});

app.post('/api/reset-db', async () => {
  await stopNow(); // cancel jobs, clean temp files, all steps off
  if (state.scanning) throw new Error('A load is in progress – wait for it to finish');
  const n = q.get('SELECT COUNT(*) n FROM files')!.n;
  q.run('DELETE FROM dupes');
  q.run('DELETE FROM dupe_ignore');
  q.run('DELETE FROM files');
  q.run('VACUUM');
  for (const f of fs.readdirSync(thumbDir())) fs.rmSync(path.join(thumbDir(), f), { force: true });
  state.encRate = 0;
  state.dupesDirty = false;
  log(`Database reset: ${n} file records cleared (settings kept)`);
  return { cleared: n };
});

// ---- speech model for audio-language detection ----
let modelDownload: { pct: number; error?: string } | null = null;
app.get('/api/whisper', async () => ({ ready: modelReady(), downloading: modelDownload }));
app.post('/api/whisper/download', async () => {
  if (modelReady() || modelDownload) return { ok: true };
  modelDownload = { pct: 0 };
  (async () => {
    const part = MODEL_PATH + '.part';
    try {
      await fsp.mkdir(path.dirname(MODEL_PATH), { recursive: true });
      const res = await fetch(MODEL_URL);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const total = +(res.headers.get('content-length') || 0);
      const out = fs.createWriteStream(part);
      let got = 0;
      for await (const chunk of res.body as any) { got += chunk.length; if (total) modelDownload!.pct = (got / total) * 100; if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r())); }
      await new Promise<void>((r, j) => out.end((e?: any) => (e ? j(e) : r())));
      await fsp.rename(part, MODEL_PATH);
      log('Speech model downloaded – audio language detection ready');
      modelDownload = null;
    } catch (e: any) { fs.rmSync(part, { force: true }); modelDownload = { pct: 0, error: e.message }; log('Speech model download failed: ' + e.message); }
  })();
  return { ok: true };
});

app.get('/api/settings', async () => getSettings());
app.post('/api/settings', async (req) => {
  const s = saveSettings(req.body as any);
  applyBin(s);
  toolIssues = await checkTools();
  return s;
});

// ---- duplicates ----
app.get('/api/dupes', async () => {
  const rows = q.all(`SELECT d.grp,d.sim,d.kind,f.id,f.path,f.size,f.codec,COALESCE(f.out_width,f.width) width,COALESCE(f.out_height,f.height) height,f.duration,f.bitrate,f.status,f.orig_path
    FROM dupes d JOIN files f ON f.id=d.file_id ORDER BY d.grp, COALESCE(f.out_width,f.width)*COALESCE(f.out_height,f.height) DESC, f.size DESC`);
  const groups = new Map<number, any[]>();
  for (const r of rows) { let g = groups.get(r.grp); if (!g) groups.set(r.grp, (g = [])); g.push(r); }
  const list = [...groups.values()].filter((g) => g.length > 1)
    .map((files) => ({ grp: files[0].grp, files, waste: files.reduce((a, f) => a + f.size, 0) - Math.max(...files.map((f) => f.size)) }))
    .sort((a, b) => b.waste - a.waste);
  return { groups: list, ignoredPairs: q.get('SELECT COUNT(*) n FROM dupe_ignore')!.n };
});
app.post('/api/dupes/ignore', async (req) => {
  const { grp } = req.body as { grp: number };
  const ids = q.all('SELECT file_id FROM dupes WHERE grp=? ORDER BY file_id', grp).map((r) => r.file_id as number);
  tx(() => {
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) q.run('INSERT OR IGNORE INTO dupe_ignore(a,b) VALUES(?,?)', ids[i], ids[j]);
    q.run('DELETE FROM dupes WHERE grp=?', grp);
  });
  log(`Duplicate group of ${ids.length} files marked as not duplicates`);
  return { ok: true };
});
app.post('/api/dupes/unignore', async () => {
  const n = q.run('DELETE FROM dupe_ignore').changes;
  startDupeRebuild('manual');
  log(`Restored ${n} ignored duplicate pairs`);
  return { restored: n };
});
// Runs in the background; progress is reported through /api/events (dupeProgress).
app.post('/api/dupes/rebuild', async () => ({ started: startDupeRebuild('manual'), running: state.buildingDupes }));

async function removeFiles(ids: number[]) {
  const s = getSettings();
  const mode = s.originals === 'replace' ? 'recycle' : s.originals;
  const done: number[] = [], errors: string[] = [];
  for (const id of ids) {
    const r = fileRow(id);
    if (!r || r.status === 'encoding' || r.status === 'analyzing') continue;
    try {
      await dispose(r.path, mode, s);
      q.run('DELETE FROM files WHERE id=?', id);
      q.run('DELETE FROM dupes WHERE file_id=?', id);
      q.run('DELETE FROM dupe_ignore WHERE a=? OR b=?', id, id); // ids can be reused later
      done.push(id);
      log(`Removed (${mode}): ${r.path}`);
    } catch (e: any) { errors.push(`${path.basename(r.path)}: ${e.message}`); }
  }
  return { done, errors };
}
app.post('/api/remove', async (req) => removeFiles((req.body as any).ids));
app.post('/api/dupes/remove', async (req) => removeFiles((req.body as any).ids));
app.post('/api/dupes/auto', async (req) => {
  const { mode, dryRun } = req.body as { mode: 'exact' | 'all'; dryRun?: boolean };
  const plan = autoPlan(mode === 'all' ? 'all' : 'exact');
  if (dryRun) return { groups: plan.groups, files: plan.remove.length, bytes: plan.bytes };
  return { ...(await removeFiles(plan.remove)), bytes: plan.bytes };
});

// ---- insights ----
app.get('/api/insights', async () => {
  const history = q.all(`SELECT date(COALESCE(done_at,updated)/1000,'unixepoch','localtime') d, COUNT(*) n, SUM(COALESCE(orig_size,0)-COALESCE(new_size,0)) saved
    FROM files WHERE status='done' GROUP BY d ORDER BY d`);
  const codecs = q.all(`SELECT COALESCE(src_codec,codec,'unknown') codec, COUNT(*) n, SUM(COALESCE(orig_size,size)) bytes,
    SUM(status='done') done, SUM(CASE WHEN status='done' THEN orig_size-new_size ELSE 0 END) saved FROM files GROUP BY 1 ORDER BY bytes DESC LIMIT 12`);
  const dirs = new Map<string, { n: number; saved: number; orig: number }>();
  for (const r of q.all(`SELECT path,orig_size,new_size FROM files WHERE status='done'`)) {
    const d = path.dirname(r.path);
    const e = dirs.get(d) || { n: 0, saved: 0, orig: 0 };
    e.n++; e.saved += r.orig_size - r.new_size; e.orig += r.orig_size;
    dirs.set(d, e);
  }
  const folders = [...dirs.entries()].map(([dir, v]) => ({ dir, ...v })).sort((a, b) => b.saved - a.saved).slice(0, 15);
  const audio = q.get(`SELECT COUNT(*) n, SUM(abitrate*duration/8) bytes FROM files WHERE status<>'done' AND (audio_lossless=1 OR abitrate>320000)`);
  const calib = [...calibration().entries()].map(([codec, v]) => ({ codec, ...v }));
  const reasons = q.all(`SELECT CASE WHEN reason LIKE 'predicted saving only%' THEN 'predicted too small' WHEN reason LIKE 'VMAF%' THEN 'quality target not reachable'
    WHEN reason LIKE 'test: only%' OR reason LIKE 'only %' OR reason LIKE 'would be %' OR reason LIKE 'stopped at %' THEN 'saving too small after test' WHEN reason LIKE 'smaller than%' THEN 'file too small'
    WHEN reason LIKE 'already encoded%' THEN 'already encoded' ELSE COALESCE(reason,'other') END r, COUNT(*) n FROM files WHERE status='skipped' GROUP BY 1 ORDER BY n DESC LIMIT 8`);
  return { history, codecs, folders, audio, calib, reasons };
});

// ---- media: thumbnails, stills, streaming player ----
app.get('/api/thumb/:id', async (req, reply) => {
  const id = idOf(req);
  const r = fileRow(id);
  if (!r) return reply.code(404).send();
  const out = path.join(thumbDir(), `${id}_${r.size}.jpg`);
  if (!fs.existsSync(out)) // replacing: drop this file's older thumbnails (from before it was encoded)
    for (const f of fs.readdirSync(thumbDir())) if (f.startsWith(`${id}_`)) fs.rmSync(path.join(thumbDir(), f), { force: true });
  if (!fs.existsSync(out)) { try { await thumb(r.path, (r.duration || 10) * 0.3, out); } catch { return reply.code(404).send(); } }
  return reply.type('image/jpeg').header('cache-control', 'max-age=3600').send(fs.createReadStream(out));
});

app.get('/api/frame/:id', async (req, reply) => {
  const id = idOf(req);
  const { which = 'cur', t = '0' } = req.query as any;
  const r = fileRow(id);
  const p = which === 'orig' ? r?.orig_path : r?.path;
  if (!r || !p || !fs.existsSync(p)) return reply.code(404).send('not available');
  const out = path.join(scratchDir(), `f_${id}_${which}_${Date.now()}.jpg`);
  try { await frameAt(p, +t || 0, r.width || 1280, r.height || 720, out); } catch (e: any) { return reply.code(500).send(e.message); }
  const buf = await fsp.readFile(out);
  fs.rmSync(out, { force: true });
  return reply.type('image/jpeg').send(buf);
});

app.get('/api/stream/:id', (req, reply) => {
  const r = fileRow(idOf(req));
  const { which = 'cur', t = '0', transcode } = req.query as any;
  const p = which === 'orig' ? r?.orig_path : r?.path;
  if (!r || !p || !fs.existsSync(p)) return reply.code(404).send('not available');
  const codec = which === 'orig' ? r.src_codec || r.codec : r.codec;
  const ff = spawn(BIN.ffmpeg, streamArgs(p, +t || 0, codec || '', !!transcode), { windowsHide: true });
  ff.on('error', () => reply.raw.destroy()); // e.g. ffmpeg missing – don't crash the server
  reply.hijack();
  reply.raw.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' });
  ff.stdout.pipe(reply.raw);
  ff.stderr.resume();
  const kill = () => ff.kill('SIGKILL');
  req.raw.on('close', kill);
  ff.on('close', () => reply.raw.end());
});

const webDir = path.resolve(import.meta.dirname, '../dist/web'); // independent of the working directory (which holds data/)
if (fs.existsSync(webDir)) await app.register(fstatic, { root: webDir });

await app.listen({ port: PORT, host: '127.0.0.1' });
console.log(`Video Shrinker server on http://localhost:${PORT}  (Ctrl+C to stop)`);

if (!toolIssues.some((i) => i.includes('not found'))) backfillOutputSize().catch((e) => log('Output size backfill failed: ' + e.message));

// ---- graceful shutdown ----
// Ctrl+C with nothing running exits at once. With jobs running, the first Ctrl+C only warns; a second one within
// 10 s cancels them (temp files removed, jobs re-queued for next start) and exits. Closing the window always cleans up.
let exiting = false, armed = false, disarm: NodeJS.Timeout | undefined;
async function shutdown(why: string) {
  if (exiting) return;
  exiting = true;
  state.shuttingDown = true;
  if (state.jobs.size) { console.log(`Cancelling ${state.jobs.size} running job(s)…`); await stopNow(); }
  log(`${why}: server stopped`);
  await app.close().catch(() => {});
  try { db.close(); } catch {}
  console.log('Goodbye.');
  process.exit(0);
}
process.on('SIGINT', () => {
  const jobs = [...state.jobs.values()];
  if (!jobs.length || armed) return void shutdown('Ctrl+C');
  armed = true;
  console.log(`\n${jobs.length} job(s) still running:\n${jobs.map((j) => `  • ${j.kind}: ${j.name} (${Math.round(j.pct)}%)`).join('\n')}\n` +
    `Press Ctrl+C again within 10 seconds to cancel them and exit – they'll be re-queued and start over next time.\n` +
    `To let them finish instead, use "Pause all" in the app and press Ctrl+C once they're done.`);
  clearTimeout(disarm);
  disarm = setTimeout(() => { armed = false; console.log('Shutdown not confirmed – still running.'); }, 10_000);
});
for (const sig of ['SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(sig, () => void shutdown(sig)); // window closed / killed
