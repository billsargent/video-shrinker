import { spawn, ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { Encoder } from './settings.js';

export const running = new Set<ChildProcess>();
export const BIN = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
export function applyBin(s: { ffmpegPath?: string; ffprobePath?: string }) {
  BIN.ffmpeg = s.ffmpegPath || process.env.FFMPEG || 'ffmpeg';
  BIN.ffprobe = s.ffprobePath || process.env.FFPROBE || 'ffprobe';
}

/** Open a native Windows folder/file dialog on this PC and return the chosen path (null if cancelled). */
export async function pickPath(kind: 'folder' | 'file', title: string, start?: string) {
  const ps = kind === 'folder'
    ? `$d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description=$env:VR_TITLE; $d.ShowNewFolderButton=$true; if($env:VR_START){$d.SelectedPath=$env:VR_START}; if($d.ShowDialog($f) -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}`
    : `$d=New-Object System.Windows.Forms.OpenFileDialog; $d.Title=$env:VR_TITLE; $d.Filter='Programs (*.exe)|*.exe|All files (*.*)|*.*'; if($env:VR_START){$d.InitialDirectory=[IO.Path]::GetDirectoryName($env:VR_START)}; if($d.ShowDialog($f) -eq 'OK'){[Console]::Out.Write($d.FileName)}`;
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $f=New-Object System.Windows.Forms.Form -Property @{TopMost=$true}; ${ps}`;
  const r = await run('powershell', ['-NoProfile', '-STA', '-Command', script], { env: { ...process.env, VR_TITLE: title, VR_START: start || '' } });
  const p = r.stdout.toString('utf8').trim();
  return p || null;
}

/** Returns a list of problems with the ffmpeg install (empty = OK). */
export async function checkTools() {
  const issues: string[] = [];
  for (const [k, b] of Object.entries(BIN)) {
    try { const r = await run(b, ['-version']); if (r.code) issues.push(`${k} failed to run`); } catch { issues.push(`${k} not found (set ${k.toUpperCase()} env var or add it to PATH)`); }
  }
  if (!issues.length) {
    const f = await run(BIN.ffmpeg, ['-hide_banner', '-filters']);
    if (!f.stdout.toString().includes('libvmaf')) issues.push('ffmpeg has no libvmaf – smart sampling will fail (use a "full" build)');
  }
  return issues;
}

export function run(cmd: string, args: string[], opts: { onStdout?: (b: Buffer) => void; env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<{ code: number; stdout: Buffer; stderr: string }>((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, env: opts.env });
    running.add(p);
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (b: Buffer) => (opts.onStdout ? opts.onStdout(b) : out.push(b)));
    p.stderr.on('data', (b: Buffer) => { err += b.toString(); if (err.length > 40000) err = err.slice(-20000); });
    p.on('error', (e) => { running.delete(p); reject(e); });
    p.on('close', (code) => { running.delete(p); resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err }); });
  });
}
export const killAll = () => { for (const p of running) p.kill('SIGKILL'); };

export async function probe(file: string) {
  const r = await run(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code) throw new Error(r.stderr.trim().slice(-300) || 'ffprobe failed');
  const j = JSON.parse(r.stdout.toString());
  const streams: any[] = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!v) throw new Error('no video stream');
  const a = streams.find((s) => s.codec_type === 'audio');
  const duration = +j.format?.duration || +v.duration || 0;
  const [n, d] = String(v.avg_frame_rate || v.r_frame_rate || '0/1').split('/').map(Number);
  let fps = n / (d || 1);
  if (!isFinite(fps) || fps <= 1 || fps > 240) fps = 30;
  const size = +j.format?.size || 0;
  const bitrate = +j.format?.bit_rate || (duration ? (size * 8) / duration : 0);
  let abr = 0;
  for (const s of streams) if (s.codec_type === 'audio') abr += +s.bit_rate || 160000;
  const vbitrate = Math.round(+v.bit_rate || Math.max(bitrate - abr, bitrate * 0.5));
  return { codec: v.codec_name as string, width: v.width as number, height: v.height as number, fps, duration, bitrate: Math.round(bitrate), vbitrate, acodec: (a?.codec_name ?? null) as string | null, pix_fmt: (v.pix_fmt ?? null) as string | null };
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
    if (sd >= 6) { // skip near-flat frames (black/fades) – they match everything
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
export async function refCut(src: string, ss: number, t: number, out: string) {
  const r = await run(BIN.ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-ss', ss.toFixed(2), '-i', src, '-t', String(t), '-map', '0:v:0', '-an', '-sn', '-c:v', 'ffv1', out]);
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

const MP4_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'opus', 'alac']);
const REENC_AUDIO = new Set(['flac', 'truehd', 'wmapro', 'wmav1', 'wmav2', 'wmalossless', 'cook', 'sipr', 'ra_144', 'ra_288', 'adpcm_ms', 'adpcm_ima_wav']);

export function encodeArgs(o: { enc: Encoder; q: number; src: string; out: string; container: 'mkv' | 'mp4'; acodec?: string | null; subs?: boolean; ss?: number; t?: number; noAudio?: boolean; width: number; height: number; progress?: boolean }) {
  const a = ['-hide_banner', '-v', 'error', '-y'];
  if (o.ss != null) a.push('-ss', o.ss.toFixed(2));
  a.push('-i', o.src);
  if (o.t != null) a.push('-t', String(o.t));
  a.push('-map', '0:v:0');
  if (!o.noAudio) a.push('-map', '0:a?');
  if (o.container === 'mkv' && o.subs) a.push('-map', '0:s?', '-c:s', 'copy');
  a.push('-map_metadata', '0', '-map_chapters', '0');
  if (o.width % 2 || o.height % 2) a.push('-vf', 'crop=trunc(iw/2)*2:trunc(ih/2)*2');
  const q = String(o.q);
  if (o.enc === 'hevc_amf') a.push('-c:v', 'hevc_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', q, '-qp_p', q, '-pix_fmt', 'nv12');
  else if (o.enc === 'libx265') a.push('-c:v', 'libx265', '-preset', 'fast', '-crf', q, '-pix_fmt', 'yuv420p', '-x265-params', 'log-level=error');
  else a.push('-c:v', 'libsvtav1', '-preset', '8', '-crf', q, '-pix_fmt', 'yuv420p10le');
  if (o.container === 'mp4' && o.enc !== 'libsvtav1') a.push('-tag:v', 'hvc1');
  if (!o.noAudio) {
    const ac = o.acodec || '';
    const reenc = ac.startsWith('pcm_') || REENC_AUDIO.has(ac) || (o.container === 'mp4' && ac !== '' && !MP4_AUDIO.has(ac));
    a.push(...(reenc ? ['-c:a', 'aac', '-b:a', '160k'] : ['-c:a', 'copy']));
  }
  if (o.container === 'mp4') a.push('-movflags', '+faststart');
  a.push('-max_muxing_queue_size', '4096');
  if (o.progress) a.push('-progress', 'pipe:1', '-nostats');
  a.push(o.out);
  return a;
}
