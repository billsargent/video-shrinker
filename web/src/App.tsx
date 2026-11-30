import { useCallback, useEffect, useState } from 'react';

const api = async (u: string, body?: any) => {
  const r = await fetch('/api' + u, body !== undefined ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  if (!r.ok) { const t = await r.text(); let m = t; try { m = JSON.parse(t).message; } catch {} alert(m); throw new Error(m); }
  return r.json();
};
const fmtB = (b?: number) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let v = Math.abs(b);
  while (v >= 1024 && i < 4) { v /= 1024; i++; }
  return (b < 0 ? '-' : '') + v.toFixed(i > 2 ? 2 : 0) + ' ' + u[i];
};
const fmtD = (s?: number | null) => {
  if (!s || !isFinite(s)) return '—';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m ${Math.floor(s % 60)}s`;
};
const pct = (x?: number | null) => (x == null ? '—' : `${(x * 100).toFixed(0)}%`);
const base = (p: string) => p.split(/[\\/]/).pop();

export default function App() {
  const [tab, setTab] = useState('dash');
  const [st, setSt] = useState<any>(null);
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (e) => setSt(JSON.parse(e.data));
    es.onerror = () => setSt((s: any) => s && { ...s, offline: true });
    return () => es.close();
  }, []);
  const tabs = [['dash', 'Dashboard'], ['files', 'Files'], ['dupes', 'Duplicates'], ['settings', 'Settings']];
  return (
    <div className="app">
      <header>
        <h1>Video Shrinker</h1>
        <nav>{tabs.map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</nav>
        <span className={`pill ${!st || st.offline ? 'bad' : st.paused ? 'warn' : 'ok'}`}>
          {!st || st.offline ? 'server offline' : st.paused ? 'paused' : !st.inSchedule ? 'outside schedule' : 'running'}
        </span>
      </header>
      <main>
        {tab === 'dash' && <Dash st={st} />}
        {tab === 'files' && <Files />}
        {tab === 'dupes' && <Dupes />}
        {tab === 'settings' && <SettingsView />}
      </main>
    </div>
  );
}

function agg(groups: any[] = []) {
  const a = { total: 0, bytes: 0, pending: 0, queued: 0, queuedBytes: 0, pred: 0, encoding: 0, done: 0, saved: 0, skipped: 0, failed: 0 };
  for (const g of groups) {
    a.total += g.n; a.bytes += g.bytes || 0;
    if (g.status === 'new' || g.status === 'analyzing') a.pending += g.n;
    else if (g.status === 'analyzed') { a.queued += g.n; a.queuedBytes += g.bytes || 0; a.pred += g.pred || 0; }
    else if (g.status === 'encoding') a.encoding += g.n;
    else if (g.status === 'done') { a.done += g.n; a.saved += g.saved || 0; }
    else if (g.status === 'skipped') a.skipped += g.n;
    else if (g.status === 'failed') a.failed += g.n;
  }
  return a;
}

function Dash({ st }: { st: any }) {
  const [issues, setIssues] = useState<string[]>([]);
  useEffect(() => { api('/health').then((h) => setIssues(h.issues)).catch(() => {}); }, []);
  if (!st) return <p className="muted">Connecting…</p>;
  const a = agg(st.groups);
  const ctl = (action: string) => api('/control', { action });
  return (
    <>
      {issues.map((i) => <div key={i} className="pill bad" style={{ display: 'block', marginBottom: 8 }}>⚠ {i}</div>)}
      <div className="row">
        {st.paused ? <button className="primary" onClick={() => ctl('start')}>▶ Start / Resume</button> : <button onClick={() => ctl('pause')}>⏸ Pause (finish current)</button>}
        <button className="danger" onClick={() => confirm('Cancel running jobs now? They go back to the queue.') && ctl('stop')}>⏹ Stop now</button>
        <button onClick={() => api('/scan', {})} disabled={st.scanning}>{st.scanning ? 'Scanning…' : '🔍 Scan folders'}</button>
        {a.failed > 0 && <button onClick={() => api('/retry-failed', {})}>Retry {a.failed} failed</button>}
        {a.skipped > 0 && <button onClick={() => confirm(`Re-analyze ${a.skipped} skipped files with the current settings?`) && api('/requeue-skipped', {})}>Re-check {a.skipped} skipped</button>}
        {st.lowDisk && <span className="pill bad">Low disk space – encoding held</span>}
      </div>
      <div className="cards">
        <Card label="Videos" value={a.total.toLocaleString()} sub={fmtB(a.bytes)} />
        <Card label="Awaiting analysis" value={a.pending.toLocaleString()} sub={st.toHash ? `${st.toHash.toLocaleString()} to fingerprint` : ''} />
        <Card label="Queued to shrink" value={a.queued.toLocaleString()} sub={`${fmtB(a.queuedBytes)} · ~${fmtB(a.pred)} saving`} />
        <Card label="Done" value={a.done.toLocaleString()} sub={`${fmtB(a.saved)} saved`} good />
        <Card label="Skipped" value={a.skipped.toLocaleString()} sub="not worth it" />
        <Card label="ETA" value={fmtD(st.eta)} sub={st.encRate ? `${st.encRate.toFixed(1)}× realtime` : 'after first encode'} />
      </div>
      <h2>Active jobs</h2>
      {!st.jobs.length && <p className="muted">Nothing encoding right now.</p>}
      {st.jobs.map((j: any) => (
        <div className="job" key={j.id}>
          <div className="jobhead"><b>{j.name}</b><span className="muted">{j.stage} {j.speed && `· ${j.speed}`} · {fmtD((Date.now() - j.started) / 1000)}</span></div>
          <div className="bar"><div style={{ width: `${j.pct}%` }} /></div>
        </div>
      ))}
      <h2>Log</h2>
      <pre className="log">{st.log.slice().reverse().join('\n')}</pre>
    </>
  );
}
const Card = ({ label, value, sub, good }: any) => (
  <div className={`card ${good ? 'good' : ''}`}><div className="muted">{label}</div><div className="big">{value}</div><div className="muted small">{sub}</div></div>
);

const STATUSES = ['', 'new', 'analyzed', 'encoding', 'done', 'skipped', 'failed'];
function Files() {
  const [f, setF] = useState({ status: 'analyzed', q: '', sort: 'priority', dir: 'desc', offset: 0 });
  const [data, setData] = useState<any>({ rows: [], total: 0 });
  const load = useCallback(() => {
    const p = new URLSearchParams(Object.entries(f).map(([k, v]) => [k, String(v)]));
    api('/files?' + p).then(setData);
  }, [f]);
  useEffect(() => { load(); }, [load]);
  const act = async (id: number, action: string) => { await api(`/files/${id}`, { action }); load(); };
  const set = (p: any) => setF({ ...f, offset: 0, ...p });
  return (
    <>
      <div className="row">
        <select value={f.status} onChange={(e) => set({ status: e.target.value })}>{STATUSES.map((s) => <option key={s} value={s}>{s || 'all statuses'}</option>)}</select>
        <input placeholder="search path…" value={f.q} onChange={(e) => set({ q: e.target.value })} />
        <select value={f.sort} onChange={(e) => set({ sort: e.target.value })}>
          {['priority', 'size', 'pred_saving', 'bpp', 'duration', 'path', 'updated'].map((s) => <option key={s}>{s}</option>)}
        </select>
        <button onClick={() => set({ dir: f.dir === 'asc' ? 'desc' : 'asc' })}>{f.dir === 'asc' ? '↑' : '↓'}</button>
        <span className="muted">{data.total.toLocaleString()} files</span>
        <button disabled={f.offset === 0} onClick={() => setF({ ...f, offset: Math.max(0, f.offset - 100) })}>‹</button>
        <button disabled={f.offset + 100 >= data.total} onClick={() => setF({ ...f, offset: f.offset + 100 })}>›</button>
        <button onClick={load}>↻</button>
      </div>
      <table>
        <thead><tr><th>File</th><th>Codec</th><th>Res</th><th>Length</th><th>Size</th><th>bpp</th><th>Pred.</th><th>Status</th><th>Result / reason</th><th /></tr></thead>
        <tbody>
          {data.rows.map((r: any) => (
            <tr key={r.id}>
              <td title={r.path} className="name">{base(r.path)}</td>
              <td>{r.codec}</td>
              <td>{r.width ? `${r.width}×${r.height}` : ''}</td>
              <td>{fmtD(r.duration)}</td>
              <td>{fmtB(r.size)}</td>
              <td>{r.bpp?.toFixed(3)}</td>
              <td>{pct(r.pred_saving)}</td>
              <td><span className={`tag ${r.status}`}>{r.status}{r.decision === 'sample' && r.status === 'analyzed' ? ' (test)' : ''}</span></td>
              <td className="small">{r.status === 'done' ? `${fmtB(r.orig_size)} → ${fmtB(r.new_size)} · ${r.encoder} q${r.quality}${r.vmaf ? ` · VMAF ${r.vmaf.toFixed(1)}` : ''}` : r.error || r.reason}</td>
              <td className="acts">
                <button title="Force encode" onClick={() => act(r.id, 'encode')}>▶</button>
                <button title="Skip" onClick={() => act(r.id, 'skip')}>✕</button>
                <button title="Re-analyze" onClick={() => act(r.id, 'reanalyze')}>↻</button>
                <button title="Show in Explorer" onClick={() => api(`/reveal/${r.id}`, {})}>📂</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function Dupes() {
  const [groups, setGroups] = useState<any[] | null>(null);
  const load = () => api('/dupes').then(setGroups);
  useEffect(() => { load(); }, []);
  const keep = async (g: any, keepId: number) => {
    const rm = g.files.filter((f: any) => f.id !== keepId);
    if (!confirm(`Keep ${base(g.files.find((f: any) => f.id === keepId).path)} and remove ${rm.length} other(s)?\n(Uses the "originals" setting: Recycle Bin or move folder.)`)) return;
    const r = await api('/dupes/remove', { ids: rm.map((f: any) => f.id) });
    if (r.errors.length) alert(r.errors.join('\n'));
    load();
  };
  if (!groups) return <p className="muted">Loading…</p>;
  const waste = groups.reduce((a, g) => a + g.waste, 0);
  return (
    <>
      <div className="row">
        <span>{groups.length} groups · {fmtB(waste)} reclaimable</span>
        <button onClick={async () => { await api('/dupes/rebuild', {}); load(); }}>Rebuild now</button>
      </div>
      {!groups.length && <p className="muted">No duplicates found yet. Fingerprinting runs after analysis (enable “duplicates” in Settings).</p>}
      {groups.slice(0, 200).map((g, i) => (
        <div className="dgroup" key={i}>
          <div className="muted small">Reclaimable {fmtB(g.waste)}</div>
          <div className="dfiles">
            {g.files.map((f: any) => (
              <div className="dfile" key={f.id}>
                <img loading="lazy" src={`/api/thumb/${f.id}`} alt="" />
                <div className="name" title={f.path}>{base(f.path)}</div>
                <div className="small muted">{f.width}×{f.height} · {f.codec} · {fmtD(f.duration)} · {fmtB(f.size)}</div>
                <div className="small">{f.kind === 'exact' ? 'exact copy' : `${pct(f.sim)} match`}</div>
                <div className="row"><button className="primary" onClick={() => keep(g, f.id)}>Keep this</button><button onClick={() => api(`/reveal/${f.id}`, {})}>📂</button></div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

function PathInput({ value, onChange, kind = 'folder', title, placeholder }: { value: string; onChange: (v: string) => void; kind?: 'folder' | 'file'; title: string; placeholder?: string }) {
  const [busy, setBusy] = useState(false);
  const browse = async () => {
    setBusy(true);
    try { const r = await api('/pick', { kind, title, start: value }); if (r.path) onChange(r.path); } finally { setBusy(false); }
  };
  return (
    <div className="pathin">
      <input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      <button type="button" onClick={browse} disabled={busy}>{busy ? 'Waiting for dialog…' : 'Browse…'}</button>
    </div>
  );
}

function SettingsView() {
  const [s, setS] = useState<any>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { api('/settings').then(setS); }, []);
  if (!s) return <p className="muted">Loading…</p>;
  const set = (k: string, v: any) => { setS({ ...s, [k]: v }); setSaved(false); };
  const num = (k: string, step = 1) => <input type="number" step={step} value={s[k]} onChange={(e) => set(k, +e.target.value)} />;
  const chk = (k: string) => <input type="checkbox" checked={s[k]} onChange={(e) => set(k, e.target.checked)} />;
  const save = async () => { setS(await api('/settings', s)); setSaved(true); };
  return (
    <div className="settings">
      <fieldset><legend>Folders to process</legend>
        {s.folders.map((f: string, i: number) => (
          <div className="row" key={i} style={{ marginBottom: 0 }}>
            <PathInput value={f} title="Choose a folder of videos" onChange={(v) => set('folders', s.folders.map((x: string, j: number) => (j === i ? v : x)))} />
            <button className="danger" onClick={() => set('folders', s.folders.filter((_: string, j: number) => j !== i))}>Remove</button>
          </div>
        ))}
        <div><button onClick={async () => { const r = await api('/pick', { kind: 'folder', title: 'Add a folder of videos' }); if (r.path && !s.folders.includes(r.path)) set('folders', [...s.folders, r.path]); }}>+ Add folder…</button></div>
      </fieldset>
      <fieldset><legend>Encoding</legend>
        <label>Encoder<select value={s.encoder} onChange={(e) => set('encoder', e.target.value)}>
          <option value="hevc_amf">HEVC – AMD GPU (fast)</option><option value="libx265">HEVC – x265 CPU (smaller, slower)</option><option value="libsvtav1">AV1 – SVT CPU (smallest, slowest)</option>
        </select></label>
        {(['hevc_amf', 'libx265', 'libsvtav1'] as const).map((e) => (
          <label key={e}>Quality {e} <span className="muted small">(lower = better/larger)</span>
            <input type="number" value={s.quality[e]} onChange={(ev) => set('quality', { ...s.quality, [e]: +ev.target.value })} /></label>
        ))}
        <label>Container<select value={s.container} onChange={(e) => set('container', e.target.value)}><option value="mkv">MKV (keeps subtitles)</option><option value="mp4">MP4</option></select></label>
        <label>Minimum saving to keep result (%)<input type="number" value={Math.round(s.minSaving * 100)} onChange={(e) => set('minSaving', +e.target.value / 100)} /></label>
        <label>Ignore files smaller than (MB){num('minSizeMB')}</label>
      </fieldset>
      <fieldset><legend>Smart sampling</legend>
        <label>{chk('useSampling')} Test-encode borderline files and check quality with VMAF</label>
        <label>VMAF target (90 = fine, 95 = near-identical){num('vmafTarget')}</label>
        <label>{chk('tryX265')} Also try x265 on borderline files and use whichever is smaller</label>
      </fieldset>
      <fieldset><legend>Originals</legend>
        <label>After a successful encode<select value={s.originals} onChange={(e) => set('originals', e.target.value)}>
          <option value="recycle">Send original to Recycle Bin</option><option value="move">Move original to folder</option><option value="replace">Replace (delete original)</option>
        </select></label>
        {s.originals === 'move' && <label>Move originals to<PathInput value={s.moveDir} title="Choose where to move originals" onChange={(v) => set('moveDir', v)} /></label>}
      </fieldset>
      <fieldset><legend>Performance & schedule</legend>
        <label>Simultaneous encodes{num('encodeConcurrency')}</label>
        <label>Simultaneous analysis jobs{num('analyzeConcurrency')}</label>
        <label>{chk('waitForAnalysis')} Wait until all files are analyzed before encoding (best ordering)</label>
        <label>Keep at least this much free disk (GB){num('minFreeGB')}</label>
        <label>{chk('scheduleOn')} Only run between hours</label>
        {s.scheduleOn && <div className="row">{num('scheduleStart')} to {num('scheduleEnd')} <span className="muted small">(24h, e.g. 22 → 7)</span></div>}
      </fieldset>
      <fieldset><legend>Duplicates</legend>
        <label>{chk('dupes')} Fingerprint videos to find duplicates</label>
        <label>Similarity threshold (0–1){num('dupeThreshold', 0.05)}</label>
      </fieldset>
      <fieldset><legend>Tools</legend>
        <label>ffmpeg.exe <span className="muted small">(blank = use PATH)</span><PathInput kind="file" value={s.ffmpegPath} placeholder="ffmpeg" title="Locate ffmpeg.exe" onChange={(v) => set('ffmpegPath', v)} /></label>
        <label>ffprobe.exe <span className="muted small">(blank = use PATH)</span><PathInput kind="file" value={s.ffprobePath} placeholder="ffprobe" title="Locate ffprobe.exe" onChange={(v) => set('ffprobePath', v)} /></label>
      </fieldset>
      <label>Extensions<input value={s.extensions.join(', ')} onChange={(e) => set('extensions', e.target.value.split(/[,\s]+/).filter(Boolean))} /></label>
      <div className="row"><button className="primary" onClick={save}>Save settings</button>{saved && <span className="pill ok">saved</span>}</div>
    </div>
  );
}
