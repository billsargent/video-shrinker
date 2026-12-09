import fs from 'node:fs';
import path from 'node:path';
import { q, TMP_DIR } from './db.js';

export type Encoder = 'hevc_amf' | 'libx265' | 'libsvtav1';
export interface Settings {
  folders: string[];
  encoder: Encoder;
  quality: Record<Encoder, number>; // QP for AMF, CRF for x265/svt-av1
  vmafTarget: number;
  useSampling: boolean;
  tryX265: boolean;
  minSaving: number; // 0..1
  minSizeMB: number;
  container: 'mkv' | 'mp4';
  originals: 'replace' | 'recycle' | 'move';
  moveDir: string;
  encodeConcurrency: number;
  analyzeConcurrency: number;
  dupes: boolean;
  dupeThreshold: number; // 0..1 containment
  waitForAnalysis: boolean;
  scheduleOn: boolean;
  scheduleStart: number;
  scheduleEnd: number;
  minFreeGB: number;
  extensions: string[];
  ffmpegPath: string;
  ffprobePath: string;
  maxHeight: number; // 0 = keep resolution
  maxFps: number; // 0 = keep frame rate
  hwDecode: boolean;
  tailCheck: boolean;
  learn: boolean;
  keepDates: boolean;
  scheduleHardStop: boolean;
  audioCodec: 'aac' | 'opus';
  audioKbps: number; // target for stereo; scaled up for surround
  keepAudioLangs: string[]; // e.g. ['jpn']; empty = keep every audio track
  detectAudioLang: boolean; // verify languages by listening (whisper)
  keepCommentary: boolean;
  scratchDir: string; // '' = app's data/tmp folder
  amfQuality: 'speed' | 'balanced' | 'quality'; // AMD encoder speed preset
  x265Preset: string; // ultrafast … veryslow
  svtPreset: number; // SVT-AV1 0 (slowest) … 13 (fastest)
  tenBit: boolean; // 10-bit output for x265 (AV1 is always 10-bit; the AMD HEVC encoder here is 8-bit only)
  profiles: Profile[];
  profileName?: string; // set at runtime by settingsFor()
  encodeInScratch: boolean;
}

export const defaults: Settings = {
  folders: [],
  encoder: 'hevc_amf',
  quality: { hevc_amf: 26, libx265: 26, libsvtav1: 35 },
  vmafTarget: 93,
  useSampling: true,
  tryX265: true,
  minSaving: 0.15,
  minSizeMB: 20,
  container: 'mkv',
  originals: 'recycle',
  moveDir: '',
  encodeConcurrency: 1,
  analyzeConcurrency: 4,
  dupes: true,
  dupeThreshold: 0.6,
  waitForAnalysis: false,
  scheduleOn: false,
  scheduleStart: 22,
  scheduleEnd: 7,
  minFreeGB: 20,
  extensions: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'm4v', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts', 'webm', '3gp', 'vob', 'divx', 'ogv', 'asf', 'rm', 'rmvb'],
  ffmpegPath: '',
  ffprobePath: '',
  maxHeight: 0,
  maxFps: 0,
  hwDecode: true,
  tailCheck: true,
  learn: true,
  keepDates: true,
  scheduleHardStop: false,
  audioCodec: 'aac',
  audioKbps: 160,
  keepAudioLangs: [],
  detectAudioLang: true,
  keepCommentary: false,
  scratchDir: '',
  amfQuality: 'balanced',
  x265Preset: 'fast',
  svtPreset: 8,
  tenBit: false,
  profiles: [],
  encodeInScratch: false,
};

/** Working folder for test clips, reference cuts and stills. Always an app-owned subfolder, so cleanup never touches user files. */
export function scratchDir() {
  const base = getSettings().scratchDir;
  const d = base ? path.join(base, 'video-shrinker-tmp') : TMP_DIR;
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Target audio bitrate (bps) for a given channel count. */
export const audioTarget = (s: Settings, ch: number) => Math.round(s.audioKbps * 1000 * (ch > 2 ? Math.min(ch, 8) / 2 * 0.75 : 1));

let cache: Settings | null = null;
/** Forget cached settings (after switching to another library's database). */
export function resetSettingsCache() { cache = null; }
/** Per-folder overrides. A null/undefined field means "use the global setting"; an empty keepAudioLangs means "keep all". */
export interface Profile {
  name: string;
  folder: string;
  encoder?: Encoder | null;
  maxHeight?: number | null;
  maxFps?: number | null;
  keepAudioLangs?: string[] | null;
  minSaving?: number | null;
}
const PROFILE_KEYS = ['encoder', 'maxHeight', 'maxFps', 'keepAudioLangs', 'minSaving'] as const;

/** Settings for one file: the global settings with the most specific matching folder profile applied on top. */
export function settingsFor(file: string): Settings {
  const s = getSettings();
  const f = String(file).toLowerCase().replace(/\//g, '\\');
  let best: Profile | undefined, bestLen = -1;
  for (const p of s.profiles || []) {
    const d = String(p.folder || '').toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
    if (d && f.startsWith(d + '\\') && d.length > bestLen) { best = p; bestLen = d.length; }
  }
  if (!best) return s;
  const o: any = { ...s, profileName: best.name || best.folder };
  for (const k of PROFILE_KEYS) if ((best as any)[k] != null) o[k] = (best as any)[k];
  return o;
}

export function getSettings(): Settings {
  if (!cache) {
    const r = q.get("SELECT v FROM kv WHERE k='settings'");
    const saved = r ? JSON.parse(r.v) : {};
    cache = { ...defaults, ...saved, quality: { ...defaults.quality, ...(saved.quality || {}) } };
  }
  return cache!;
}
export function saveSettings(p: Partial<Settings>) {
  cache = { ...getSettings(), ...p };
  // Guard numeric fields against blank/NaN inputs (e.g. concurrency 0 would silently halt everything).
  const c = cache!, int = (v: any, min: number, max: number, def: number) => (Number.isFinite(+v) ? Math.min(max, Math.max(min, Math.round(+v))) : def);
  c.encodeConcurrency = int(c.encodeConcurrency, 1, 8, 1);
  c.analyzeConcurrency = int(c.analyzeConcurrency, 1, 16, 4);
  c.scheduleStart = int(c.scheduleStart, 0, 23, 22);
  c.scheduleEnd = int(c.scheduleEnd, 0, 23, 7);
  c.minSaving = Number.isFinite(+c.minSaving) ? Math.min(0.9, Math.max(0, +c.minSaving)) : 0.15;
  c.audioKbps = int(c.audioKbps, 32, 640, 160);
  q.run("INSERT INTO kv(k,v) VALUES('settings',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify(cache));
  return cache;
}
