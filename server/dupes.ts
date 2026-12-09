import { q, tx } from './db.js';
import { getSettings } from './settings.js';

const pc = (x: number) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
};

/** Fraction of A's frames that have a near-identical frame (<=10 bits) somewhere in B. */
const MIN_FRAMES = 8; // fewer usable keyframes than this = not enough evidence for a fuzzy match
const MAX_DIST = 8; // bits (of 64) two frames may differ by and still count as the same picture

/**
 * How much of A appears in B *in the same order*. Each A frame is paired with its closest B frame; only the
 * longest in-order run of those pairings counts. Real copies/clips line up in sequence; different videos that
 * merely share similar-looking shots (same room, series, studio) match scattered frames out of order and score low.
 */
function contain(a: Uint32Array, b: Uint32Array) {
  const seq: number[] = [];
  for (let i = 0; i < a.length; i += 2) {
    let best = MAX_DIST + 1, bj = -1;
    for (let j = 0; j < b.length; j += 2) {
      const d = pc(a[i] ^ b[j]) + pc(a[i + 1] ^ b[j + 1]);
      if (d < best) { best = d; bj = j; if (d === 0) break; }
    }
    if (bj >= 0) seq.push(bj);
  }
  // Longest non-decreasing subsequence of matched positions in B (patience sorting, O(n log n)).
  const tails: number[] = [];
  for (const x of seq) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tails[m] <= x) lo = m + 1; else hi = m; }
    tails[lo] = x;
  }
  return tails.length >= 6 ? tails.length / (a.length / 2) : 0;
}

function bandKeys(a: Uint32Array) {
  const s = new Set<number>();
  for (let i = 0; i < a.length; i += 2) {
    const hi = a[i], lo = a[i + 1];
    s.add(hi >>> 16); s.add(65536 + (hi & 0xffff)); s.add(131072 + (lo >>> 16)); s.add(196608 + (lo & 0xffff));
  }
  return s;
}

export async function buildDupes(progress: (stage: string, pct: number) => void = () => {}, alive: () => boolean = () => true) {
  // Hand control back to the event loop every ~40 ms so the API and dashboard stay responsive during long rebuilds.
  let last = Date.now();
  const breathe = async () => { if (Date.now() - last > 40) { await new Promise((r) => setImmediate(r)); last = Date.now(); } };
  progress('Loading fingerprints', 0);
  const thr = getSettings().dupeThreshold;
  const rows = q.all("SELECT id,size,qhash,hashes,duration,path FROM files WHERE status NOT IN ('failed')");
  const dur = new Map<number, number>(rows.map((r) => [r.id, +r.duration || 0]));
  // Short files named like openings/endings are shared material by definition – never fuzzy-match them
  // (exact copies are still caught above via the file fingerprint).
  const OPED = /(^|[^a-z])(nc)?(op|ed)\s?\d*([^a-z]|$)|opening|ending|creditless/i;
  const isOpEd = (r: any) => (+r.duration || 0) <= 180 && OPED.test(String(r.path).split(/[\\/]/).pop() || '');
  const clips: { short: number; long: number; s: number }[] = [];
  const parent = new Map<number, number>();
  const find = (x: number): number => { while (parent.get(x) !== x) { const p = parent.get(x)!; parent.set(x, parent.get(p)!); x = p; } return x; };
  const uni = (a: number, b: number) => { a = find(a); b = find(b); if (a !== b) parent.set(a, b); };
  const ignored = new Set(q.all('SELECT a,b FROM dupe_ignore').map((r) => `${r.a}-${r.b}`));
  const ign = (x: number, y: number) => ignored.has(x < y ? `${x}-${y}` : `${y}-${x}`);
  const sim = new Map<number, number>(), kind = new Map<number, string>();
  const mark = (id: number, v: number, k: string) => { if (v > (sim.get(id) ?? 0)) sim.set(id, v); if (k === 'similar' || !kind.has(id)) kind.set(id, k); };
  for (const r of rows) parent.set(r.id, r.id);

  // Exact copies
  const exact = new Map<string, number>();
  for (const r of rows) {
    if (!r.qhash) continue;
    const k = `${r.size}:${r.qhash}`, o = exact.get(k);
    if (o !== undefined && !ign(o, r.id)) { uni(o, r.id); mark(o, 1, 'exact'); mark(r.id, 1, 'exact'); } else exact.set(k, r.id);
  }

  // Perceptual: LSH on 16-bit bands of each frame hash to find candidates, then score containment.
  const H = new Map<number, Uint32Array>();
  let ri = 0;
  for (const r of rows) {
    if ((++ri & 63) === 0) { progress('Loading fingerprints', (ri / rows.length) * 10); await breathe(); }
    if (!r.hashes || isOpEd(r)) continue;
    const b = r.hashes as Uint8Array;
    const a = new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    const f: number[] = [];
    for (let i = 0; i < a.length; i += 2) if (a[i] || a[i + 1]) f.push(a[i], a[i + 1]);
    if (f.length >= MIN_FRAMES * 2) H.set(r.id, Uint32Array.from(f));
  }
  progress('Indexing fingerprints', 10);
  const keys = new Map<number, Set<number>>(), idx = new Map<number, number[]>();
  for (const [id, a] of H) {
    await breathe();
    const ks = bandKeys(a);
    keys.set(id, ks);
    for (const k of ks) { let l = idx.get(k); if (!l) idx.set(k, (l = [])); l.push(id); }
  }
  const done = new Set<string>();
  let k = 0;
  for (const [id, a] of H) {
    if (!alive()) throw new Error('cancelled'); // library switched: stop before touching the new database
    progress('Comparing videos', 15 + (80 * k++) / Math.max(1, H.size));
    await breathe();
    const cnt = new Map<number, number>();
    for (const k of keys.get(id)!) {
      const l = idx.get(k)!;
      if (l.length > 300) continue; // ubiquitous band value, not informative
      for (const o of l) if (o !== id) cnt.set(o, (cnt.get(o) ?? 0) + 1);
    }
    for (const [o, c] of cnt) {
      await breathe(); // a single file can have many candidates; each comparison is the expensive part
      const b = H.get(o)!;
      if (c < Math.max(3, Math.min(a.length, b.length) / 2 * 0.15)) continue;
      const key = id < o ? `${id}-${o}` : `${o}-${id}`;
      if (done.has(key) || ignored.has(key)) continue;
      done.add(key);
      const da = dur.get(id) || 0, db = dur.get(o) || 0;
      const sameLength = da && db && Math.min(da, db) / Math.max(da, db) >= 0.85;
      if (sameLength) {
        // Re-encode / copy: must match in BOTH directions. Episodes that merely share an opening + ending
        // (~3 of 24 minutes) score low here, so a series can no longer collapse into one group.
        const s = Math.min(contain(a, b), contain(b, a));
        if (s >= thr) { uni(id, o); mark(id, s, 'similar'); mark(o, s, 'similar'); }
      } else {
        // Clip cut from a longer video: decided after the loop, once we know how common the clip is.
        const [short, long, sa, sb] = da <= db ? [id, o, a, b] : [o, id, b, a];
        const s = contain(sa, sb);
        if (s >= thr) clips.push({ short, long, s });
      }
    }
  }

  // A short video found inside 2+ different longer videos is shared material (opening, ending, studio intro),
  // not a duplicate – e.g. an NCOP file is "contained" in every episode of its season. Skip those entirely.
  const hosts = new Map<number, Set<number>>();
  for (const c of clips) { let h = hosts.get(c.short); if (!h) hosts.set(c.short, (h = new Set())); h.add(c.long); }
  for (const c of clips) {
    if (hosts.get(c.short)!.size >= 2) continue;
    uni(c.short, c.long); mark(c.short, c.s, 'clip'); mark(c.long, c.s, 'clip');
  }

  if (!alive()) throw new Error('cancelled');
  progress('Saving groups', 97);
  const groups = new Map<number, number[]>();
  for (const r of rows) { const g = find(r.id); let l = groups.get(g); if (!l) groups.set(g, (l = [])); l.push(r.id); }
  let n = 0;
  tx(() => {
    q.run('DELETE FROM dupes');
    for (const m of groups.values()) if (m.length > 1) { n++; for (const id of m) q.run('INSERT INTO dupes VALUES(?,?,?,?)', n, id, sim.get(id) ?? 0, kind.get(id) ?? 'similar'); }
  });
  return n;
}

/** Pick which file to keep in each group: highest resolution, then longest, then highest bitrate, then largest. */
export function autoPlan(mode: 'exact' | 'all') {
  const rows = q.all(`SELECT d.grp,d.kind,f.id,f.size,COALESCE(f.out_width,f.width) width,COALESCE(f.out_height,f.height) height,f.duration,f.bitrate,f.status FROM dupes d JOIN files f ON f.id=d.file_id`);
  const groups = new Map<number, any[]>();
  for (const r of rows) { let g = groups.get(r.grp); if (!g) groups.set(r.grp, (g = [])); g.push(r); }
  const remove: number[] = [];
  let bytes = 0, n = 0;
  for (const g of groups.values()) {
    if (g.length < 2 || (mode === 'exact' && g.some((f) => f.kind !== 'exact'))) continue;
    if (g.some((f) => f.status === 'encoding' || f.status === 'analyzing')) continue;
    g.sort((a, b) => (b.width * b.height - a.width * a.height) || (b.duration - a.duration) || (b.bitrate - a.bitrate) || (b.size - a.size));
    n++;
    for (const f of g.slice(1)) { remove.push(f.id); bytes += f.size; }
  }
  return { groups: n, remove, bytes };
}
