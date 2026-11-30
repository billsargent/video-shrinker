import { q } from './db.js';
import { audioTarget, type Settings } from './settings.js';

// Rough bitrate needed by each codec relative to HEVC for the same quality.
const EFF: Record<string, number> = {
  mpeg1video: 3, mpeg2video: 2.5, mpeg4: 1.9, msmpeg4v1: 2, msmpeg4v2: 2, msmpeg4v3: 2, wmv1: 2.2, wmv2: 2.2, wmv3: 1.9,
  vc1: 1.7, h263: 2.5, flv1: 2.2, rv30: 2, rv40: 1.8, mjpeg: 6, prores: 8, dvvideo: 5, rawvideo: 20, theora: 1.8,
  h264: 1.5, vp8: 1.5, vp9: 1.05, hevc: 1, av1: 0.85,
};
const MODERN = new Set(['hevc', 'av1', 'vp9']);

export type Decision = 'encode' | 'sample' | 'audio' | 'skip';
export interface Score { decision: Decision; reason: string; bpp: number; pred: number; priority: number }
interface P { codec: string; width: number; height: number; fps: number; duration: number; bitrate: number; vbitrate: number; abitrate: number; achannels: number; audio_lossless: number }

// ---- Learning: compare predictions with real results, per source codec ----
let cal = { t: 0, m: new Map<string, { factor: number; n: number }>() };
export function calibration() {
  if (Date.now() - cal.t < 60_000) return cal.m;
  const rows = q.all(`SELECT src_codec c, (1.0 - new_size*1.0/orig_size) / pred_saving r FROM files
    WHERE status='done' AND src_codec IS NOT NULL AND pred_saving > 0.03 AND orig_size > 0 AND COALESCE(reason,'') NOT LIKE 'repaired%' AND COALESCE(reason,'') NOT LIKE 'audio%'`);
  const by = new Map<string, number[]>();
  for (const r of rows) { let l = by.get(r.c); if (!l) by.set(r.c, (l = [])); l.push(r.r); }
  const m = new Map<string, { factor: number; n: number }>();
  for (const [c, l] of by) if (l.length >= 10) {
    l.sort((a, b) => a - b);
    m.set(c, { factor: Math.min(2, Math.max(0.5, l[Math.floor(l.length / 2)])), n: l.length });
  }
  cal = { t: Date.now(), m };
  return m;
}

export function score(p: P, size: number, s: Settings, encodedByUs: boolean): Score {
  const px = p.width * p.height;
  if (!px || !p.duration || !p.vbitrate) return { decision: 'skip', reason: 'unreadable resolution/duration/bitrate', bpp: 0, pred: 0, priority: 0 };
  const bpp = p.vbitrate / (px * p.fps);
  const base = { bpp, pred: 0, priority: 0 };
  if (encodedByUs) return { ...base, decision: 'skip', reason: 'already encoded by this app' };
  if (size < s.minSizeMB * 1e6) return { ...base, decision: 'skip', reason: `smaller than ${s.minSizeMB} MB` };

  // --- video ---
  const encFactor = s.encoder === 'hevc_amf' ? 1.25 : s.encoder === 'libsvtav1' ? 0.8 : 1;
  const target = 0.05 * Math.pow((1920 * 1080) / px, 0.3) * encFactor; // "good enough" bpp at this resolution
  const eff = (EFF[p.codec] ?? 1.5) / encFactor;
  const newBpp = bpp > target ? Math.max(target, bpp / eff) : bpp / eff;
  const H = s.maxHeight && p.height > s.maxHeight ? s.maxHeight : p.height;
  const fpsOut = s.maxFps && p.fps > s.maxFps + 0.5 ? s.maxFps : p.fps;
  const reduce = Math.pow((H / p.height) ** 2, 0.75) * Math.pow(fpsOut / p.fps, 0.85);
  const resized = reduce < 0.99;
  const vshare = p.bitrate ? Math.min(1, p.vbitrate / p.bitrate) : 0.9;
  const factor = s.learn ? calibration().get(p.codec)?.factor ?? 1 : 1;
  const vPred = Math.min(0.95, Math.max(0, (1 - (newBpp / bpp) * reduce) * vshare * factor));

  // --- audio: lossless or oversized tracks ---
  const aT = audioTarget(s, p.achannels || 2);
  const audioBig = p.achannels > 0 && (p.audio_lossless === 1 || p.abitrate > aT * 1.3);
  const aPred = audioBig && p.bitrate ? Math.max(0, (p.abitrate - aT) / p.bitrate) : 0;
  const aNote = audioBig ? ` + audio ${Math.round(p.abitrate / 1000)}k→${Math.round(aT / 1000)}k` : '';

  const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
  const norm = Math.max(1, (p.duration * px) / (1920 * 1080));
  if (vPred < s.minSaving * 0.6) {
    if (aPred >= 0.05) return { bpp, pred: aPred, priority: (size * aPred) / (p.duration / 20), decision: 'audio', reason: `audio only: ${Math.round(p.abitrate / 1000)}k→${Math.round(aT / 1000)}k saves ~${pct(aPred)}` };
    return { ...base, decision: 'skip', reason: `predicted saving only ${pct(vPred)} (${p.codec}, ${bpp.toFixed(3)} bpp)` };
  }
  const pred = Math.min(0.97, vPred + aPred);
  const r = { bpp, pred, priority: (size * pred) / norm };
  if (!resized && (vPred < s.minSaving + 0.15 || MODERN.has(p.codec)))
    return { ...r, decision: s.useSampling ? 'sample' : pred >= s.minSaving ? 'encode' : 'skip', reason: `borderline: predicted ${pct(pred)}${aNote}` };
  return { ...r, decision: 'encode', reason: `predicted ${pct(pred)}${resized ? ' (resize/fps cap)' : ''}${aNote}${factor !== 1 ? ` · learned ×${factor.toFixed(2)}` : ''}` };
}
