import { q } from './db.js';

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
};

let cache: Settings | null = null;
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
  q.run("INSERT INTO kv(k,v) VALUES('settings',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify(cache));
  return cache;
}
