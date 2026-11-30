import type { Settings } from './settings.js';

// Rough bitrate needed by each codec relative to HEVC for the same quality.
const EFF: Record<string, number> = {
  mpeg1video: 3, mpeg2video: 2.5, mpeg4: 1.9, msmpeg4v1: 2, msmpeg4v2: 2, msmpeg4v3: 2, wmv1: 2.2, wmv2: 2.2, wmv3: 1.9,
  vc1: 1.7, h263: 2.5, flv1: 2.2, rv30: 2, rv40: 1.8, mjpeg: 6, prores: 8, dvvideo: 5, rawvideo: 20, theora: 1.8,
  h264: 1.5, vp8: 1.5, vp9: 1.05, hevc: 1, av1: 0.85,
};
const MODERN = new Set(['hevc', 'av1', 'vp9']);

export interface Score { decision: 'encode' | 'sample' | 'skip'; reason: string; bpp: number; pred: number; priority: number }

export function score(p: { codec: string; width: number; height: number; fps: number; duration: number; bitrate: number; vbitrate: number }, size: number, s: Settings, encodedByUs: boolean): Score {
  const px = p.width * p.height;
  if (!px || !p.duration || !p.vbitrate) return { decision: 'skip', reason: 'unreadable resolution/duration/bitrate', bpp: 0, pred: 0, priority: 0 };
  const bpp = p.vbitrate / (px * p.fps);
  const base = { bpp, pred: 0, priority: 0 };
  if (encodedByUs) return { ...base, decision: 'skip', reason: 'already encoded by this app' };
  if (size < s.minSizeMB * 1e6) return { ...base, decision: 'skip', reason: `smaller than ${s.minSizeMB} MB` };

  // Target bits-per-pixel for "good enough" HEVC; small frames need more bits per pixel.
  const encFactor = s.encoder === 'hevc_amf' ? 1.25 : s.encoder === 'libsvtav1' ? 0.8 : 1;
  const target = 0.05 * Math.pow((1920 * 1080) / px, 0.3) * encFactor;
  const eff = (EFF[p.codec] ?? 1.5) / encFactor;
  // Above target: we can drop to target quality. At/below target: only the codec-efficiency gain is available
  // (borderline -> the sampler decides with a real test encode).
  const newBpp = bpp > target ? Math.max(target, bpp / eff) : bpp / eff;
  const vshare = p.bitrate ? Math.min(1, p.vbitrate / p.bitrate) : 0.9;
  const pred = Math.max(0, (1 - newBpp / bpp) * vshare);
  const priority = (size * pred) / Math.max(1, (p.duration * px) / (1920 * 1080)); // bytes saved per normalised encode second
  const r = { bpp, pred, priority };
  const pct = `${(pred * 100).toFixed(0)}%`;
  if (pred < s.minSaving * 0.6) return { ...r, decision: 'skip', reason: `predicted saving only ${pct} (${p.codec}, ${bpp.toFixed(3)} bpp)` };
  if (pred < s.minSaving + 0.15 || MODERN.has(p.codec)) return { ...r, decision: s.useSampling ? 'sample' : pred >= s.minSaving ? 'encode' : 'skip', reason: `borderline: predicted ${pct}` };
  return { ...r, decision: 'encode', reason: `predicted ${pct}` };
}
