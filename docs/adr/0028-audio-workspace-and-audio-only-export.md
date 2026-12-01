# Audio workspace and audio-only export

YAFFW adds **Audio** as a third workspace alongside Cut and Edit (`Cut | Edit | Audio`), and extends Cut to open, preview, trim, and export a single audio-only file.

## Cut single-audio-file workflow

A Cut **Ready media asset** now requires readable media with known positive duration and at least one video **or** audio media track. When an active Cut asset has no video track, Cut keeps its Cinema workbench layout and renders an Audio Preview Stage in the Preview viewer panel (title, audio specs, live timecode, and live Master peak meter) while `PreviewAudioEngine` remains the sole preview transport authority. Cut skips video-only scrub/MSE/thumbnail pipelines for audio-only assets.

Cut **Track volume** remains percentage-based and extends from `0–100%` to `0–200%`: `0–100%` preserves the existing quadratic taper `(p / 100)^2`, and `100–200%` applies linear boost from `1.0` (`0 dB`) to `2.0` (`+6 dB`) with unity reset at `100%`.

## Multi-format audio-only export

YAFFW exposes six Mediabunny-backed audio-only output containers across Cut and the Audio workspace: **M4A (AAC)** (`Mp4OutputFormat` audio-only), **WAV (PCM)** (`WavOutputFormat`), **MP3** (`Mp3OutputFormat`), **FLAC** (`FlacOutputFormat`), **OGG (Opus)** (`OggOutputFormat`), and **AAC (ADTS)** (`AdtsOutputFormat`). MP3 encoding uses `@mediabunny/mp3-encoder`, registered lazily only when the runtime reports `!await canEncodeAudio("mp3")`.

Audio-only Cut sessions default to **M4A (AAC)**. Video Cut sessions may also pick any audio-only container in **Output settings** to extract audio without video. Cut's stream-copy path bypasses single-track stream copy when targeting non-timestamped containers (`wav`, `mp3`, `flac`, `adts`) if source offsets or packet gaps require rendered PCM.

## Audio workspace

The **Audio workspace** is a session-local multitrack audio editor with browser **Unload protection** (`beforeunload`), using a Fairlight-inspired split layout (top transport bar, scrollable waveform timeline with time ruler, horizontal/vertical zoom, and a resizable right `Inspector | Files` drawer) styled with `.workbench` OKLCH Dark/Light tokens.

- **Inputs and handoff:** Dropping one or more audio or video files places audio streams sequentially on `A1` (with multi-stream sources expanding onto sibling tracks `A1`, `A2`, … at the same start time). **Insert Cut selection** imports the active Cut selection's audio stream(s) into the Audio workspace.
- **Model (`src/editor-core/audio-session/`):** Integer-microsecond clip instances on ordered audio tracks with undo/redo snapshots. Track mix controls use **dB** (`−60..+10 dB`) and stereo **Pan** (`L100–C–R100`), plus mute, solo, and lock; clips support per-clip gain (`−36..+12 dB`), split/blade, trim, ripple range delete, slip/move across tracks, and head/tail fades.
- **Crossfades:** Adjacent same-track clips support centered handle-based crossfades with **Equal power (`+3 dB`)**, **Linear (`0 dB`)**, and **Dip to silence** curves. When source handles are insufficient, a 1-click **Make room (overlap-shift)** operation trims/shifts the trailing clips to create overlap (and is applied automatically when adding a crossfade on a zero-handle seam, while Dip to silence works with zero handles and zero shift).
- **Playback and waveforms:** Source decoding uses Mediabunny bounded 2-second lookahead windows (never full-file `decodeAudioData` RAM buffers) feeding a live Web Audio per-track `GainNode → StereoPannerNode → AnalyserNode` graph so fader/pan/mute/solo/clip-gain changes apply immediately without rescheduling. Clip waveforms reuse Cut's worker-backed `loadBrowserWaveformLane` cache.
- **Export mix & loudness normalization:** **Export mix** runs a two-pass streaming 5-second-window Mediabunny pipeline: optional Pass 1 computes BS.1770 integrated loudness (`LUFS`) and sample peak (`dBFS`) for targets `Off`, `Peak only (−1 dBFS)`, `Podcast (−16 LUFS)`, `Streaming (−14 LUFS)`, and `Broadcast (−23 LUFS)`, applying ceiling-clamped linear gain (no hidden limiter) and reporting honestly whenever the `−1 dBFS` peak ceiling holds loudness below target; Pass 2 encodes the chosen audio format into **Generated media** with preview-before-download and an explicit **Download** delivery action.
