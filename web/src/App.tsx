import { useCallback, useEffect, useRef, useState } from 'react';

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
const fmtT = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const pct = (x?: number | null) => (x == null ? '—' : `${(x * 100).toFixed(0)}%`);
const base = (p: string) => p?.split(/[\\/]/).pop();
/** Actual resolution; "source → output" when the encode changed it. */
const resText = (r: any) => {
  if (!r.width) return '';
  const src = `${r.width}×${r.height}`, now = r.out_height ? `${r.out_width}×${r.out_height}` : src;
  return now === src ? src : `${src} → ${now}`;
};
const n0 = (x: any) => +x || 0;

type PlayFn = (f: any) => void;

/** Header dropdown: shows the open library, switches to another, or opens the manager. */
function LibrarySwitcher({ st }: { st: any }) {
  const [libs, setLibs] = useState<any[]>([]);
  const [manage, setManage] = useState(false);
  const cur = st?.library;
  const refresh = () => api('/libraries').then((d) => setLibs(d.libraries)).catch(() => {});
  useEffect(() => { refresh(); }, [cur?.id]);
  useEffect(() => { if (cur?.name) document.title = `Video Shrinker – ${cur.name}`; }, [cur?.name]);
  const switchTo = async (id: string) => {
    if (!id || id === cur?.id) return;
    const running = st?.jobs?.length || 0;
    if (running && !confirm(`Cancel ${running} running job(s)? They'll be re-queued and resume when you come back to this library.`)) return;
    await api(`/libraries/${id}/switch`, { cancelRunning: true });
    location.reload(); // every tab, setting and list now comes from the other library
  };
  return (
    <>
      <select className="libsel" title="Library" value={cur?.id || ''} disabled={!!st?.switching}
        onChange={(e) => (e.target.value === '__manage' ? setManage(true) : switchTo(e.target.value))}>
        {libs.map((l) => <option key={l.id} value={l.id}>📚 {l.name}</option>)}
        <option value="__manage">Manage libraries…</option>
      </select>
      {st?.switching && <span className="pill warn">switching…</span>}
      {manage && <LibraryManager libs={libs} refresh={refresh} onSwitch={switchTo} onClose={() => { setManage(false); refresh(); }} />}
    </>
  );
}

function LibraryManager({ libs, refresh, onSwitch, onClose }: { libs: any[]; refresh: () => void; onSwitch: (id: string) => void; onClose: () => void }) {
  const [name, setName] = useState('');
  const [copy, setCopy] = useState(true);
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, []);
  const create = async () => { await api('/libraries', { name, copySettings: copy }); setName(''); refresh(); };
  const importDb = async () => {
    const p = await api('/pick', { kind: 'db', title: "Choose another install's vr.db (in its data folder)" });
    if (!p.path) return;
    const n = prompt('Name for the imported library:', name || 'Imported');
    if (n == null) return;
    await api('/libraries', { name: n, importDb: p.path }); refresh();
  };
  return (
    <div className="modal" onClick={onClose}>
      <div className="modalbox help" onClick={(e) => e.stopPropagation()}>
        <div className="row"><b className="grow">Libraries</b><button onClick={onClose}>✕</button></div>
        <p className="muted small">Each library is a separate set of folders with its own settings, queue, history, duplicates and log. One is open at a time;
          switching cancels running jobs (they're re-queued) and everything resumes where it left off when you come back.</p>
        <table>
          <thead><tr><th>Library</th><th>Files</th><th>Done</th><th>To do</th><th>Saved</th><th /></tr></thead>
          <tbody>{libs.map((l) => (
            <tr key={l.id}>
              <td><b>{l.name}</b>{l.active && <span className="pill ok" style={{ marginLeft: 8 }}>open</span>}</td>
              <td>{n0(l.counts?.files).toLocaleString()}</td><td>{n0(l.counts?.done).toLocaleString()}</td><td>{n0(l.counts?.todo).toLocaleString()}</td><td>{fmtB(l.counts?.saved)}</td>
              <td className="acts">
                {!l.active && <button onClick={() => onSwitch(l.id)}>Open</button>}
                <button onClick={async () => { const n = prompt('New name:', l.name); if (n) { await fetch(`/api/libraries/${l.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: n }) }); refresh(); } }}>Rename</button>
                {!l.active && l.id !== 'main' && <button className="danger" onClick={async () => {
                  if (prompt(`Delete library "${l.name}"? This removes its settings, history and duplicate data (your video files are not touched).\nType the library name to confirm:`) !== l.name) return;
                  const r = await fetch(`/api/libraries/${l.id}`, { method: 'DELETE' }); if (!r.ok) alert((await r.json()).message); refresh();
                }}>Delete</button>}
              </td>
            </tr>))}</tbody>
        </table>
        <h4>New library</h4>
        <div className="row">
          <input className="grow" placeholder="Name, e.g. Anime or Movies" value={name} onChange={(e) => setName(e.target.value)} />
          <label className="small"><input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} /> copy settings from the open library (not its folders)</label>
          <button className="primary" disabled={!name.trim()} onClick={create}>Create</button>
        </div>
        <div className="row"><button onClick={importDb}>Import from another install…</button>
          <span className="muted small">Copies that install's <code>data\vr.db</code> in as a new library (stop that copy of the app first).</span></div>
      </div>
    </div>
  );
}

export default function App() {
  // Tab lives in the URL hash (#files, #dupes, …) so tabs can be linked, bookmarked and survive a refresh.
  const [tab, setTabState] = useState(() => location.hash.slice(1).split('?')[0] || 'dash');
  const setTab = (t: string) => { setTabState(t); history.replaceState(null, '', t === 'dash' ? location.pathname : `#${t}`); };
  useEffect(() => { const h = () => setTabState(location.hash.slice(1).split('?')[0] || 'dash'); addEventListener('hashchange', h); return () => removeEventListener('hashchange', h); }, []);
  const [st, setSt] = useState<any>(null);
  const [playing, setPlaying] = useState<any>(null);
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (e) => setSt(JSON.parse(e.data));
    es.onerror = () => setSt((s: any) => s && { ...s, offline: true });
    return () => es.close();
  }, []);
  const anyOn = st && Object.values(st.run || {}).some(Boolean);
  const tabs: [string, string, any?][] = [['dash', 'Dashboard'], ['files', 'Files'], ['health', 'Health', st?.sum?.broken], ['dupes', 'Duplicates'], ['insights', 'Insights'], ['settings', 'Settings']];
  return (
    <div className="app">
      <header>
        <h1>Video Shrinker</h1>
        <LibrarySwitcher st={st} />
        <nav>{tabs.map(([k, l, badge]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}{badge ? <span className="badge">{badge}</span> : null}</button>)}</nav>
        <span className={`pill ${!st || st.offline ? 'bad' : !anyOn ? 'warn' : 'ok'}`}>
          {!st || st.offline ? 'server offline' : !anyOn ? 'idle' : !st.inSchedule ? 'waiting for schedule' : 'working'}
        </span>
      </header>
      <main>
        {tab === 'dash' && <Dash st={st} onPlay={setPlaying} />}
        {tab === 'files' && <Files onPlay={setPlaying} />}
        {tab === 'health' && <Health st={st} onPlay={setPlaying} />}
        {tab === 'dupes' && <Dupes st={st} onPlay={setPlaying} />}
        {tab === 'insights' && <Insights />}
        {tab === 'settings' && <SettingsView />}
      </main>
      {playing && <Player f={playing} onClose={() => setPlaying(null)} />}
    </div>
  );
}

// ───────────────────────── Dashboard ─────────────────────────

function Progress({ v, max, cls = '' }: { v: number; max: number; cls?: string }) {
  const p = max ? Math.min(100, (v / max) * 100) : 0;
  return <div className={`bar ${cls}`}><div style={{ width: `${p}%` }} /></div>;
}

function Step({ n, title, desc, on, phase, done, total, children, disabled, onAction, actionLabel }: any) {
  const ctl = (action: string) => api('/control', { action, phase });
  const complete = total > 0 && done >= total;
  return (
    <div className={`step ${on ? 'active' : ''} ${complete ? 'complete' : ''}`}>
      <div className="stephead"><span className="num">{complete ? '✓' : n}</span><b>{title}</b>{on && <span className="pulse" />}</div>
      <div className="muted small">{desc}</div>
      {total != null && <><Progress v={done} max={total} /><div className="small">{n0(done).toLocaleString()} / {n0(total).toLocaleString()}</div></>}
      <div className="stepbody">{children}</div>
      {onAction ? <button className="primary" disabled={disabled} onClick={onAction}>{actionLabel}</button>
        : on ? <button onClick={() => ctl('pause')}>⏸ Pause</button>
        : <button className="primary" disabled={disabled} onClick={() => ctl('start')}>▶ {complete ? 'Run again' : 'Start'}</button>}
    </div>
  );
}

function Dash({ st, onPlay }: { st: any; onPlay: PlayFn }) {
  const [issues, setIssues] = useState<string[]>([]);
  const [showLog, setShowLog] = useState(false); // hooks must stay above the early return below
  useEffect(() => { api('/health').then((h) => setIssues(h.issues)).catch(() => {}); }, []);
  if (!st) return <p className="muted">Connecting…</p>;
  const s = st.sum;
  const total = n0(s.total), pending = n0(s.pending), ready = n0(s.ready);
  const encDone = n0(s.done), encQueue = n0(s.toEncode) + n0(s.toTest) + n0(s.toAudio) + n0(s.encoding);
  const heavy = st.jobs.filter((j: any) => j.kind === 'encode' || j.kind === 'repair');  const light = st.jobs.filter((j: any) => j.kind !== 'encode' && j.kind !== 'repair');
  return (
    <>
      {issues.map((i) => <div key={i} className="alert">⚠ {i}</div>)}
      <div className="row">
        <button className="primary" onClick={() => api('/control', { action: 'start', phase: 'all' })}>▶ Run all steps</button>
        <button onClick={() => api('/control', { action: 'pause', phase: 'all' })}>⏸ Pause all</button>
        <button className="danger" onClick={() => confirm('Cancel running jobs now? They go back to the queue.') && api('/control', { action: 'stop' })}>⏹ Stop now</button>
        {n0(s.failed) > 0 && <button onClick={() => api('/retry-failed', {})}>Retry {s.failed} failed</button>}
        {n0(s.skipped) > 0 && <button onClick={() => confirm(`Re-analyze ${s.skipped} skipped files with the current settings?`) && api('/requeue-skipped', {})}>Re-check {s.skipped} skipped</button>}
        {st.lowDisk && <span className="pill bad">Low disk space – encoding held</span>}
        {!st.inSchedule && <span className="pill warn">Outside schedule hours</span>}
      </div>

      <div className="pipeline">
        <Step n={1} title="Load files" desc="Find videos in your folders" done={total} total={undefined}
          onAction={() => api('/scan', {})} disabled={st.scanning || !st.folders} actionLabel={st.scanning ? `Loading… ${st.scanFound.toLocaleString()}` : '📂 Load files'}>
          <div className="big">{total.toLocaleString()}</div>
          <div className="muted small">{fmtB(s.bytes)} · {st.folders} folder{st.folders === 1 ? '' : 's'}</div>
        </Step>
        <Step n={2} title="Analyze" desc="Probe, predict savings, detect problems" phase="analyze" on={st.run.analyze} done={total - pending} total={total}>
          <div className="chips">
            <span className="chip enc">{n0(s.toEncode)} encode</span><span className="chip test">{n0(s.toTest)} test</span>
            <span className="chip audio">{n0(s.toAudio)} audio</span><span className="chip skip">{n0(s.skipped)} skip</span>
            {n0(s.broken) > 0 && <span className="chip bad">{s.broken} problems</span>}
          </div>
        </Step>
        <Step n={3} title="Fingerprint" desc="Keyframe hashes for duplicate detection" phase="hash" on={st.run.hash} done={n0(s.hashed)} total={ready} disabled={!st.dupesOn}>
          {!st.dupesOn && <div className="muted small">Disabled in settings</div>}
          {st.buildingDupes && <div className="small">Grouping duplicates… {Math.round(st.dupeProgress?.pct || 0)}%</div>}
        </Step>
        <Step n={4} title="Health check" desc="Optional: decode every frame to find hidden corruption (slow)" phase="check" on={st.run.check} done={n0(s.checked)} total={ready} />
        <Step n={5} title="Encode" desc="Shrink queued files, most space saved per minute of encoding first" phase="encode" on={st.run.encode} done={encDone} total={encDone + encQueue}>
          <div className="small"><b className="good">{fmtB(s.saved)}</b> saved · ~{fmtB(s.pred)} to go</div>
          <div className="muted small">ETA {fmtD(st.eta)}{st.encRate ? ` · ${st.encRate.toFixed(1)}× realtime` : ''}</div>
        </Step>
      </div>

      <h2>Working on</h2>
      {!st.jobs.length && <p className="muted">Nothing running. Start a step above.</p>}
      <div className="jobs">
        {heavy.map((j: any) => (
          <div className="job big" key={j.id}>
            <img src={`/api/thumb/${j.id}`} alt="" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
            <div className="jobinfo">
              <div className="jobhead"><span className={`kind ${j.kind}`}>{j.kind}</span><b className="name" title={j.name}>{j.name}</b></div>
              <div className="muted small">{j.stage}</div>
              <Progress v={j.pct} max={100} />
              <div className="small muted">{j.pct.toFixed(0)}%{j.speed && ` · ${j.speed}`} · {fmtD((Date.now() - j.started) / 1000)}</div>
            </div>
          </div>
        ))}
      </div>
      {light.length > 0 && <div className="muted small ljhead">Analysis / fingerprint / health workers ({light.length})</div>}
      {/* Fixed-height box that scrolls on its own, oldest job first: the log below never moves as jobs come and go. */}
      {light.length > 0 && <div className="lightjobs">
        {light.slice().sort((a: any, b: any) => a.started - b.started || a.id - b.id).map((j: any) => (
          <div className="ljob" key={j.id}><span className={`kind ${j.kind}`}>{j.kind}</span><span className="name">{j.name}</span><span className="muted small">{j.stage}</span><Progress v={j.pct} max={100} cls="thin" /></div>
        ))}
      </div>}
      <div className="row acthead"><h2 className="grow">Activity</h2><button onClick={() => setShowLog(true)}>Full log…</button></div>
      {showLog && <LogView onClose={() => setShowLog(false)} />}
      <pre className="log">{st.log.slice().reverse().join('\n')}</pre>
    </>
  );
}

// ───────────────────────── Files ─────────────────────────

const STATUSES = ['', 'new', 'analyzed', 'encoding', 'done', 'skipped', 'broken', 'failed'];
const DECISIONS = ['', 'encode', 'sample', 'audio', 'repair'];
function Files({ onPlay }: { onPlay: PlayFn }) {
  const hq = new URLSearchParams(location.hash.split('?')[1] || ''); // e.g. #files?status=done
  const [f, setF] = useState({ status: hq.get('status') ?? 'analyzed', decision: hq.get('decision') ?? '', q: '', sort: hq.get('sort') ?? 'priority', dir: 'desc', offset: 0 });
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
        <select value={f.decision} onChange={(e) => set({ decision: e.target.value })}>{DECISIONS.map((s) => <option key={s} value={s}>{s || 'any plan'}</option>)}</select>
        <input placeholder="search path…" value={f.q} onChange={(e) => set({ q: e.target.value })} />
        <select value={f.sort} onChange={(e) => set({ sort: e.target.value })}>
          {['priority', 'size', 'pred_saving', 'bpp', 'abitrate', 'duration', 'path', 'done_at', 'updated'].map((s) => <option key={s}>{s}</option>)}
        </select>
        <button onClick={() => set({ dir: f.dir === 'asc' ? 'desc' : 'asc' })}>{f.dir === 'asc' ? '↑' : '↓'}</button>
        <span className="muted">{data.total.toLocaleString()} files</span>
        <button disabled={f.offset === 0} onClick={() => setF({ ...f, offset: Math.max(0, f.offset - 100) })}>‹</button>
        <button disabled={f.offset + 100 >= data.total} onClick={() => setF({ ...f, offset: f.offset + 100 })}>›</button>
        <button onClick={load}>↻</button>
      </div>
      <table>
        <thead><tr><th /><th>File</th><th>Video</th><th>Audio</th><th>Length</th><th>Size</th><th>Pred.</th><th>Status</th><th>Result / reason</th><th /></tr></thead>
        <tbody>
          {data.rows.map((r: any) => (
            <tr key={r.id}>
              <td><button className="play" title="Play / compare" onClick={() => onPlay(r)}>▶</button></td>
              <td title={r.path} className="name">{base(r.path)}</td>
              <td className="small">{r.codec} {resText(r)} <span className="muted">{r.bpp ? r.bpp.toFixed(3) + ' bpp' : ''}</span></td>
              <td className="small"><AudioCell r={r} /></td>
              <td>{fmtD(r.duration)}</td>
              <td>{fmtB(r.size)}</td>
              <td>{pct(r.pred_saving)}</td>
              <td><span className={`tag ${r.status}`}>{r.status}{r.status === 'analyzed' && r.decision !== 'encode' ? ` · ${r.decision}` : ''}</span></td>
              <td className="small">{r.status === 'done'
                ? `${fmtB(r.orig_size)} → ${fmtB(r.new_size)} (−${pct(1 - r.new_size / r.orig_size)}) · ${r.encoder}${r.quality ? ` q${r.quality}` : ''}${r.vmaf ? ` · VMAF ${r.vmaf.toFixed(1)}` : ''}`
                : r.error || r.health_issue || r.reason}{r.track_notes && <div className={r.track_notes.includes('⚠') ? 'warnc' : 'muted'}>{r.track_notes}</div>}</td>
              <td className="acts">
                <button title="Force encode" onClick={() => act(r.id, 'encode')}>⚡</button>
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

/** Per-track audio summary: e.g. "jpn flac→opus ✓  eng aac ✗" with the reasons on hover. */
function AudioCell({ r }: { r: any }) {
  let plan: any[] = [];
  try { plan = r.audio_plan ? JSON.parse(r.audio_plan) : []; } catch {}
  if (!plan.length) return <span className={r.audio_lossless || r.abitrate > 400000 ? 'warnc' : ''}>{r.acodec ? `${r.acodec} ${Math.round((r.abitrate || 0) / 1000)}k` : '—'}</span>;
  return <span className="atracks">{plan.map((p) => (
    <span key={p.aidx} className={`atrack ${p.keep ? (p.reencode ? 'shrink' : 'keep') : 'drop'}`} title={`${p.why}${p.heard ? ` · heard: ${p.heard}` : ''}${p.reencode ? ` · re-encode to ${Math.round(p.target / 1000)}k` : ''}`}>
      {p.lang}{p.heard ? '🎧' : ''}{p.keep ? (p.reencode ? ' ↓' : ' ✓') : ' ✗'}
    </span>
  ))}</span>;
}

// ───────────────────────── Health ─────────────────────────

const FIX_LABEL: Record<string, string> = { remux: 'Rebuild container (fast, lossless)', reencode: 'Re-encode with error concealment', audio: 'Rebuild audio only (video copied)', none: 'Not repairable here' };
/** Full activity history from the database, newest first, with search and paging. */
function LogView({ onClose }: { onClose: () => void }) {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [term, setTerm] = useState('');
  const [more, setMore] = useState(true);
  const fetchPage = async (q: string, before?: number) => {
    const d = await api(`/log?limit=300&q=${encodeURIComponent(q)}${before ? `&before=${before}` : ''}`);
    setTotal(d.total); setMore(d.rows.length === 300);
    setRows((r) => (before ? [...r, ...d.rows] : d.rows));
  };
  useEffect(() => { fetchPage(''); const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, []);
  return (
    <div className="modal" onClick={onClose}>
      <div className="modalbox" onClick={(e) => e.stopPropagation()}>
        <div className="row"><b className="grow">Full log <span className="muted small">({total.toLocaleString()} lines, last 90 days)</span></b><button onClick={onClose}>✕</button></div>
        <form className="row" onSubmit={(e) => { e.preventDefault(); fetchPage(term); }}>
          <input className="grow" placeholder="Search, e.g. Failed, Retrying, a file name…" value={term} onChange={(e) => setTerm(e.target.value)} />
          <button type="submit">Search</button>{term && <button type="button" onClick={() => { setTerm(''); fetchPage(''); }}>Clear</button>}
        </form>
        <pre className="log full">{rows.map((r) => `${new Date(r.ts).toLocaleString()}  ${r.msg}`).join('\n') || 'No matching lines.'}</pre>
        {more && rows.length > 0 && <div><button onClick={() => fetchPage(term, rows[rows.length - 1].id)}>Load older</button></div>}
      </div>
    </div>
  );
}

function Health({ st, onPlay }: { st: any; onPlay: PlayFn }) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [help, setHelp] = useState(false);
  const [queued, setQueued] = useState<Set<number>>(new Set());
  const checking = new Map<number, any>((st?.jobs || []).filter((j: any) => j.kind === 'check').map((j: any) => [j.id, j]));
  const check = async (ids: number[]) => { await api('/check', { ids }); setQueued((q) => new Set([...q, ...ids])); };
  // A queued check leaves "queued" once its job has run (row reloads every 5 s with the result).
  const seen = useRef(new Set<number>());
  useEffect(() => {
    for (const id of checking.keys()) seen.current.add(id);
    const done = [...queued].filter((id) => seen.current.has(id) && !checking.has(id));
    if (done.length) { setQueued((q) => new Set([...q].filter((id) => !done.includes(id)))); done.forEach((id) => seen.current.delete(id)); load(); }
  }, [st]);
  const checkLabel = (id: number) => (checking.has(id) ? `Checking ${Math.round(checking.get(id).pct)}%` : queued.has(id) ? 'Queued…' : '🔍 Check');
  // Problem files plus encodes that failed outright (e.g. audio errors), so both can be repaired from here.
  const load = () => Promise.all(['broken', 'failed'].map((st) => api(`/files?status=${st}&limit=500&sort=size`))).then(([b, f]) => setRows([...b.rows, ...f.rows]));
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, []);
  if (!rows) return <p className="muted">Loading…</p>;
  const fixable = rows.filter((r) => r.fix === 'remux' || r.fix === 'reencode');
  const repair = async (ids: number[] | 'all', fix?: string) => { await api('/repair', { ids, fix }); load(); };
  const remove = async (ids: number[]) => { if (!confirm(`Remove ${ids.length} file(s)? (Recycle Bin / move folder per settings)`)) return; const r = await api('/remove', { ids }); if (r.errors.length) alert(r.errors.join('\n')); load(); };
  return (
    <>
      <p className="muted">Problems are found during <b>Analyze</b> (can't open, missing index, truncated end) and the optional <b>Health check</b> (decode errors).
        Repairs run on the encode slot and replace the file using your “originals” setting.</p>
      <div className="row">
        <span>{rows.length} problem files · {fixable.length} repairable</span>
        {fixable.length > 0 && <button className="primary" onClick={() => repair('all')}>🛠 Repair all repairable</button>}
        {rows.length > 0 && <button title="Decode every frame of each file listed here to confirm and count the damage" onClick={() => check(rows.map((r) => r.id))}>🔍 Check all</button>}
        {rows.length > 0 && <>
          <button title="Rebuild the container of every file listed (fast, lossless)" onClick={() => confirm(`Remux all ${rows.length} file(s)? Originals follow your "originals" setting.`) && repair(rows.map((r) => r.id), 'remux')}>Remux all</button>
          <button title="Rebuild only the audio of every file listed, copying the video (fast)" onClick={() => confirm(`Rebuild the audio of all ${rows.length} file(s)? The video is copied untouched. Originals follow your "originals" setting.`) && repair(rows.map((r) => r.id), 'audio')}>Repair audio all</button>
          <button title="Re-encode every file listed with error concealment (slow)" onClick={() => confirm(`Re-encode all ${rows.length} file(s)? This is a full encode per file. Originals follow your "originals" setting.`) && repair(rows.map((r) => r.id), 'reencode')}>Re-encode all</button>
          <button title="Hide every file listed from this page (marks them skipped)" onClick={async () => { if (!confirm(`Ignore all ${rows.length} problem file(s)? They are marked skipped and leave this list.`)) return; for (const r of rows) await api(`/files/${r.id}`, { action: 'ignore' }); load(); }}>Ignore all</button>
          {rows.some((r) => r.health === 'junk') && <button className="danger" onClick={() => remove(rows.filter((r) => r.health === 'junk').map((r) => r.id))}>Remove all junk</button>}
          <button className="danger" title="Remove every file listed (Recycle Bin or move folder, per your settings)" onClick={() => remove(rows.map((r) => r.id))}>Remove all</button>
        </>}
        <button className="helpbtn" onClick={() => setHelp(true)}>? What do these mean</button>
      </div>
      {help && <RepairHelp onClose={() => setHelp(false)} />}
      {!rows.length && <p className="muted">No problems found. 🎉</p>}
      <table>
        <thead><tr><th /><th>File</th><th>Size</th><th>Problem</th><th>Suggested fix</th><th /></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id}>
            <td>{r.width ? <button className="play" onClick={() => onPlay(r)}>▶</button> : null}</td>
            <td className="name" title={r.path}>{base(r.path)}</td>
            <td>{fmtB(r.size)}</td>
            <td className="small"><span className={`tag ${r.health === 'junk' ? 'failed' : 'broken'}`}>{r.status === 'failed' ? 'failed' : r.health}</span> {r.health_issue || r.error}</td>
            <td className="small">{FIX_LABEL[r.fix] || '—'}</td>
            <td className="acts">
              {r.fix !== 'none' && <button title={FIX_LABEL[r.fix]} onClick={() => repair([r.id])}>🛠 Repair</button>}
              <button title="Decode every frame to confirm and count the damage (files that turn out fine go back to analysis)" disabled={checking.has(r.id) || queued.has(r.id)} onClick={() => check([r.id])}>{checkLabel(r.id)}</button>
              <button title="Try remux" onClick={() => repair([r.id], 'remux')}>remux</button>
              <button title="Try re-encode" onClick={() => repair([r.id], 'reencode')}>re-encode</button>
              <button title="Rebuild only the audio (decode and re-encode it, tolerating errors); the video is copied untouched" onClick={() => repair([r.id], 'audio')}>audio</button>
              <button title="Ignore" onClick={async () => { await api(`/files/${r.id}`, { action: 'ignore' }); load(); }}>ignore</button>
              <button className="danger" onClick={() => remove([r.id])}>remove</button>
              <button onClick={() => api(`/reveal/${r.id}`, {})}>📂</button>
            </td>
          </tr>
        ))}</tbody>
      </table>
    </>
  );
}

function RepairHelp({ onClose }: { onClose: () => void }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, []);
  return (
    <div className="modal" onClick={onClose}>
      <div className="modalbox help" onClick={(e) => e.stopPropagation()}>
        <div className="row"><b className="grow">Repair options explained</b><button onClick={onClose}>✕</button></div>
        <p><b>🛠 Repair</b> isn't a third method – it runs whatever is in that row's <b>Suggested fix</b> column.
          The <b>remux</b> and <b>re-encode</b> buttons force a specific method instead.</p>
        <div className="helpgrid">
          <section>
            <h4>Remux <span className="muted small">— rebuild container (fast, lossless)</span></h4>
            <p>Copies the existing video and audio into a fresh MKV without re-encoding, so there's no quality loss.
              Drops corrupt packets, regenerates timestamps and writes a new index and duration. Takes seconds, even for big files.</p>
            <p className="good">✓ Fixes: missing duration, files you can't seek in, timestamp errors, cut-off endings (the new file ends where the real data stops).</p>
            <p className="warnc">✗ Can't fix: damaged picture data inside the stream – glitches are copied across as-is.</p>
          </section>
          <section>
            <h4>Re-encode <span className="muted small">— with error concealment</span></h4>
            <p>Decodes the whole video and encodes it fresh, tolerating errors: damaged frames are patched over or dropped instead of stopping the job.
              Slow (a full encode) and slightly lossy, but you usually end up with a smaller HEVC file too.</p>
            <p className="good">✓ Fixes: decode errors from the Health check – corrupt frames, broken slices, glitching or smearing.</p>
            <p className="warnc">✗ Can't fix: frames that are completely missing (they stay missing, just without errors), or files ffmpeg can't open at all.</p>
          </section>
        </div>
        <h4>How the suggestion is chosen</h4>
        <ul>
          <li>Missing duration or index, cut-off end, or “can't open” → <b>remux</b></li>
          <li>Decode errors that are only timestamp problems → <b>remux</b></li>
          <li>Any other decode errors → <b>re-encode</b></li>
          <li><b>Audio</b> rebuilds only the sound (decoded and re-encoded, skipping bad frames and re-syncing gaps) and copies the video untouched – for files that fail with audio errors. A failed audio rebuild escalates to <b>re-encode</b></li>
          <li>A failed remux escalates to <b>re-encode</b>; if that also fails the file is marked <b>Not repairable here</b></li>
          <li>MP4s with a missing index (“moov atom”) are always not repairable – rebuilding one needs an intact file from the same device or app</li>
        </ul>
        <p className="muted small">Tip: start with <b>Repair all repairable</b>. Both methods follow your “originals” setting – with <i>Move original to folder</i> you can
          play the result and compare before getting rid of the original. <b>Ignore</b> hides a file from this list; <b>remove</b> recycles/moves it.</p>
      </div>
    </div>
  );
}

// ───────────────────────── Duplicates ─────────────────────────

const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, '');
const shortDir = (d: string) => d.split(/[\\/]/).slice(-2).join('\\');
/** Duplicate groups whose files sit in exactly two folders, bundled per folder pair (2+ matches = a duplicated series). */
function folderPairs(groups: any[]) {
  const m = new Map<string, { key: string; dirs: string[]; groups: any[] }>();
  for (const g of groups) {
    const dirs = [...new Set<string>(g.files.map((f: any) => dirOf(f.path)))].sort();
    if (dirs.length !== 2) continue;
    const key = dirs.join('|');
    let p = m.get(key);
    if (!p) m.set(key, (p = { key, dirs, groups: [] }));
    p.groups.push(g);
  }
  return [...m.values()].filter((p) => p.groups.length >= 2).sort((a, b) => b.groups.length - a.groups.length);
}
function sideSummary(p: any, dir: string) {
  const fs = p.groups.flatMap((g: any) => g.files.filter((f: any) => dirOf(f.path) === dir));
  const count = new Map<string, number>();
  for (const f of fs) { const k = `${f.width}×${f.height} ${f.codec}`; count.set(k, (count.get(k) || 0) + 1); }
  return { n: fs.length, bytes: fs.reduce((a: number, f: any) => a + f.size, 0), common: [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '—' };
}

function Dupes({ st, onPlay }: { st: any; onPlay: PlayFn }) {
  const building = !!st?.buildingDupes, prog = st?.dupeProgress;
  // Reload the list when a rebuild (manual or automatic) finishes.
  const wasBuilding = useRef(building);
  useEffect(() => { if (wasBuilding.current && !building) load(); wasBuilding.current = building; }, [building]);
  const [groups, setGroups] = useState<any[] | null>(null);
  const [ignoredPairs, setIgnoredPairs] = useState(0);
  const load = () => api('/dupes').then((d) => { setGroups(d.groups); setIgnoredPairs(d.ignoredPairs); });
  const ignore = async (g: any) => { await api('/dupes/ignore', { grp: g.grp }); setGroups((gs) => gs && gs.filter((x) => x.grp !== g.grp)); setIgnoredPairs((n) => n + (g.files.length * (g.files.length - 1)) / 2); };
  const unignore = async () => { if (!confirm('Restore all groups previously marked as not duplicates?')) return; await api('/dupes/unignore', {}); load(); };
  useEffect(() => { load(); }, []);
  const keep = async (g: any, keepId: number) => {
    const rm = g.files.filter((f: any) => f.id !== keepId);
    if (!confirm(`Keep ${base(g.files.find((f: any) => f.id === keepId).path)} and remove ${rm.length} other(s)?\n(Uses the "originals" setting: Recycle Bin or move folder.)`)) return;
    const r = await api('/dupes/remove', { ids: rm.map((f: any) => f.id) });
    if (r.errors.length) alert(r.errors.join('\n'));
    load();
  };
  const auto = async (mode: 'exact' | 'all') => {
    const plan = await api('/dupes/auto', { mode, dryRun: true });
    if (!plan.files) return alert('Nothing to resolve.');
    if (!confirm(`Auto-resolve ${plan.groups} ${mode === 'exact' ? 'exact-copy ' : ''}groups?\nKeeps the highest resolution → longest → highest bitrate copy and removes ${plan.files} files (${fmtB(plan.bytes)}).`)) return;
    const r = await api('/dupes/auto', { mode });
    if (r.errors.length) alert(r.errors.join('\n'));
    load();
  };
  const [showAll, setShowAll] = useState(false);
  if (!groups) return <p className="muted">Loading…</p>;
  const waste = groups.reduce((a, g) => a + g.waste, 0);
  const pairs = folderPairs(groups);
  const inPair = new Set(pairs.flatMap((p) => p.groups.map((g: any) => g.grp)));
  const shown = showAll ? groups : groups.filter((g) => !inPair.has(g.grp));
  const keepDir = async (p: any, dir: string) => {
    const other = p.dirs.find((d: string) => d !== dir);
    const rm = p.groups.flatMap((g: any) => g.files.filter((f: any) => dirOf(f.path) !== dir));
    if (!confirm(`Keep everything in:\n  ${dir}\n\nand remove its ${rm.length} duplicate(s) from:\n  ${other}\n(${fmtB(rm.reduce((a: number, f: any) => a + f.size, 0))}, using your "originals" setting)\n\nOnly files that have a match in the kept folder are removed – anything else in that folder stays.`)) return;
    const r = await api('/dupes/remove', { ids: rm.map((f: any) => f.id) });
    if (r.errors.length) alert(r.errors.join('\n'));
    load();
  };
  const ignorePair = async (p: any) => {
    if (!confirm(`Mark all ${p.groups.length} matches between these two folders as not duplicates?`)) return;
    for (const g of p.groups) await api('/dupes/ignore', { grp: g.grp });
    load();
  };
  return (
    <>
      <div className="row">
        <span>{groups.length} groups · <b>{fmtB(waste)}</b> reclaimable</span>
        <button disabled={building} onClick={() => api('/dupes/rebuild', {})}>{building ? 'Rebuilding…' : 'Rebuild now'}</button>
        <button onClick={() => auto('exact')}>Auto-resolve exact copies</button>
        <button className="danger" onClick={() => auto('all')}>Auto-resolve all</button>
        {ignoredPairs > 0 && <button className="helpbtn" onClick={unignore} title="Bring back groups you marked as not duplicates">Restore ignored ({ignoredPairs} pair{ignoredPairs === 1 ? '' : 's'})</button>}
      </div>
      {building && (
        <div className="job rebuild">
          <div className="jobhead"><b>Rebuilding duplicate groups</b>
            <span className="muted small">{prog?.stage || 'Starting'} · {Math.round(prog?.pct || 0)}% · {fmtD(prog ? (Date.now() - prog.started) / 1000 : 0)}</span></div>
          <Progress v={prog?.pct || 0} max={100} />
          <div className="muted small">Takes a few minutes on a large library. The list below refreshes when it's done; the rest of the app keeps working.</div>
        </div>
      )}
      {pairs.length > 0 && <>
        <h2>By folder <span className="muted small">— series duplicated across two folders; keep one whole folder so neither ends up with gaps</span></h2>
        {pairs.map((p) => (
          <div className="dgroup fpair" key={p.key}>
            <div className="row dhead"><span className="grow"><b>{p.groups.length}</b> matching files · reclaimable {fmtB(p.groups.reduce((a: number, g: any) => a + g.waste, 0))}</span>
              <button title="None of these are duplicates" onClick={() => ignorePair(p)}>🚫 Not duplicates (all)</button></div>
            <div className="fsides">
              {p.dirs.map((d: string) => { const s = sideSummary(p, d); return (
                <div className="fside" key={d}>
                  <div className="name" title={d}>📁 {shortDir(d)}</div>
                  <div className="small muted">{s.n} files · {fmtB(s.bytes)} · mostly {s.common}</div>
                  <button className="primary" onClick={() => keepDir(p, d)}>Keep all in this folder</button>
                </div>); })}
            </div>
          </div>
        ))}
        <div className="row"><label className="small"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Also show the individual matches from these folders below</label></div>
        <h2>Individual groups</h2>
      </>}
      {!groups.length && <p className="muted">No duplicates found yet. Run the <b>Fingerprint</b> step on the dashboard.</p>}
      {groups.length > 0 && !shown.length && <p className="muted">All duplicates are covered by the folder view above.</p>}
      {shown.slice(0, 200).map((g, i) => (
        <div className="dgroup" key={i}>
          <div className="row dhead"><span className="muted small grow">{g.files.length} files · reclaimable {fmtB(g.waste)}</span>
            <button title="Not duplicates – hide this group and never group these files together again" onClick={() => ignore(g)}>🚫 Not duplicates</button></div>
          <div className="dfiles">
            {g.files.map((f: any) => (
              <div className="dfile" key={f.id}>
                <div className="thumbwrap" onClick={() => onPlay(f)}><img loading="lazy" src={`/api/thumb/${f.id}`} alt="" /><span className="overplay">▶</span></div>
                <div className="name" title={f.path}>{base(f.path)}</div>
                <div className="small muted">{f.width}×{f.height} · {f.codec} · {fmtD(f.duration)} · {fmtB(f.size)}</div>
                <div className="small">{f.kind === 'exact' ? 'exact copy' : f.kind === 'clip' ? `clip – ${pct(f.sim)} found inside the other` : `${pct(f.sim)} match`}</div>
                <div className="row"><button className="primary" onClick={() => keep(g, f.id)}>Keep this</button><button onClick={() => api(`/reveal/${f.id}`, {})}>📂</button></div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

// ───────────────────────── Insights ─────────────────────────

function HBars({ rows, label, value, fmt, sub }: { rows: any[]; label: (r: any) => string; value: (r: any) => number; fmt: (v: number) => string; sub?: (r: any) => string }) {
  const max = Math.max(1, ...rows.map(value));
  return <div className="hbars">{rows.map((r, i) => (
    <div className="hbar" key={i}><div className="hl" title={label(r)}>{label(r)}</div><div className="ht"><div style={{ width: `${(value(r) / max) * 100}%` }} /></div><div className="hv">{fmt(value(r))}{sub && <span className="muted small"> {sub(r)}</span>}</div></div>
  ))}</div>;
}

function Insights() {
  const [d, setD] = useState<any>(null);
  useEffect(() => { api('/insights').then(setD); }, []);
  if (!d) return <p className="muted">Loading…</p>;
  const hist = d.history.slice(-30);
  const max = Math.max(1, ...hist.map((h: any) => h.saved));
  let cum = 0;
  const total = d.history.reduce((a: number, h: any) => a + h.saved, 0);
  return (
    <div className="insights">
      <section className="card wide">
        <h3>Space saved per day <span className="muted small">· total {fmtB(total)}</span></h3>
        {!hist.length ? <p className="muted">No encodes yet.</p> : (
          // Fixed 30-slot width: bars keep their shape and labels aren't stretched when there are only a few days.
          <svg viewBox={`0 0 ${30 * 24} 140`} className="chart" preserveAspectRatio="xMinYMid meet">
            {hist.map((h: any, i: number) => {
              const bh = (h.saved / max) * 110; cum += h.saved;
              return <g key={i}><rect x={i * 24 + 3} y={120 - bh} width={18} height={bh} rx={3} className="barfill"><title>{`${h.d}: ${fmtB(h.saved)} (${h.n} files)`}</title></rect>
                <text x={i * 24 + 12} y={135} className="axis" textAnchor="middle">{h.d.slice(8)}</text></g>;
            })}
          </svg>
        )}
      </section>
      <section className="card">
        <h3>Library by source codec</h3>
        <HBars rows={d.codecs} label={(r) => r.codec} value={(r) => r.bytes} fmt={fmtB} sub={(r) => `${r.n} files${r.saved ? ` · −${fmtB(r.saved)}` : ''}`} />
      </section>
      <section className="card">
        <h3>Why files were skipped</h3>
        <HBars rows={d.reasons} label={(r) => r.r} value={(r) => r.n} fmt={(v) => v.toLocaleString()} />
      </section>
      <section className="card">
        <h3>Top folders by space saved</h3>
        {!d.folders.length ? <p className="muted">No encodes yet.</p> : <HBars rows={d.folders} label={(r) => r.dir} value={(r) => r.saved} fmt={fmtB} sub={(r) => `${r.n} · −${pct(r.saved / r.orig)}`} />}
      </section>
      <section className="card">
        <h3>Oversized audio</h3>
        <p><b>{n0(d.audio?.n).toLocaleString()}</b> files have lossless or &gt;320 kbps audio, about <b>{fmtB(d.audio?.bytes)}</b> of audio data.</p>
        <p className="muted small">These are re-encoded to your audio target when they're encoded, or get a fast audio-only job when the video is already efficient.</p>
      </section>
      <section className="card">
        <h3>Prediction learning</h3>
        {!d.calib.length ? <p className="muted small">Needs 10+ finished encodes per source codec. Predictions are then scaled by how real results compared.</p>
          : <table><thead><tr><th>Codec</th><th>Results</th><th>Correction</th></tr></thead><tbody>{d.calib.map((c: any) => <tr key={c.codec}><td>{c.codec}</td><td>{c.n}</td><td>×{c.factor.toFixed(2)}</td></tr>)}</tbody></table>}
      </section>
    </div>
  );
}

// ───────────────────────── Player ─────────────────────────

function SeekBar({ duration, cur, onSeek }: { duration: number; cur: number; onSeek: (t: number) => void }) {
  const [drag, setDrag] = useState<number | null>(null);
  const v = drag ?? cur;
  const commit = () => { if (drag != null) { onSeek(drag); setDrag(null); } };
  return (
    <div className="seek">
      <span className="small">{fmtT(v)}</span>
      <input type="range" min={0} max={Math.max(1, duration)} step={0.5} value={v} onChange={(e) => setDrag(+e.target.value)} onPointerUp={commit} onKeyUp={commit} />
      <span className="small muted">{fmtT(duration)}</span>
    </div>
  );
}

function Vid({ src, vref, onTime, muted, label }: { src: string; vref?: any; onTime?: (t: number) => void; muted?: boolean; label?: string }) {
  const [tc, setTc] = useState(false);
  const [failed, setFailed] = useState(false);
  const s = src + (tc ? '&transcode=1' : '');
  return (
    <div className="vid">
      {label && <div className="vlabel">{label}{tc && <span className="muted"> · transcoded preview</span>}</div>}
      {failed ? <div className="muted vfail">Can't play this file in the browser.</div>
        : <video key={s} ref={vref} src={s} autoPlay muted={muted} controls controlsList="noplaybackrate" disablePictureInPicture
            onTimeUpdate={(e) => onTime?.(e.currentTarget.currentTime)} onError={() => (tc ? setFailed(true) : setTc(true))} />}
    </div>
  );
}

/** Audio / subtitle / attachment tracks of the file and its original, side by side, with differences flagged. */
function Tracks({ f }: { f: any }) {
  const [d, setD] = useState<any>(null);
  useEffect(() => { api(`/tracks/${f.id}`).then(setD).catch(() => setD({ cur: { error: 'could not read tracks' } })); }, [f.id]);
  if (!d) return <p className="muted">Reading tracks…</p>;
  const sides: [string, any][] = d.orig ? [['Original', d.orig], ['Encoded', d.cur]] : [['This file', d.cur]];
  const label = (t: any, kind: string) => [t.lang !== 'und' ? t.lang : 'unknown language', t.codec, kind === 'audio' && t.channels ? `${t.channels}ch` : '', kind === 'audio' && t.bitrate ? `${Math.round(t.bitrate / 1000)}k` : ''].filter(Boolean).join(' · ') + (t.title ? ` – ${t.title}` : '');
  let plan: any[] = [];
  try { plan = f.audio_plan ? JSON.parse(f.audio_plan) : []; } catch {}
  const sig = (t: any) => `${t.lang}|${t.title}`; // a converted track (e.g. ASS→SRT, FLAC→Opus) still counts as present
  const missing = (kind: 'audio' | 'subs', t: any) => d.orig && d.cur && !d.cur.error && !(d.cur[kind] || []).some((x: any) => sig(x) === sig(t));
  return (
    <div className="tracks">
      {sides.map(([name, s]) => (
        <section key={name} className="tside">
          <h4>{name} {s?.video && <span className="muted small">· {s.video} · {fmtB(s.size)}</span>}</h4>
          {!s ? <p className="muted small">File not available.</p> : s.error ? <p className="warnc small">{s.error}</p> : <>
            {(['audio', 'subs'] as const).map((kind) => (
              <div key={kind}>
                <div className="muted small">{kind === 'audio' ? 'Audio' : 'Subtitles'} ({(s[kind] || []).length})</div>
                {!(s[kind] || []).length && <div className="small muted">none</div>}
                {(s[kind] || []).map((t: any, i: number) => {
                  const planned = kind === 'audio' && plan[t.aidx]?.keep === false; // dropped on purpose (language setting)
                  const gone = name === 'Original' && missing(kind, t);
                  return <div key={i} className={`small trk ${gone && !planned ? 'gone' : ''}`}>{label(t, kind === 'audio' ? 'audio' : 'sub')}
                    {gone && (planned ? <span className="muted"> – removed by your audio language setting</span> : <b> – not in encoded file</b>)}</div>;
                })}
              </div>
            ))}
            <div className="muted small">Attachments (fonts): {s.attachments || 0}{d.orig && name === 'Original' && s.attachments > (d.cur?.attachments || 0) && <b className="warnc"> – encoded file has {d.cur?.attachments || 0}</b>}</div>
          </>}
        </section>
      ))}
      {d.notes && <p className={`small ${d.notes.includes('⚠') ? 'warnc' : 'muted'}`}>Encode notes: {d.notes}</p>}
    </div>
  );
}

function Player({ f, onClose }: { f: any; onClose: () => void }) {
  const hasOrig = !!f.orig_path;
  const [mode, setMode] = useState<'play' | 'side' | 'frame' | 'tracks'>('play');
  const [which, setWhich] = useState('cur');
  const [t0, setT0] = useState(0);
  const [cur, setCur] = useState(0);
  const a = useRef<HTMLVideoElement>(null), b = useRef<HTMLVideoElement>(null);
  const dur = f.duration || 0;
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, []);
  const seek = (t: number) => { setT0(t); setCur(t); };
  const src = (w: string) => `/api/stream/${f.id}?which=${w}&t=${t0.toFixed(1)}`;
  const togglePlay = () => { const v = a.current; if (!v) return; const play = v.paused; for (const x of [a.current, b.current]) if (x) play ? x.play() : x.pause(); };
  return (
    <div className="modal" onClick={onClose}>
      <div className="modalbox" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <b className="name grow" title={f.path}>{base(f.path)}</b>
          <button className={mode === 'play' ? 'on' : ''} onClick={() => setMode('play')}>Play</button>
          <button className={mode === 'side' ? 'on' : ''} disabled={!hasOrig} onClick={() => setMode('side')}>Side by side</button>
          <button className={mode === 'frame' ? 'on' : ''} disabled={!hasOrig} onClick={() => setMode('frame')}>Frame compare</button>
          <button className={mode === 'tracks' ? 'on' : ''} onClick={() => setMode('tracks')}>Tracks</button>
          <button onClick={onClose}>✕</button>
        </div>
        <div className="row small">
          <span className="muted">Open in my video player (full subtitle support):</span>
          <button onClick={() => api(`/open/${f.id}`, {})}>{hasOrig ? 'Encoded' : 'This file'}</button>
          {hasOrig && <button onClick={() => api(`/open/${f.id}?which=orig`, {})}>Original</button>}
        </div>
        {f.status === 'done' && !hasOrig && <p className="muted small">Comparison needs the original, which is only kept when “Move original to folder” is selected in Settings.</p>}
        {mode === 'play' && <>
          {hasOrig && <div className="row"><button className={which === 'cur' ? 'on' : ''} onClick={() => setWhich('cur')}>Encoded</button><button className={which === 'orig' ? 'on' : ''} onClick={() => setWhich('orig')}>Original</button></div>}
          <Vid src={src(which)} vref={a} onTime={(t) => setCur(t0 + t)} />
          <SeekBar duration={dur} cur={cur} onSeek={seek} />
        </>}
        {mode === 'side' && <>
          <div className="sbs">
            <Vid label={`Original · ${fmtB(f.orig_size)}`} src={src('orig')} vref={b} muted />
            <Vid label={`Encoded · ${fmtB(f.new_size || f.size)}`} src={src('cur')} vref={a} onTime={(t) => setCur(t0 + t)} />
          </div>
          <div className="row"><button onClick={togglePlay}>⏯ Play / pause both</button></div>
          <SeekBar duration={dur} cur={cur} onSeek={seek} />
        </>}
        {mode === 'frame' && <FrameCompare f={f} />}
        {mode === 'tracks' && <Tracks f={f} />}
        <div className="muted small">{f.codec} {resText(f)} · {fmtD(dur)} · {fmtB(f.size)}{f.vmaf ? ` · VMAF ${f.vmaf.toFixed(1)}` : ''}</div>
      </div>
    </div>
  );
}

function FrameCompare({ f }: { f: any }) {
  const [t, setT] = useState(Math.round((f.duration || 10) * 0.3));
  const [pos, setPos] = useState(50);
  const [zoom, setZoom] = useState(false);
  return (
    <>
      <div className={`wipe ${zoom ? 'zoom' : ''}`} onClick={() => setZoom(!zoom)}>
        <img src={`/api/frame/${f.id}?which=orig&t=${t}`} alt="original" />
        <img src={`/api/frame/${f.id}?which=cur&t=${t}`} alt="encoded" style={{ clipPath: `inset(0 0 0 ${pos}%)` }} />
        <div className="wipeline" style={{ left: `${pos}%` }} />
        <span className="wl l">Original</span><span className="wl r">Encoded</span>
      </div>
      <div className="row"><span className="small">Wipe</span><input type="range" min={0} max={100} value={pos} onChange={(e) => setPos(+e.target.value)} className="grow" /><span className="muted small">click image to zoom 2×</span></div>
      <SeekBar duration={f.duration || 0} cur={t} onSeek={(x) => setT(Math.round(x))} />
    </>
  );
}

// ───────────────────────── Settings ─────────────────────────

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

const LANG_NAMES: Record<string, string> = { jpn: 'Japanese', eng: 'English', zho: 'Chinese', kor: 'Korean', spa: 'Spanish', fra: 'French', deu: 'German', ita: 'Italian', por: 'Portuguese', rus: 'Russian' };
function AudioLangs({ s, set, chk }: { s: any; set: (k: string, v: any) => void; chk: (k: string) => any }) {
  const [w, setW] = useState<any>(null);
  const refresh = () => api('/whisper').then(setW).catch(() => {});
  useEffect(() => { refresh(); const t = setInterval(refresh, 1500); return () => clearInterval(t); }, []);
  const langs: string[] = s.keepAudioLangs || [];
  const toggle = (l: string) => set('keepAudioLangs', langs.includes(l) ? langs.filter((x) => x !== l) : [...langs, l]);
  return (
    <div className="langbox">
      <div><b>Audio languages to keep</b> <span className="muted small">— only applies to files with 2+ audio tracks; a file's only track is never removed</span></div>
      <div className="row" style={{ marginBottom: 0 }}>
        <button className={!langs.length ? 'on' : ''} onClick={() => set('keepAudioLangs', [])}>Keep all</button>
        <button onClick={() => set('keepAudioLangs', ['jpn'])}>Japanese only</button>
        <button onClick={() => set('keepAudioLangs', ['jpn', 'eng'])}>Japanese + English</button>
        <span className="muted small">or pick:</span>
        {Object.entries(LANG_NAMES).map(([k, n]) => <button key={k} className={`chipbtn ${langs.includes(k) ? 'on' : ''}`} onClick={() => toggle(k)}>{n}</button>)}
      </div>
      {langs.length > 0 && <>
        <label>{chk('detectAudioLang')} Listen to each track to verify its language (labels are often wrong) – uses a local speech model, a few seconds per track</label>
        {s.detectAudioLang && (w?.ready ? <span className="pill ok">Speech model ready</span>
          : w?.downloading && !w.downloading.error ? <span className="pill warn">Downloading speech model… {w.downloading.pct.toFixed(0)}%</span>
          : <div className="row" style={{ marginBottom: 0 }}><span className="pill bad">Speech model not installed{w?.downloading?.error ? ` (${w.downloading.error})` : ''}</span>
              <button onClick={() => api('/whisper/download', {}).then(refresh)}>Download (≈140 MB)</button>
              <span className="muted small">Without it, only the track labels are used.</span></div>)}
        <label>{chk('keepCommentary')} Keep commentary tracks (detected by track title)</label>
        <p className="muted small">If a track's language can't be determined it is kept. If no track matches your list, all tracks are kept. Correct language tags are written to the new file.
          Changes apply to files analyzed after saving – use <b>Re-check skipped</b> / <b>↻ Re-analyze</b> for files already analyzed.</p>
      </>}
    </div>
  );
}

/** Per-folder overrides of a few key settings ("" in a select = use the global setting). */
function Profiles({ s, set }: { s: any; set: (k: string, v: any) => void }) {
  const ps: any[] = s.profiles || [];
  const upd = (i: number, k: string, v: any) => set('profiles', ps.map((p, j) => (j === i ? { ...p, [k]: v } : p)));
  const pick = (i: number, k: string, opts: [any, string][]) => (
    <select value={ps[i][k] ?? ''} onChange={(e) => upd(i, k, e.target.value === '' ? null : isNaN(+e.target.value) ? e.target.value : +e.target.value)}>
      <option value="">(use global)</option>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>);
  const langs = (i: number) => {
    const v = ps[i].keepAudioLangs;
    const cur = v == null ? '' : !v.length ? 'all' : v.join(',');
    return (
      <select value={['', 'all', 'jpn', 'jpn,eng', 'eng'].includes(cur) ? cur : 'custom'} onChange={(e) => upd(i, 'keepAudioLangs', e.target.value === '' ? null : e.target.value === 'all' ? [] : e.target.value.split(','))}>
        <option value="">(use global)</option><option value="all">Keep all audio</option><option value="jpn">Japanese only</option><option value="jpn,eng">Japanese + English</option><option value="eng">English only</option>
        {!['', 'all', 'jpn', 'jpn,eng', 'eng'].includes(cur) && <option value="custom">{cur}</option>}
      </select>);
  };
  return (
    <fieldset><legend>Folder profiles</legend>
      <p className="muted small">Different rules for different folders – e.g. anime at 720p with Japanese audio, everything else at full resolution with all audio.
        The most specific matching folder wins; anything left at “use global” follows the settings above. Applied when a file is analyzed and encoded –
        use <b>Re-check skipped</b> or ↻ Re-analyze for files already in the queue.</p>
      {ps.map((p, i) => (
        <div className="profile" key={i}>
          <div className="row" style={{ marginBottom: 0 }}>
            <input placeholder="Profile name (e.g. Anime)" value={p.name || ''} onChange={(e) => upd(i, 'name', e.target.value)} />
            <PathInput value={p.folder || ''} title="Folder this profile applies to (and everything inside it)" placeholder="Folder" onChange={(v) => upd(i, 'folder', v)} />
            <button className="danger" onClick={() => set('profiles', ps.filter((_, j) => j !== i))}>Remove</button>
          </div>
          <div className="pgrid">
            <label>Encoder{pick(i, 'encoder', [['hevc_amf', 'HEVC – AMD GPU'], ['libx265', 'HEVC – x265 CPU'], ['libsvtav1', 'AV1 – SVT CPU']])}</label>
            <label>Downscale to at most{pick(i, 'maxHeight', [[0, 'Keep resolution'], [2160, '2160p'], [1440, '1440p'], [1080, '1080p'], [720, '720p'], [480, '480p']])}</label>
            <label>Cap frame rate at{pick(i, 'maxFps', [[0, 'Keep frame rate'], [60, '60 fps'], [30, '30 fps'], [25, '25 fps'], [24, '24 fps']])}</label>
            <label>Audio languages{langs(i)}</label>
            <label>Minimum saving{pick(i, 'minSaving', [[0.05, '5%'], [0.1, '10%'], [0.15, '15%'], [0.2, '20%'], [0.3, '30%']])}</label>
          </div>
        </div>
      ))}
      <div><button onClick={() => set('profiles', [...ps, { name: '', folder: '' }])}>+ Add folder profile</button></div>
    </fieldset>
  );
}

function SettingsView() {
  const [s, setS] = useState<any>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { api('/settings').then(setS); }, []);
  if (!s) return <p className="muted">Loading…</p>;
  const set = (k: string, v: any) => { setS({ ...s, [k]: v }); setSaved(false); };
  const num = (k: string, step = 1) => <input type="number" step={step} value={s[k]} onChange={(e) => set(k, +e.target.value)} />;
  const chk = (k: string) => <input type="checkbox" checked={!!s[k]} onChange={(e) => set(k, e.target.checked)} />;
  const sel = (k: string, opts: [any, string][]) => <select value={s[k]} onChange={(e) => set(k, isNaN(+e.target.value) ? e.target.value : +e.target.value)}>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>;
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
      <fieldset><legend>Video</legend>
        <label>Encoder<select value={s.encoder} onChange={(e) => set('encoder', e.target.value)}>
          <option value="hevc_amf">HEVC – AMD GPU (fast)</option><option value="libx265">HEVC – x265 CPU (smaller, slower)</option><option value="libsvtav1">AV1 – SVT CPU (smallest, slowest)</option>
        </select></label>
        <label>Encoder speed <span className="muted small">— faster = quicker queue, slightly bigger files at the same quality</span>
          {s.encoder === 'hevc_amf' ? sel('amfQuality', [['speed', 'Speed (fastest)'], ['balanced', 'Balanced'], ['quality', 'Quality (slowest, smallest)']])
            : s.encoder === 'libx265' ? sel('x265Preset', ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower'].map((p) => [p, p] as [string, string]))
            : sel('svtPreset', [[12, '12 (fastest)'], [10, '10'], [8, '8 (default)'], [6, '6'], [4, '4 (slowest, smallest)']])}</label>
        <label>{chk('tenBit')} 10-bit output for x265 (less banding in gradients – good for anime; AV1 is always 10-bit; the AMD GPU encoder is 8-bit only)</label>
        {(['hevc_amf', 'libx265', 'libsvtav1'] as const).map((e) => (
          <label key={e}>Quality {e} <span className="muted small">(lower = better/larger)</span>
            <input type="number" value={s.quality[e]} onChange={(ev) => set('quality', { ...s.quality, [e]: +ev.target.value })} /></label>
        ))}
        <label>Downscale to at most{sel('maxHeight', [[0, 'Keep resolution'], [2160, '2160p'], [1440, '1440p'], [1080, '1080p'], [720, '720p'], [480, '480p']])}</label>
        <label>Cap frame rate at{sel('maxFps', [[0, 'Keep frame rate'], [60, '60 fps'], [30, '30 fps'], [25, '25 fps'], [24, '24 fps']])}</label>
        <label>{chk('hwDecode')} Use GPU for decoding too (faster, less CPU; falls back automatically)</label>
        <label>Container{sel('container', [['mkv', 'MKV (keeps subtitles)'], ['mp4', 'MP4']])}</label>
        <label>Minimum saving to keep result (%)<input type="number" value={Math.round(s.minSaving * 100)} onChange={(e) => set('minSaving', +e.target.value / 100)} /></label>
        <label>Ignore files smaller than (MB){num('minSizeMB')}</label>
      </fieldset>
      <fieldset><legend>Audio</legend>
        <label>Re-encode lossless / oversized audio to{sel('audioCodec', [['aac', 'AAC (most compatible)'], ['opus', 'Opus (smaller, MKV recommended)']])}</label>
        <label>Target bitrate for stereo (kbps) <span className="muted small">— surround scales up; tracks above 1.3× this are shrunk</span>{num('audioKbps', 16)}</label>
        <AudioLangs s={s} set={set} chk={chk} />
      </fieldset>
      <fieldset><legend>Smart analysis</legend>
        <label>{chk('useSampling')} Test-encode borderline files and check quality with VMAF</label>
        <label>VMAF target (90 = fine, 95 = near-identical){num('vmafTarget')}</label>
        <label>{chk('tryX265')} Also try x265 on borderline files and use whichever is smaller</label>
        <label>{chk('learn')} Learn from finished encodes to improve predictions</label>
        <label>{chk('tailCheck')} Check the end of every file for truncation during analysis</label>
      </fieldset>
      <fieldset><legend>Originals</legend>
        <label>After a successful encode or repair{sel('originals', [['recycle', 'Send original to Recycle Bin'], ['move', 'Move original to folder (enables before/after compare)'], ['replace', 'Replace (delete original)']])}</label>
        {s.originals === 'move' && <label>Move originals to<PathInput value={s.moveDir} title="Choose where to move originals" onChange={(v) => set('moveDir', v)} /></label>}
        {s.originals === 'recycle' && <p className="warnc small">⚠ Network drives (NAS, mapped drives, \\server\share) have no Windows Recycle Bin. Files there are refused rather than
          permanently deleted, so the encode fails safely – use “Move original to folder” for network libraries.</p>}
        <label>{chk('keepDates')} Keep the original file's modified date on the new file</label>
      </fieldset>
      <fieldset><legend>Performance & schedule</legend>
        <label>Simultaneous encodes{num('encodeConcurrency')}</label>
        <label>Simultaneous analysis / fingerprint / check jobs{num('analyzeConcurrency')}</label>
        <label>Scratch folder <span className="muted small">(test clips, quality checks, comparison stills · blank = app's data folder)</span>
          <PathInput value={s.scratchDir} placeholder="data\tmp (default)" title="Choose a scratch folder (a fast local drive is best)" onChange={(v) => set('scratchDir', v)} /></label>
        <label>{chk('encodeInScratch')} Write encodes to the scratch folder first, then move them into place (helps when videos are on a slow or network drive)</label>
        <label>Keep at least this much free disk (GB) <span className="muted small">— checked on the video's drive and the scratch drive</span>{num('minFreeGB')}</label>
        <label>{chk('scheduleOn')} Only run between hours</label>
        {s.scheduleOn && <>
          <div className="row">{num('scheduleStart')} to {num('scheduleEnd')} <span className="muted small">(24h, e.g. 22 → 7)</span></div>
          <label>{chk('scheduleHardStop')} Cancel running jobs when the window ends (they resume next window)</label>
        </>}
      </fieldset>
      <Profiles s={s} set={set} />
      <fieldset><legend>Duplicates</legend>
        <label>{chk('dupes')} Fingerprint videos to find duplicates</label>
        <label>Similarity threshold (0–1){num('dupeThreshold', 0.05)}</label>
      </fieldset>
      <fieldset><legend>Tools</legend>
        <label>ffmpeg.exe <span className="muted small">(blank = use PATH)</span><PathInput kind="file" value={s.ffmpegPath} placeholder="ffmpeg" title="Locate ffmpeg.exe" onChange={(v) => set('ffmpegPath', v)} /></label>
        <label>ffprobe.exe <span className="muted small">(blank = use PATH)</span><PathInput kind="file" value={s.ffprobePath} placeholder="ffprobe" title="Locate ffprobe.exe" onChange={(v) => set('ffprobePath', v)} /></label>
      </fieldset>
      <label>Extensions<input value={s.extensions.join(', ')} onChange={(e) => set('extensions', e.target.value.split(/[,\s]+/).filter(Boolean))} /></label>
      <fieldset className="dangerzone"><legend>Danger zone</legend>
        <p className="muted small">Clears every file record (analysis results, encode history, fingerprints, duplicate groups, problems list, thumbnails).
          Settings are kept. Your video files and any moved originals are not touched. Afterwards, use <b>Load files</b> to start fresh.</p>
        <div><button className="danger" onClick={async () => {
          if (!confirm('Reset the database?\n\nAll running jobs will be cancelled and all file records, history and duplicate data will be cleared.\nSettings and your video files are kept.')) return;
          if (prompt('Type RESET to confirm') !== 'RESET') return;
          const r = await api('/reset-db', {});
          alert(`Database reset – ${r.cleared.toLocaleString()} records cleared.`);
        }}>Reset database…</button></div>
      </fieldset>
      <div className="row savebar"><button className="primary" onClick={save}>Save settings</button>{saved && <span className="pill ok">saved</span>}</div>
    </div>
  );
}
