import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './db.js';
import { run, BIN } from './ff.js';
import { audioTarget, type Settings } from './settings.js';

// ---------- stream description (stored as JSON in files.streams) ----------
export interface ATrack { aidx: number; codec: string; channels: number; bitrate: number; lossless: boolean; lang: string; title: string }
export interface STrack { sidx: number; codec: string; lang: string; title: string }
export interface Streams { audio: ATrack[]; subs: STrack[]; attachments: number }
export interface APlan { aidx: number; keep: boolean; lang: string; heard: string | null; reencode: boolean; target: number; channels: number; why: string }

export const LOSSLESS_AUDIO = new Set(['flac', 'truehd', 'mlp', 'alac', 'wavpack', 'tta', 'ape', 'wmalossless']);
export const MP4_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'opus', 'alac']);
const REENC_AUDIO = new Set(['wmapro', 'wmav1', 'wmav2', 'cook', 'sipr', 'ra_144', 'ra_288', 'adpcm_ms', 'adpcm_ima_wav']);

const LANG: Record<string, string> = {
  ja: 'jpn', jp: 'jpn', jpn: 'jpn', japanese: 'jpn', en: 'eng', eng: 'eng', english: 'eng', zh: 'zho', chi: 'zho', zho: 'zho', chinese: 'zho',
  ko: 'kor', kor: 'kor', korean: 'kor', es: 'spa', spa: 'spa', spanish: 'spa', fr: 'fra', fre: 'fra', fra: 'fra', french: 'fra',
  de: 'deu', ger: 'deu', deu: 'deu', german: 'deu', it: 'ita', ita: 'ita', pt: 'por', por: 'por', ru: 'rus', rus: 'rus',
};
export const normLang = (x?: string | null) => { const k = (x || '').toLowerCase().trim(); return LANG[k] || (k && k !== 'und' ? k : 'und'); };

export function describeStreams(streams: any[]): Streams {
  const audio: ATrack[] = [], subs: STrack[] = [];
  let attachments = 0;
  for (const s of streams) {
    if (s.codec_type === 'audio') {
      const ch = +s.channels || 2;
      const lossless = String(s.codec_name).startsWith('pcm_') || LOSSLESS_AUDIO.has(s.codec_name) || s.profile === 'DTS-HD MA';
      // Lossless streams often carry no bit_rate tag – estimate generously.
      const br = +s.bit_rate || +s.tags?.BPS || +s.tags?.['BPS-eng'] || (lossless ? ch * (+s.sample_rate || 48000) * (+s.bits_per_raw_sample || 16) * 0.7 : 160000);
      audio.push({ aidx: audio.length, codec: s.codec_name, channels: ch, bitrate: Math.round(br), lossless, lang: normLang(s.tags?.language), title: s.tags?.title || '' });
    } else if (s.codec_type === 'subtitle') subs.push({ sidx: subs.length, codec: s.codec_name, lang: normLang(s.tags?.language), title: s.tags?.title || '' });
    else if (s.codec_type === 'attachment') attachments++;
  }
  return { audio, subs, attachments };
}

// ---------- spoken-language detection (ffmpeg whisper filter) ----------
export const MODEL_REL = 'models/ggml-base.bin';
export const MODEL_PATH = path.join(DATA_DIR, MODEL_REL);
export const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin';
export const modelReady = () => { try { return fs.statSync(MODEL_PATH).size > 100e6; } catch { return false; } };

const EN_WORDS = new Set("the and you i to a is it that what this don't we me no yes my your are was just not do have be he she they it's i'm can know go so oh hey of in on for with".split(' '));
/** Classify a transcript by script; Latin text is only called English when common English words dominate. */
export function classifyText(t: string): string | null {
  const c = (re: RegExp) => (t.match(re) || []).length;
  const kana = c(/[぀-ヿ]/g), han = c(/[一-鿿]/g), hangul = c(/[가-힯]/g), cyr = c(/[Ѐ-ӿ]/g), lat = c(/[a-z]/gi);
  const tot = kana + han + hangul + cyr + lat;
  if (tot < 15) return null; // silence / music / too little speech
  if ((kana + han) / tot > 0.5) return kana >= 3 ? 'jpn' : 'zho';
  if (hangul / tot > 0.5) return 'kor';
  if (cyr / tot > 0.5) return 'rus';
  if (lat / tot > 0.7) {
    const w = t.toLowerCase().match(/[a-z']+/g) || [];
    return w.length && w.filter((x) => EN_WORDS.has(x)).length / w.length > 0.08 ? 'eng' : 'latin-other';
  }
  return null;
}

/** Transcribe a few 20 s samples of one audio track and vote on the language. null = not confident. */
export async function detectTrackLang(file: string, aidx: number, duration: number): Promise<string | null> {
  const starts = duration < 90 ? [Math.max(0, duration / 2 - 10)] : [0.3, 0.5, 0.7].map((x) => duration * x);
  const votes: string[] = [];
  fs.mkdirSync(path.join(DATA_DIR, 'whisper'), { recursive: true });
  for (const ss of starts) {
    const rel = `whisper/${randomUUID()}.txt`; // relative paths keep Windows drive colons out of the filter string
    try {
      const r = await run(BIN.ffmpeg, ['-v', 'error', '-ss', ss.toFixed(1), '-t', '20', '-i', file, '-map', `0:a:${aidx}`, '-vn', '-sn',
        '-af', `whisper=model=${MODEL_REL}:language=auto:queue=20:destination=${rel}:format=text`, '-f', 'null', '-'], { cwd: DATA_DIR });
      if (r.code) continue;
      const lang = classifyText(fs.readFileSync(path.join(DATA_DIR, rel), 'utf8'));
      if (lang) votes.push(lang);
    } catch { /* sample failed – just fewer votes */ } finally { fs.rmSync(path.join(DATA_DIR, rel), { force: true }); }
    if (votes.length >= 2 && votes.filter((v) => v === votes[votes.length - 1]).length >= 2) break; // two agree – no need for a third sample
  }
  if (!votes.length) return null;
  const tally = new Map<string, number>();
  for (const v of votes) tally.set(v, (tally.get(v) || 0) + 1);
  const [best, n] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
  return n >= Math.min(2, starts.length) && best !== 'latin-other' ? best : null;
}

// ---------- planning: which audio tracks to keep / shrink ----------
export async function planAudio(file: string, duration: number, st: Streams, s: Settings, container: 'mkv' | 'mp4', stage?: (m: string) => void) {
  const filter = s.keepAudioLangs.length > 0 && st.audio.length > 1;
  const plan: APlan[] = st.audio.map((a) => ({ aidx: a.aidx, keep: true, lang: a.lang, heard: null, reencode: false, target: 0, channels: a.channels, why: '' }));
  if (filter) {
    const listen = s.detectAudioLang && modelReady();
    for (const [i, a] of st.audio.entries()) {
      if (listen) { stage?.(`listening to audio track ${i + 1}/${st.audio.length}`); plan[i].heard = await detectTrackLang(file, a.aidx, duration); }
      const L = plan[i].heard ?? (a.lang !== 'und' ? a.lang : null);
      const mislabeled = plan[i].heard && a.lang !== 'und' && plan[i].heard !== a.lang ? ` (tagged ${a.lang})` : '';
      if (/comment/i.test(a.title) && !s.keepCommentary) { plan[i].keep = false; plan[i].why = 'commentary'; }
      else if (L && !s.keepAudioLangs.includes(L)) { plan[i].keep = false; plan[i].why = `${L}${plan[i].heard ? ' heard' : ' tag'}${mislabeled}`; }
      else plan[i].why = L ? `${L}${plan[i].heard ? ' heard' : ' tag'}${mislabeled}` : 'language unknown – kept';
      if (L) plan[i].lang = L;
    }
    if (!plan.some((p) => p.keep)) for (const p of plan) { p.keep = true; p.why = 'no track matched keep list – kept all'; }
  }
  let saved = 0;
  for (const [i, a] of st.audio.entries()) {
    const p = plan[i];
    if (!p.keep) { saved += a.bitrate; continue; }
    p.target = audioTarget(s, a.channels);
    p.reencode = a.lossless || REENC_AUDIO.has(a.codec) || (container === 'mp4' && !MP4_AUDIO.has(a.codec)) || a.bitrate > p.target * 1.3;
    if (p.reencode) saved += Math.max(0, a.bitrate - p.target);
  }
  const dropped = plan.filter((p) => !p.keep);
  const shrunk = plan.filter((p) => p.keep && p.reencode);
  const note = [dropped.length ? `drop ${dropped.map((p) => p.lang).join('+')} audio` : '', shrunk.length ? `shrink ${shrunk.length} audio` : ''].filter(Boolean).join(', ');
  return { plan, saved, note, changes: dropped.length + shrunk.length > 0 };
}

// ---------- ffmpeg arguments for audio / subtitles / attachments ----------
const MKV_SUBS = new Set(['ass', 'ssa', 'subrip', 'srt', 'hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'webvtt']);
const TEXT_SUBS = new Set(['ass', 'ssa', 'subrip', 'srt', 'mov_text', 'webvtt', 'text']);
function subAction(codec: string, container: 'mkv' | 'mp4') {
  if (container === 'mkv') return MKV_SUBS.has(codec) ? 'copy' : TEXT_SUBS.has(codec) ? 'srt' : 'drop';
  return codec === 'mov_text' ? 'copy' : TEXT_SUBS.has(codec) ? 'mov_text' : 'drop';
}

export function trackArgs(st: Streams, plan: APlan[], container: 'mkv' | 'mp4', s: Settings, opt: { subs: boolean; attach: boolean; audioFix?: boolean }) {
  const a: string[] = [], notes: string[] = [];
  let k = 0;
  for (const p of plan) {
    if (!p.keep) continue;
    a.push('-map', `0:a:${p.aidx}`);
    if (p.reencode || opt.audioFix) { // audioFix: rebuild even tracks that would normally be copied
      const br = `${Math.round((p.target || audioTarget(s, p.channels || 2)) / 1000)}k`;
      if (s.audioCodec === 'opus') { a.push(`-c:a:${k}`, 'libopus', `-b:a:${k}`, br); if (p.channels > 2) a.push(`-mapping_family:a:${k}`, '1'); }
      else a.push(`-c:a:${k}`, 'aac', `-b:a:${k}`, br);
    } else a.push(`-c:a:${k}`, 'copy');
    if (p.lang && p.lang !== 'und' && p.lang !== 'latin-other') a.push(`-metadata:s:a:${k}`, `language=${p.lang}`);
    a.push(`-disposition:a:${k}`, k === 0 ? 'default' : '0');
    k++;
  }
  if (opt.audioFix && k) { a.push('-af', 'aresample=async=1:first_pts=0'); notes.push('audio rebuilt to get past errors in the source'); }
  const dropped = plan.filter((p) => !p.keep);
  if (dropped.length) notes.push(`audio dropped: ${dropped.map((p) => `${p.lang} (${p.why})`).join(', ')}`);
  if (st.subs.length) {
    if (!opt.subs) notes.push(`⚠ ${st.subs.length} subtitle track(s) dropped (encode failed with them)`);
    else {
      let j = 0;
      const lost: string[] = [];
      for (const sub of st.subs) {
        const act = subAction(sub.codec, container);
        if (act === 'drop') { lost.push(sub.codec); continue; }
        a.push('-map', `0:s:${sub.sidx}`, `-c:s:${j}`, act);
        if (act !== 'copy') notes.push(`subtitle ${sub.codec}→${act}`);
        j++;
      }
      if (lost.length) notes.push(`⚠ ${lost.length} subtitle track(s) dropped (${[...new Set(lost)].join(', ')} not supported in ${container.toUpperCase()})`);
    }
  }
  if (st.attachments) {
    if (container !== 'mkv') notes.push(`⚠ ${st.attachments} attachment(s)/fonts dropped (MP4 can't hold them)`);
    else if (!opt.attach) notes.push(`⚠ ${st.attachments} attachment(s)/fonts dropped (encode failed with them)`);
    else a.push('-map', '0:t', '-c:t', 'copy');
  }
  return { args: a, notes };
}
