import fs from 'node:fs';
import path from 'node:path';
import type { Row } from './db.js';
import { run, encodeArgs, vmaf, refCut, BIN } from './ff.js';
import { scratchDir, type Settings, type Encoder } from './settings.js';

interface Trial { enc: Encoder; q: number; ratio: number; vmaf: number; fail?: boolean }

/** Encode a few short clips, measure size ratio + VMAF, and search for the highest q that still meets the target. */
export async function sample(r: Row, s: Settings, stage: (m: string, pct: number) => void) {
  const SEG = Math.min(5, r.duration);
  const starts = r.duration < 30 ? [0] : [0.15, 0.45, 0.75].map((x) => r.duration * x);
  const vshare = r.bitrate ? Math.min(1, r.vbitrate / r.bitrate) : 0.9;
  const fpsOut = s.maxFps && r.fps > s.maxFps + 0.5 ? s.maxFps : undefined;
  const refs: string[] = [];
  let trials = 0;

  async function trial(enc: Encoder, q: number): Promise<Trial> {
    let bytes = 0;
    const scores: number[] = [];
    trials++;
    for (const [i, ss] of starts.entries()) {
      stage(`testing ${enc} q${q} · clip ${i + 1}/${starts.length}`, Math.min(95, (trials - 1) * 30 + ((i + 1) / starts.length) * 30));
      if (!refs[i]) { const ref = path.join(scratchDir(), `s${r.id}_${i}_ref.mkv`); await refCut(r.path, ss, SEG, ref, fpsOut); refs[i] = ref; }
      const out = path.join(scratchDir(), `s${r.id}_${i}.mkv`);
      const res = await run(BIN.ffmpeg, encodeArgs({ enc, q, src: r.path, out, container: 'mkv', ss, t: SEG, noAudio: true, width: r.width, height: r.height, fps: r.fps, maxHeight: s.maxHeight, maxFps: s.maxFps, amfQuality: s.amfQuality, x265Preset: s.x265Preset, svtPreset: s.svtPreset, tenBit: s.tenBit }));
      if (res.code) throw new Error('sample encode failed: ' + res.stderr.trim().slice(-200));
      bytes += fs.statSync(out).size;
      scores.push(await vmaf(out, refs[i], r.width, r.height));
      fs.rmSync(out, { force: true });
    }
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    return { enc, q, ratio: bytes / ((r.vbitrate / 8) * SEG * starts.length), vmaf: (mean + Math.min(...scores)) / 2 };
  }

  async function search(enc: Encoder): Promise<Trial> {
    const q0 = s.quality[enc];
    const t = await trial(enc, q0);
    if (t.vmaf >= s.vmafTarget) {
      if (t.vmaf >= s.vmafTarget + 2) { const t2 = await trial(enc, q0 + 3); if (t2.vmaf >= s.vmafTarget) return t2; }
      return t;
    }
    let last = t;
    for (const d of [3, 6]) { last = await trial(enc, q0 - d); if (last.vmaf >= s.vmafTarget) return last; }
    return { ...last, fail: true };
  }

  const saving = (t: Trial) => (1 - t.ratio) * vshare;
  let best: Trial;
  try {
    best = await search(s.encoder);
    if (s.tryX265 && s.encoder !== 'libx265' && (best.fail || saving(best) < s.minSaving + 0.1)) {
      const alt = await search('libx265');
      if (!alt.fail && (best.fail || alt.ratio < best.ratio)) best = alt;
    }
  } finally {
    for (const f of refs) if (f) fs.rmSync(f, { force: true });
  }
  if (best.fail) return { ok: false as const, reason: `VMAF ${best.vmaf.toFixed(1)} below target even at q${best.q}`, vmaf: best.vmaf };
  if (saving(best) < s.minSaving) return { ok: false as const, reason: `test: only ${(saving(best) * 100).toFixed(0)}% saving at VMAF ${best.vmaf.toFixed(1)}`, vmaf: best.vmaf };
  return { ok: true as const, encoder: best.enc, q: best.q, vmaf: best.vmaf };
}
