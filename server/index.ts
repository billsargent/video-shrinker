import Fastify from 'fastify';
import fstatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { q, THUMB_DIR } from './db.js';
import { getSettings, saveSettings } from './settings.js';
import { state, tick, recover, stopNow, scan, snapshot, log, requeueSkipped } from './queue.js';
import { buildDupes } from './dupes.js';
import { dispose } from './dispose.js';
import { thumb, checkTools, applyBin, pickPath } from './ff.js';

const PORT = 5174;
const app = Fastify();
await recover();
applyBin(getSettings());
let toolIssues = await checkTools();
for (const i of toolIssues) log('⚠ ' + i);
setInterval(() => { if (!toolIssues.some((i) => i.includes('not found'))) tick(); }, 500);
app.get('/api/health', async () => ({ issues: toolIssues }));
app.post('/api/pick', async (req) => {
  const { kind, title, start } = req.body as any;
  return { path: await pickPath(kind === 'file' ? 'file' : 'folder', title || 'Choose', start) };
});

app.get('/api/state', async () => snapshot());

app.get('/api/events', (req, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = () => reply.raw.write(`data: ${JSON.stringify(snapshot())}\n\n`);
  send();
  const t = setInterval(send, 1000);
  req.raw.on('close', () => clearInterval(t));
});

app.post('/api/control', async (req) => {
  const { action } = req.body as any;
  if (action === 'start') { state.paused = false; log('Started'); }
  else if (action === 'pause') { state.paused = true; log('Paused – running jobs will finish'); }
  else if (action === 'stop') await stopNow();
  return snapshot();
});

app.post('/api/scan', async () => {
  const { folders } = getSettings();
  if (!folders.length) throw new Error('Add folders in Settings first');
  scan(folders).catch((e) => log('Scan failed: ' + e.message));
  return { ok: true };
});

const SORTS = new Set(['priority', 'size', 'pred_saving', 'bpp', 'duration', 'path', 'updated', 'new_size']);
app.get('/api/files', async (req) => {
  const p = req.query as any;
  const where: string[] = [], args: any[] = [];
  if (p.status) { where.push('status=?'); args.push(p.status); }
  if (p.codec) { where.push('codec=?'); args.push(p.codec); }
  if (p.q) { where.push('path LIKE ?'); args.push(`%${p.q}%`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const sort = SORTS.has(p.sort) ? p.sort : 'priority';
  const dir = p.dir === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(500, +p.limit || 100), offset = +p.offset || 0;
  const rows = q.all(`SELECT id,path,size,status,decision,reason,codec,width,height,fps,duration,bitrate,bpp,pred_saving,priority,quality,vmaf,encoder,orig_size,new_size,error
    FROM files ${w} ORDER BY ${sort} ${dir} NULLS LAST LIMIT ? OFFSET ?`, ...args, limit, offset);
  const total = q.get(`SELECT COUNT(*) n FROM files ${w}`, ...args)!.n;
  return { rows, total };
});

app.post('/api/files/:id', async (req) => {
  const id = +(req.params as any).id;
  const { action } = req.body as any;
  if (action === 'encode') q.run(`UPDATE files SET status='analyzed', decision='encode', priority=1e18, reason='forced' WHERE id=? AND status NOT IN ('encoding','analyzing','new')`, id);
  else if (action === 'skip') q.run(`UPDATE files SET status='skipped', reason='skipped manually' WHERE id=? AND status NOT IN ('encoding','analyzing')`, id);
  else if (action === 'reanalyze') q.run(`UPDATE files SET status='new', encoded_by_us=0 WHERE id=? AND status NOT IN ('encoding','analyzing')`, id);
  return { ok: true };
});

app.post('/api/requeue-skipped', async () => ({ changed: requeueSkipped() }));
app.post('/api/retry-failed', async () => ({ changed: q.run(`UPDATE files SET status='new', error=NULL WHERE status='failed'`).changes }));

app.post('/api/reveal/:id', async (req) => {
  const r = q.get('SELECT path FROM files WHERE id=?', +(req.params as any).id);
  if (r) spawn('explorer', [`/select,"${path.normalize(r.path)}"`], { detached: true, windowsVerbatimArguments: true });
  return { ok: true };
});

app.get('/api/settings', async () => getSettings());
app.post('/api/settings', async (req) => {
  const s = saveSettings(req.body as any);
  applyBin(s);
  toolIssues = await checkTools();
  return s;
});

app.get('/api/dupes', async () => {
  const rows = q.all(`SELECT d.grp,d.sim,d.kind,f.id,f.path,f.size,f.codec,f.width,f.height,f.duration,f.bitrate,f.status
    FROM dupes d JOIN files f ON f.id=d.file_id ORDER BY d.grp, f.width*f.height DESC, f.size DESC`);
  const groups = new Map<number, any[]>();
  for (const r of rows) { let g = groups.get(r.grp); if (!g) groups.set(r.grp, (g = [])); g.push(r); }
  return [...groups.values()].filter((g) => g.length > 1)
    .map((files) => ({ files, waste: files.reduce((a, f) => a + f.size, 0) - Math.max(...files.map((f) => f.size)) }))
    .sort((a, b) => b.waste - a.waste);
});
app.post('/api/dupes/rebuild', async () => ({ groups: buildDupes() }));
app.post('/api/dupes/remove', async (req) => {
  const { ids } = req.body as { ids: number[] };
  const s = getSettings();
  const mode = s.originals === 'replace' ? 'recycle' : s.originals;
  const done: number[] = [], errors: string[] = [];
  for (const id of ids) {
    const r = q.get(`SELECT path,status FROM files WHERE id=?`, id);
    if (!r || r.status === 'encoding' || r.status === 'analyzing') continue;
    try { await dispose(r.path, mode, s); q.run('DELETE FROM files WHERE id=?', id); q.run('DELETE FROM dupes WHERE file_id=?', id); done.push(id); log(`Removed duplicate (${mode}): ${r.path}`); }
    catch (e: any) { errors.push(`${path.basename(r.path)}: ${e.message}`); }
  }
  return { done, errors };
});

app.get('/api/thumb/:id', async (req, reply) => {
  const id = +(req.params as any).id;
  const out = path.join(THUMB_DIR, `${id}.jpg`);
  if (!fs.existsSync(out)) {
    const r = q.get('SELECT path,duration FROM files WHERE id=?', id);
    if (!r) return reply.code(404).send();
    try { await thumb(r.path, (r.duration || 10) * 0.3, out); } catch { return reply.code(404).send(); }
  }
  return reply.type('image/jpeg').header('cache-control', 'max-age=3600').send(fs.createReadStream(out));
});

const webDir = path.resolve('dist/web');
if (fs.existsSync(webDir)) await app.register(fstatic, { root: webDir });

await app.listen({ port: PORT, host: '127.0.0.1' });
console.log(`Video Shrinker server on http://localhost:${PORT}`);
