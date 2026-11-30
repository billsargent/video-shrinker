# Video Shrinker

A local web app for shrinking a large video library with ffmpeg: it re-encodes only the files that are worth it,
keeps quality in check with VMAF, finds duplicates, repairs broken files, and can be paused and resumed at any time.

![Dashboard](docs/screenshots/dashboard.png)

## Features

- **Step-by-step pipeline** – Load → Analyze → Fingerprint → Health check → Encode, each with its own start/pause.
- **Smart triage** – predicts savings from codec and bits-per-pixel; borderline files get short test encodes scored
  with VMAF against a lossless reference, and predictions learn from real results.
- **GPU or CPU encoding** – HEVC via AMD AMF (default), x265 or SVT-AV1; optional downscale / frame-rate cap.
- **Audio** – per-track handling: lossless or oversized tracks are shrunk, and unwanted languages (e.g. dubs) can be
  dropped. Track languages are verified by listening with a local Whisper model, since labels are often wrong.
- **Subtitles & fonts preserved** – subtitle tracks are copied or converted rather than dropped; MKV font attachments are kept.
- **Duplicates** – exact copies plus perceptual keyframe matching that respects order, so re-encodes and clips are
  found without grouping unrelated videos that merely look alike.
- **Health & repair** – detects unreadable, truncated or corrupt files and repairs them by remux or re-encode.
- **Built-in player** – play any file, compare before/after side by side or with a frame wipe.
- **Safe by design** – originals are recycled, moved or replaced only after the new file is verified and staged;
  interrupted jobs recover cleanly on restart.

## Screenshots

Taken with a small demo library.

| Files | Health |
|---|---|
| ![Files](docs/screenshots/files.png) | ![Health](docs/screenshots/health.png) |
| **Duplicates** | **Insights** |
| ![Duplicates](docs/screenshots/duplicates.png) | ![Insights](docs/screenshots/insights.png) |

<details><summary>Settings</summary>

![Settings](docs/screenshots/settings.png)

</details>

Tabs can be linked directly, e.g. `http://localhost:5174/#files?status=done`.

## Requirements

- Node.js 24+ (uses the built-in `node:sqlite`)
- A "full" ffmpeg build (with `libvmaf`, and the `whisper` filter for language detection) – ffmpeg and ffprobe on
  `PATH`, or set their locations in Settings → Tools
- Windows (Recycle Bin, Explorer and native file pickers use Windows APIs)

## Run

```sh
npm install
npm run build
npm start          # http://localhost:5174
```

For development, `npm run dev` serves the UI with hot reload on port 5173.

App data (database, thumbnails, temp files, speech model) lives in `data/`, which is not tracked by git.
