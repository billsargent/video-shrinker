import { spawn, ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { Encoder } from './settings.js';
import { describeStreams } from './tracks.js';

export const running = new Set<ChildProcess>();
export const BIN = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
export function applyBin(s: { ffmpegPath?: string; ffprobePath?: string }) {
  BIN.ffmpeg = s.ffmpegPath || process.env.FFMPEG || 'ffmpeg';
  BIN.ffprobe = s.ffprobePath || process.env.FFPROBE || 'ffprobe';
}

/** Open a native Windows folder/file dialog on this PC and return the chosen path (null if cancelled). */
export async function pickPath(kind: 'folder' | 'file', title: string, start?: string, filter = 'Programs (*.exe)|*.exe|All files (*.*)|*.*') {
  const ps = kind === 'folder'
    ? `$d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description=$env:VR_TITLE; $d.ShowNewFolderButton=$true; if($env:VR_START){$d.SelectedPath=$env:VR_START}; if($d.ShowDialog($f) -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}`
    : `$d=New-Object System.Windows.Forms.OpenFileDialog; $d.Title=$env:VR_TITLE; $d.Filter=$env:VR_FILTER; if($env:VR_START){$d.InitialDirectory=[IO.Path]::GetDirectoryName($env:VR_START)}; if($d.ShowDialog($f) -eq 'OK'){[Console]::Out.Write($d.FileName)}`;
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $f=New-Object System.Windows.Forms.Form -Property @{TopMost=$true}; ${ps}`;
  const r = await run('powershell', ['-NoProfile', '-STA', '-Command', script], { env: { ...process.env, VR_TITLE: title, VR_START: start || '', VR_FILTER: filter } });
  return r.stdout.toString('utf8').trim() || null;
}

/** Returns a list of problems with the ffmpeg install (empty = OK). */
export async function checkTools() {
  const issues: string[] = [];
  for (const [k, b] of Object.entries(BIN)) {
    try { const r = await run(b, ['-version']); if (r.code) issues.push(`${k} failed to run`); } catch { issues.push(`${k} not found (set it in Settings → Tools or add it to PATH)`); }
  }
  if (!issues.length) {
    const f = await run(BIN.ffmpeg, ['-hide_banner', '-filters']);
    if (!f.stdout.toString().includes('libvmaf')) issues.push('ffmpeg has no libvmaf – smart sampling will fail (use a "full" build)');
  }
  return issues;
}

export function run(cmd: string, args: string[], opts: { onStdout?: (b: Buffer) => void; env?: NodeJS.ProcessEnv; cwd?: string; onSpawn?: (p: ChildProcess) => void } = {}) {
  return new Promise<{ code: number; stdout: Buffer; stderr: string }>((resolve, reject) => {
    // detached: own process group, so a Ctrl+C in the server's terminal doesn't kill ffmpeg behind the app's back –
    // the shutdown routine decides whether to wait or cancel. killAll() still stops them, and so does process exit.
    // Only ffmpeg/ffprobe: a detached process can't bring a window to the front, which hid the Browse dialogs.
    const p = spawn(cmd, args, { windowsHide: true, env: opts.env, cwd: opts.cwd, detached: cmd === BIN.ffmpeg || cmd === BIN.ffprobe });
    running.add(p);
    opts.onSpawn?.(p);
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (b: Buffer) => (opts.onStdout ? opts.onStdout(b) : out.push(b)));
    p.stderr.on('data', (b: Buffer) => { err += b.toString(); if (err.length > 40000) err = err.slice(-20000); });
    p.on('error', (e) => { running.delete(p); reject(e); });
    p.on('close', (code) => { running.delete(p); resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err }); });
  });
}
export const killAll = () => { for (const p of running) p.kill('SIGKILL'); };
// Detached children would outlive a crashed server; make sure they die with it.
process.on('exit', killAll);

/** Parses `-progress pipe:1` output into a percentage + speed. */
export function progressParser(duration: number, cb: (pct: number, speed: string, bytes: number) => void) {
  let buf = '', pct = 0, speed = '', bytes = 0;
  return (b: Buffer) => {
    buf += b.toString();
    const lines = buf.split('\n');
    buf = lines.pop()!;
    for (const l of lines) {
      const [k, v] = l.split('=');
      if (k === 'out_time_us' && duration) pct = Math.min(100, (+v / 1e6 / duration) * 100) || pct;
      else if (k === 'speed') speed = (v || '').trim();
      else if (k === 'total_size') bytes = +v || bytes; // "N/A" until something is written
      else if (k === 'progress') cb(pct, speed, bytes);
    }
  };
}

const LOSSLESS_AUDIO = new Set(['flac', 'truehd', 'mlp', 'alac', 'wavpack', 'tta', 'ape', 'wmalossless']);
export async function probe(file: string) {
  const r = await run(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code) throw new Error(r.stderr.trim().slice(-300) || 'ffprobe failed');
  const j = JSON.parse(r.stdout.toString());
  const streams: any[] = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!v) throw new Error('no video stream');
  const auds = streams.filter((s) => s.codec_type === 'audio');
  const a = auds[0];
  const duration = +j.format?.duration || +v.duration || 0;
  const [n, d] = String(v.avg_frame_rate || v.r_frame_rate || '0/1').split('/').map(Number);
  let fps = n / (d || 1);
  if (!isFinite(fps) || fps <= 1 || fps > 240) fps = 30;
  const size = +j.format?.size || 0;
  const bitrate = +j.format?.bit_rate || (duration ? (size * 8) / duration : 0);
  let abr = 0, lossless = 0;
  for (const s of auds) {
    const ch = +s.channels || 2;
    const isLossless = s.codec_name.startsWith('pcm_') || LOSSLESS_AUDIO.has(s.codec_name) || s.profile === 'DTS-HD MA';
    if (isLossless) lossless = 1;
    // Lossless streams often carry no bit_rate tag – estimate generously.
    abr += +s.bit_rate || (isLossless ? ch * (+s.sample_rate || 48000) * (+s.bits_per_raw_sample || 16) * 0.7 : 160000);
  }
  const vbitrate = Math.round(+v.bit_rate || Math.max(bitrate - abr, bitrate * 0.3));
  return {
    codec: v.codec_name as string, width: v.width as number, height: v.height as number, fps, duration, bitrate: Math.round(bitrate), vbitrate,
    acodec: (a?.codec_name ?? null) as string | null, pix_fmt: (v.pix_fmt ?? null) as string | null,
    abitrate: Math.round(abr), achannels: a ? +a.channels || 2 : 0, audio_lossless: lossless,
    streams: JSON.stringify(describeStreams(streams)),
  };
}

/** Cheap exact-duplicate fingerprint: sha1 of first + last 1MB. */
export async function quickHash(file: string, size: number) {
  const fh = await fsp.open(file, 'r');
  try {
    const n = Math.min(size, 1 << 20);
    const a = Buffer.alloc(n), b = Buffer.alloc(n);
    await fh.read(a, 0, n, 0);
    await fh.read(b, 0, n, Math.max(0, size - n));
    return createHash('sha1').update(a).update(b).digest('hex');
  } finally { await fh.close(); }
}

/** 64-bit dHash of every keyframe (keyframes land on scene cuts, so they line up across re-encodes). */
export async function frameHashes(file: string) {
  const r = await run(BIN.ffmpeg, ['-v', 'error', '-skip_frame', 'nokey', '-i', file, '-map', '0:v:0', '-an', '-sn',
    '-vf', 'scale=9:8:flags=area,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1']);
  const buf = r.stdout;
  const n = Math.floor(buf.length / 72);
  if (r.code && !n) throw new Error('hash failed: ' + r.stderr.slice(-200));
  const step = Math.max(1, n / 600);
  const out: number[] = [];
  for (let k = 0; k < n; k += step) {
    const o = Math.floor(k) * 72;
    let sum = 0, sq = 0;
    for (let i = 0; i < 72; i++) { const v = buf[o + i]; sum += v; sq += v * v; }
    const sd = Math.sqrt(Math.max(0, sq / 72 - (sum / 72) ** 2));
    let hi = 0, lo = 0;
    if (sd >= 10) { // skip low-detail frames (black, fades, flat walls) – their hashes are mostly noise and match everything
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        const bit = buf[o + y * 9 + x] > buf[o + y * 9 + x + 1] ? 1 : 0;
        const i = y * 8 + x;
        if (i < 32) hi = (hi | (bit << i)) >>> 0; else lo = (lo | (bit << (i - 32))) >>> 0;
      }
    }
    out.push(hi, lo);
  }
  return Buffer.from(Uint32Array.from(out).buffer);
}

/** Lossless cut of a segment, made with the exact same seek as the test encode so frames line up 1:1. */
export async function refCut(src: string, ss: number, t: number, out: string, fpsOut?: number) {
  const r = await run(BIN.ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-ss', ss.toFixed(2), '-i', src, '-t', String(t), '-map', '0:v:0', '-an', '-sn',
    ...(fpsOut ? ['-vf', `fps=${fpsOut}`] : []), '-c:v', 'ffv1', out]);
  if (r.code) throw new Error('reference cut failed: ' + r.stderr.trim().slice(-200));
}

export async function vmaf(dist: string, ref: string, w: number, h: number) {
  const r = await run(BIN.ffmpeg, ['-hide_banner', '-i', dist, '-i', ref, '-lavfi',
    `[0:v]scale=${w}:${h}:flags=bicubic,format=yuv420p,setpts=PTS-STARTPTS[d];[1:v]format=yuv420p,setpts=PTS-STARTPTS[r];[d][r]libvmaf=n_threads=8:n_subsample=2`,
    '-f', 'null', '-']);
  const m = r.stderr.match(/VMAF score:\s*([\d.]+)/);
  if (!m) throw new Error('vmaf failed: ' + r.stderr.slice(-200));
  return +m[1];
}

export async function thumb(src: string, at: number, out: string) {
  const r = await run(BIN.ffmpeg, ['-v', 'error', '-y', '-ss', at.toFixed(1), '-i', src, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '5', out]);
  if (r.code) throw new Error('thumb failed');
}

/** Full-quality still at time t, scaled to w×h so original and encode line up for comparison. */
export async function frameAt(src: string, t: number, w: number, h: number, out: string) {
  const r = await run(BIN.ffmpeg, ['-v', 'error', '-y', '-ss', t.toFixed(2), '-i', src, '-frames:v', '1', '-vf', `scale=${w}:${h}:flags=bicubic`, '-q:v', '2', out]);
  if (r.code) throw new Error('frame failed: ' + r.stderr.slice(-200));
}

/** Can we decode frames near the end? Catches truncated downloads/copies cheaply. */
export async function tailCheck(file: string, dur: number) {
  const at = async (t: number) => {
    const r = await run(BIN.ffmpeg, ['-v', 'error', '-ss', Math.max(0, t).toFixed(2), '-i', file, '-map', '0:v:0', '-frames:v', '3', '-f', 'framecrc', '-']);
    return r.stdout.toString().split('\n').some((l) => l && !l.startsWith('#'));
  };
  // The video track often ends a few seconds before the container duration (trailing audio), so a miss near
  // the very end isn't proof of truncation – confirm a bit earlier before flagging the file.
  return (await at(dur - 4)) || (await at(dur - 30)) || (await at(dur * 0.9));
}

/**
 * Where the video and each audio track really end (seconds from the first packet), from a full packet scan.
 * Reads the whole file but decodes nothing; seeking is not reliable enough on damaged or index-less files.
 */
export async function trackEnds(file: string) {
  const { streams = [] } = JSON.parse((await run(BIN.ffprobe, ['-v', 'error', '-of', 'json', '-show_entries', 'stream=index,codec_type:stream_disposition=attached_pic', file])).stdout.toString() || '{}');
  const video = streams.find((s: any) => s.codec_type === 'video' && !s.disposition?.attached_pic)?.index;
  const audio: number[] = streams.filter((s: any) => s.codec_type === 'audio').map((s: any) => s.index);
  const end = new Map<number, number>();
  let buf = '', first = Infinity;
  const line = (l: string) => {
    const [i, pts, dts, dur] = l.trim().split(',');
    const t = Number.isFinite(parseFloat(pts)) ? parseFloat(pts) : parseFloat(dts);
    const ix = +i;
    if (!Number.isFinite(t) || (ix !== video && !audio.includes(ix))) return;
    first = Math.min(first, t);
    end.set(ix, Math.max(end.get(ix) ?? -Infinity, t + (parseFloat(dur) || 0)));
  };
  const r = await run(BIN.ffprobe, ['-v', 'error', '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time', '-of', 'csv=p=0', file], {
    onStdout: (b) => { buf += b.toString(); const ls = buf.split('\n'); buf = ls.pop()!; ls.forEach(line); },
  });
  if (buf) line(buf);
  const at = (ix: number | undefined) => (r.code === 0 && ix != null && end.has(ix) ? end.get(ix)! - first : null);
  return { video: at(video), audio: audio.map(at) };
}

/**
 * Is an encode complete, ignoring tracks that were dropped on purpose? The container length is that of its longest
 * track, so dropping a dub that outlasts the video legitimately shortens the file. Returns null when complete.
 */
export async function lengthProblem(src: string, dst: string, keptAudio: number[]) {
  const a = await trackEnds(src), b = await trackEnds(dst);
  const pairs: [string, number | null | undefined, number | null | undefined][] = [['video', a.video, b.video],
    ...keptAudio.map((ai, k) => [`audio track ${k + 1}`, a.audio[ai], b.audio[k]] as [string, number | null | undefined, number | null | undefined])];
  for (const [name, x, y] of pairs) {
    if (x == null || y == null) return `could not measure ${name}`; // never guess: keep the original
    if (Math.abs(x - y) > Math.max(2, x * 0.01)) return `${name} is ${y.toFixed(1)}s, source ${x.toFixed(1)}s`;
  }
  return null;
}

/** Full decode of the file, collecting decoder/demuxer errors. */
export async function deepCheck(file: string, onStdout?: (b: Buffer) => void) {
  const r = await run(BIN.ffmpeg, ['-v', 'error', '-threads', '2', '-i', file, '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-', '-progress', 'pipe:1', '-nostats'], { onStdout });
  const lines = r.stderr.split('\n').map((s) => s.trim()).filter(Boolean);
  return {
    errors: lines.length, first: lines[0] || (r.code ? 'decoder exited with an error' : ''), failed: r.code !== 0,
    tsOnly: lines.length > 0 && lines.every((l) => /timestamp|dts|pts|monoton|non-increasing/i.test(l)),
  };
}

/** Rewrap streams into a fresh MKV, regenerating timestamps/index and dropping corrupt packets. */
export function remuxArgs(src: string, out: string) {
  return ['-hide_banner', '-v', 'error', '-y', '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err', '-i', src,
    '-map', '0:v:0', '-map', '0:a?', '-map', '0:s?', '-map', '0:t?', '-c', 'copy', '-max_muxing_queue_size', '4096', '-progress', 'pipe:1', '-nostats', out];
}

const MP4_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'opus', 'alac']);
const REENC_AUDIO = new Set(['flac', 'truehd', 'mlp', 'wavpack', 'tta', 'ape', 'wmapro', 'wmav1', 'wmav2', 'wmalossless', 'cook', 'sipr', 'ra_144', 'ra_288', 'adpcm_ms', 'adpcm_ima_wav']);

export interface EncOpts {
  enc: Encoder; q: number; src: string; out: string; container: 'mkv' | 'mp4'; width: number; height: number;
  acodec?: string | null; abitrate?: number | null; achannels?: number | null; audioCodec?: 'aac' | 'opus'; audioTarget?: number;
  subs?: boolean; ss?: number; t?: number; noAudio?: boolean; videoCopy?: boolean;
  fps?: number; maxHeight?: number; maxFps?: number; hwdec?: boolean; repair?: boolean; progress?: boolean;
  /** Per-track audio/subtitle/attachment args from tracks.ts; replaces the simple all-tracks handling. */
  trackArgs?: string[];
  amfQuality?: string; x265Preset?: string; svtPreset?: number; tenBit?: boolean;
}

/** Should the audio be re-encoded (incompatible, lossless, or just oversized)? */
export function audioNeedsReencode(o: Pick<EncOpts, 'acodec' | 'abitrate' | 'container' | 'audioTarget'>) {
  const ac = o.acodec || '';
  if (!ac) return false;
  if (ac.startsWith('pcm_') || REENC_AUDIO.has(ac)) return true;
  if (o.container === 'mp4' && !MP4_AUDIO.has(ac)) return true;
  return !!(o.audioTarget && o.abitrate && o.abitrate > o.audioTarget * 1.3);
}

export function encodeArgs(o: EncOpts) {
  const a = ['-hide_banner', '-v', 'error', '-y'];
  if (o.repair) a.push('-err_detect', 'ignore_err', '-fflags', '+genpts+discardcorrupt');
  if (o.hwdec && !o.videoCopy) a.push('-hwaccel', 'auto');
  if (o.ss != null) a.push('-ss', o.ss.toFixed(2));
  a.push('-i', o.src);
  if (o.t != null) a.push('-t', String(o.t));
  a.push('-map', '0:v:0');
  const legacy = !o.trackArgs;
  if (legacy && !o.noAudio) a.push('-map', '0:a?');
  if (legacy && o.container === 'mkv' && o.subs) a.push('-map', '0:s?', '-c:s', 'copy');
  a.push('-map_metadata', '0', '-map_chapters', '0');
  if (o.videoCopy) a.push('-c:v', 'copy');
  else {
    const H = o.maxHeight && o.height > o.maxHeight ? o.maxHeight - (o.maxHeight % 2) : 0;
    if (H) a.push('-vf', `scale=-2:${H}`);
    else if (o.width % 2 || o.height % 2) a.push('-vf', 'crop=trunc(iw/2)*2:trunc(ih/2)*2');
    if (o.maxFps && o.fps && o.fps > o.maxFps + 0.5) a.push('-fpsmax', String(o.maxFps));
    const q = String(o.q);
    if (o.enc === 'hevc_amf') a.push('-c:v', 'hevc_amf', '-quality', o.amfQuality || 'balanced', '-rc', 'cqp', '-qp_i', q, '-qp_p', q, '-pix_fmt', 'nv12');
    else if (o.enc === 'libx265') a.push('-c:v', 'libx265', '-preset', o.x265Preset || 'fast', '-crf', q, '-pix_fmt', o.tenBit ? 'yuv420p10le' : 'yuv420p', '-x265-params', 'log-level=error');
    else a.push('-c:v', 'libsvtav1', '-preset', String(o.svtPreset ?? 8), '-crf', q, '-pix_fmt', 'yuv420p10le');
    if (o.container === 'mp4' && o.enc !== 'libsvtav1') a.push('-tag:v', 'hvc1');
  }
  if (o.trackArgs) a.push(...o.trackArgs);
  else if (!o.noAudio) {
    if (audioNeedsReencode(o)) {
      const br = Math.round((o.audioTarget || 160000) / 1000);
      a.push('-c:a', o.audioCodec === 'opus' ? 'libopus' : 'aac', '-b:a', `${br}k`);
      if (o.audioCodec === 'opus') a.push('-mapping_family', '1');
    } else a.push('-c:a', 'copy');
  }
  if (o.container === 'mp4') a.push('-movflags', '+faststart');
  a.push('-max_muxing_queue_size', '4096');
  if (o.progress) a.push('-progress', 'pipe:1', '-nostats');
  a.push(o.out);
  return a;
}

/** Browser-playable fragmented MP4 stream starting at t (video copied when the browser can decode it). */
export function streamArgs(src: string, t: number, codec: string, transcode: boolean) {
  const copy = !transcode && ['h264', 'hevc', 'av1', 'vp9'].includes(codec);
  return ['-v', 'error', '-ss', t.toFixed(1), '-i', src, '-map', '0:v:0', '-map', '0:a:0?',
    ...(copy ? ['-c:v', 'copy', ...(codec === 'hevc' ? ['-tag:v', 'hvc1'] : [])]
      : ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '23', '-qp_p', '23', '-pix_fmt', 'nv12', '-vf', 'scale=-2:min(ih\\,1080)']),
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'];
}
