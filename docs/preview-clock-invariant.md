# Preview clock invariant

This document records the preview clock invariant for editor-next. It is the
authority-boundary companion to the manual sync regression path in
`docs/preview-sync-regression.md`.

## Ownership boundaries

The **Single-asset editing session** owns committed editor state:

- the active Ready media asset
- the Selection
- Audio mix decisions
- Export job state and Generated media result state

These values describe what YAFFW can export. They are not updated at preview
frame rate.

**Preview clock state** is volatile playback state owned by preview adapters,
not by the editor session. The preview transport owns the current Playhead,
playing/paused status, playback speed, preview volume, preview mute, and
selection-loop playback behavior while the media asset is loaded. Those facts
are useful for inspection and interaction, but they do not change generated
media unless the user commits an editing decision such as a new Selection or
Audio mix decision.

## Clock authority

YAFFW uses one preview clock authority per playback session.

When preview audio monitoring is active, the audio engine is the preview time
authority. The Preview audio engine provides the media time used by the
Playhead readout, selection-loop checks, waveform/timeline Playhead rendering,
and preview video synchronization.

In audio-master mode, native video is a muted visual follower. Native video is
commanded to the audio clock and receives the same playback speed, but its own
play, pause, seeked, timeupdate, and ended events do not redefine authoritative
preview state. A unified proportional PLL rate controller keeps both MSE and
direct-file video followers within ±25 ms of the audio clock without decoder
flushes, falling back to cooldown-guarded hard seeks only beyond the drift
ceiling. Video `waiting` stalls pause audio and hold the playhead until decoding
resumes.

When no audio preview transport is available, such as video-only media or an
explicit degraded fallback, native video is the preview clock authority. The
fallback is explicit and mutually exclusive with audio-master mode.

While audio preview sources or the audio monitoring adapter are still preparing,
the clock mode is pending. Playback does not start a separate native-video
free-run in that state.

## Waveform and audio monitoring

Visible canvas waveform rendering is selection context. It renders waveform
lanes, mirrored Selection affordances, the time ruler, and the visible Playhead,
but it is not the preview audio transport and does not own preview time.

Preview audio monitoring is a separate adapter concern. It prepares
source-derived Preview audio resources, creates the Preview audio engine, and
applies preview volume, preview mute, preview-only solo, Track volume, channel
handling, and include/exclude decisions to what the user hears. Those preview
resources are bounded, timestamp-aligned PCM windows. One asset-owned provider
retains the input; the engine retains a rate-scaled lookahead horizon (2 s base,
up to 6 s at higher playback speeds), replenishing at a 50 ms cadence and
scheduling chunks no longer than 200 ms against one context/media epoch. Every
track must provide playable PCM, known silence, or explicit failure before
initial playback.

Pause stops sources and pulls while retaining the current bounded window. Speed
changes, channel-mode routing rebuilds, and seeks within the retained window
update or reschedule in place without tearing down decoders; out-of-window seeks
invalidate prior generations. During re-priming, the established audio clock
remains authoritative and holds its media time until playback resumes. Retry
reopens only the failed track while healthy track generations remain reusable.
Selection-loop sources are clipped at the exact Selection end before the
transport seeks to the start.

AudioContext suspension/interruption retains audio-master authority while sources
and pulls stop. Playback availability is separate from decoded-track readiness.
Recovery uses latest playback intent, seek, and speed; explicit Resume audio can
supersede a blocked browser resume. Pause and teardown cancel pending recovery,
and closed contexts cannot resume. The muted video follower stops during
unavailability/preparation and restarts through its native provider only when
audio is playing. Selection entry survives interruption so recovery at the end
wraps once or stops at media end. See [interruption verification](./verification/preview-audio-interruptions.md).

The active Media asset cleanup scope aborts preparation, destroys the engine,
returns iterators, closes caller-owned samples, disposes the input, and drops
all queued PCM references. See
[production verification](./verification/production-preview-audio-window.md).

## Export boundary

Export jobs continue to use the original source media plus the committed
Selection and Audio mix decisions from the Single-asset editing session.
Preview clock ownership, native-video follower correction, WaveSurfer
rendering, preview volume, preview mute, and preview-only solo do not redefine
export inputs. Export precision and Generated media inspection remain separate
export concerns.

## Regression path

The sync fixture regression path is `docs/preview-sync-regression.md` and the
fixture is `public/export-correctness-fixtures/sync-flash-click.mp4`.

The fast Vitest path models the important clock ownership cases without relying
on real browser media rendering:

- play, pause, seek, and frame-step keep controlled audio-clock, Playhead,
  and video-follower media times aligned
- selection-loop playback uses the authoritative audio-master clock at the loop
  boundary
- Audio mix changes, including Track volume, include/exclude, preview solo, and
  channel handling, keep preview audio monitoring on the audio-master clock

Manual QA with `sync-flash-click.mp4` remains the browser-rendering check for
visible A/V alignment.
