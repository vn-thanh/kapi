# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project is maintained by [release-please](https://github.com/googleapis/release-please) — future entries are generated automatically from Conventional Commits.

## [1.7.0](https://github.com/vn-thanh/kapi/compare/v1.6.0...v1.7.0) (2026-12-22)


### Features

* **ui:** add a docked look, a host panel and texts and colours that follow the host ([5a6bc49](https://github.com/vn-thanh/kapi/commit/5a6bc49b6959fb83ba064f0b423425160e6facb5))
* **ui:** show call time and people, and support people and time limits ([b18c1b3](https://github.com/vn-thanh/kapi/commit/b18c1b3468bae51cf8be75375d8ee9019135fb3e))

## [1.6.0](https://github.com/vn-thanh/kapi/compare/v1.5.2...v1.6.0) (2026-12-22)


### Features

* **ui:** approve joins and announce new participants ([9686dca](https://github.com/vn-thanh/kapi/commit/9686dca00073b2bf690f078cf6d1d1bfd4992608))


### Bug Fixes

* **core:** hang up on pagehide only, not on beforeunload, so staying on the "Leave site?" prompt keeps the call ([9686dca](https://github.com/vn-thanh/kapi/commit/9686dca00073b2bf690f078cf6d1d1bfd4992608))
* **core:** turn the camera off when starting it fails halfway ([9686dca](https://github.com/vn-thanh/kapi/commit/9686dca00073b2bf690f078cf6d1d1bfd4992608))
* **effects:** keep the background effect alive in hidden windows and across quick switches ([2e5d1a7](https://github.com/vn-thanh/kapi/commit/2e5d1a78e47802fb4da2ddf2371947c5623298a4))

## [1.5.2](https://github.com/vn-thanh/kapi/compare/v1.5.1...v1.5.2) (2026-12-07)


### Bug Fixes

* **sfu:** announce tracks only once the SFU session is connected and retry pulls not found yet ([7d43320](https://github.com/vn-thanh/kapi/commit/7d433202ea49575da7899973d1328a0f5d79ed3f))

## [1.5.1](https://github.com/vn-thanh/kapi/compare/v1.5.0...v1.5.1) (2026-12-01)


### Bug Fixes

* **sfu:** keep P2P until the SFU link is up and report a dead SFU link ([f6cf287](https://github.com/vn-thanh/kapi/commit/f6cf28796ec70000bec6749a2d55a9fac6176935))

## [1.5.0](https://github.com/vn-thanh/kapi/compare/v1.4.0...v1.5.0) (2026-11-19)


### Features

* optional SFU transport with an automatic mesh to SFU switch ([2fcd6c8](https://github.com/vn-thanh/kapi/commit/2fcd6c856f2b7ed5210a670181b27f6488a04005))


### Bug Fixes

* keep mic and share audio on separate senders, drain glare ICE first ([7241036](https://github.com/vn-thanh/kapi/commit/72410362e8d9ac5c35a25b5cf48f95ebef3aec33))
* mute a switched mic before sending and harden room signaling ([537d4e4](https://github.com/vn-thanh/kapi/commit/537d4e44d4d3770b78010000845db85d53432847))
* **ui:** keep screen shares uncropped and skip onHangup when join fails ([86de1fd](https://github.com/vn-thanh/kapi/commit/86de1fd5097e0b5b6dedd0363ae97f7fa2af1155))

## [1.4.0](https://github.com/vn-thanh/kapi/compare/v1.3.0...v1.4.0) (2026-09-06)


### Features

* device adaptation and meeting UI polish ([619b86d](https://github.com/vn-thanh/kapi/commit/619b86daaad888f73c7dd88e768e57bb9f90d379))
* **ui:** add mirror and mic processing preferences ([da9ff52](https://github.com/vn-thanh/kapi/commit/da9ff5233f03bb7f701493fa3c346fb4633f5a17))


### Bug Fixes

* re-acquire mic/cam after hot-plug mid-meeting ([d2cff81](https://github.com/vn-thanh/kapi/commit/d2cff81c3565369b3bba2444ed492db390aee890))
* **ui:** harden mobile layout and viewport handling ([5e12a09](https://github.com/vn-thanh/kapi/commit/5e12a09e99839edeab3986a48dbeef05a1a0df35))

## [1.3.0](https://github.com/vn-thanh/kapi/compare/v1.2.0...v1.3.0) (2026-09-06)

### Added

- **Screen-share audio** — `getDisplayMedia` requests tab/system audio and sends it on a dedicated outbound track so mic mute never silences the shared tab. `media-state.shareAudio` is broadcast to peers; the UI shows a ♪ chip and toolbar tip when share audio is active. Falls back to video-only capture when the browser rejects audio in the display-media constraint.
- **`setIdentity({ displayName?, avatarUrl? })`** — mid-call name/avatar updates via `peer-meta` signaling; the built-in UI refreshes tile and roster labels live. Send `avatarUrl: ''` to clear a stored avatar.
- **Background image picker** — the background toolbar control opens a picker (None / Blur / Remove / Image…) instead of only cycling blur/remove; Image… applies a local file as a virtual background via `setBackground`.
- **Persisted preferences panel** — devices, layout, background effects, and keyboard shortcuts are remembered across sessions; settings move into a Zoom-style tabbed dialog, the default toolbar is decluttered, pinned grid tiles are larger, and empty filmstrips hide when you are alone.

### Changed

- **True camera-off** — `setCam(false)` uses `replaceTrack(null)` and stops the capture track (camera LED off / no black frames). Re-acquires the camera on `setCam(true)`.
- **Smoother reaction floats** — per-keyframe timing keeps the pop on the first segments and eases the flight as one segment; the float layer is promoted with `will-change`.

### Fixed

- **Cam-off during screen share** — `setCam(false)` no longer stops the display track that the local preview shares with outbound video.
- **Partial `peer-meta` merge** — name-only updates no longer clear a stored avatar; avatar-only updates keep the existing tile label instead of falling back to the raw peer id.
- **Background leak on hangup** — raced `BackgroundProcessor` starts are aborted after leave so effects cannot keep running after hangup.
- **Stale preferred devices** — when a remembered `deviceId` is gone, mic/cam fall back instead of sticking “on” without tracks; device picks persist only after `switchDevice` succeeds.
- **Background Worker stall** — the Worker acks dropped frames so the segmentation pipeline cannot wedge.

### Performance Improvements

- **MediaPipe in a Worker** — selfie segmentation prefers a module Worker off the main thread, with an automatic main-thread fallback if the Worker fails to load.

## [1.2.0](https://github.com/vn-thanh/kapi/compare/v1.1.0...v1.2.0) (2026-09-05)

### Features

* custom reaction emoji set via the reactions option ([5d785b8](https://github.com/vn-thanh/kapi/commit/5d785b8e55f46f988d1122ae605d082e0aed35d6))
* in-call keyboard shortcuts (M mute, V camera) with opt-out ([706943e](https://github.com/vn-thanh/kapi/commit/706943e117619ac2b56bb000be3d61b8ded3656a))
* join muted by default and show connection quality bars ([719c45c](https://github.com/vn-thanh/kapi/commit/719c45cdfd05744a3c118738880b907b94593a1c))
* overridable device/muted labels and a layout tooltip that tracks the view ([61db628](https://github.com/vn-thanh/kapi/commit/61db628920359196abab4eeb37fa19c12ab8e874))
* support custom peer avatars and clearer hang-up icon ([dd63314](https://github.com/vn-thanh/kapi/commit/dd6331498f9eadcfcbcfbde7dee62ba2205e224a))

### Bug Fixes

* a throwing signal adapter can no longer wedge negotiation or hangup ([82560ce](https://github.com/vn-thanh/kapi/commit/82560ce629467ce140a847da4a9e8a75858c1a1c))

### Performance Improvements

* reuse the segmentation mask raster instead of allocating one per frame ([f0653c2](https://github.com/vn-thanh/kapi/commit/f0653c20df412590174335ae903eb37772becb40))

## [1.1.0](https://github.com/vn-thanh/kapi/releases/tag/v1.1.0) (2026-09-05)

### Added

- **Adaptive video quality** (`adaptive`, default on) — Zoom/Jitsi-style per-connection engine: resolution/bitrate/framerate step down while the link reports sustained bandwidth/CPU limitation (`outbound-rtp` stats with hysteresis) and back up when it recovers; each receiver's rendered tile size caps what it is sent (`video-hint` receiver-constraint messages), so filmstrip thumbnails stop receiving full resolution. Screen shares keep full resolution at low fps. Camera capture defaults to a 720p-ideal ceiling. Set `adaptive: false` for static behavior.
- **Toolbar overflow** — when the meeting chrome is too narrow for every control, extras collapse into a ⋯ More menu (mic, camera and leave stay on the bar).
- **`npm run release`** — build + headless checks + `npm publish` from the local machine, as a fallback when the CI release path is unavailable.

### Fixed

- **Filmstrip & grid geometry** — spotlight/sidebar filmstrip thumbs keep a 16:9 aspect (Zoom/Meet-style) instead of stretching to fill the strip; the grid picks the column count whose 16:9 cells cover the most area for the container aspect and re-fits on window resize.
- **Remote mute indicator** — `setMic` / `setCam` now broadcast `media-state` (`mic`, `cam`, `sharing`) so other peers see a mute chip immediately. Inferring mute from the remote audio track's `muted` flag is unreliable (Chrome never fires it for audio). Late joiners get the current snapshot the same way they already learned about an in-progress screen share.

### Changed

- `maxBitrate` is now a hard cap over the adaptive rung bitrate (previously applied once after negotiation only).

## [1.0.0](https://github.com/vn-thanh/kapi/releases/tag/v1.0.0) (2026-09-04)

First public release. 🎉

### Added

- **P2P mesh rooms** (`KapiRoom`) — browser-to-browser WebRTC with perfect negotiation, late-joiner support, and instant leave on page unload
- **Pluggable signaling** — one `SignalAdapter` interface; helpers for `BroadcastChannel` (`createBroadcastSignalAdapter`) and in-page testing (`createLocalSignalBus`)
- **Drop-in meeting UI** (`mount` from `@vn-thanh/kapi/ui`) — toolbar, participant panel, settings, emoji reactions, sound gate, theming via CSS variables, overridable labels
- **Three tile layouts** — `grid`, `spotlight`, `sidebar`; click-to-pin, active-speaker ring, screen-share stage with uncropped `contain` video; runtime switching via toolbar or `handle.setLayout()`
- **Background effects** — blur, removal, and image swap via MediaPipe selfie segmentation, processed client-side with live `setBackground()` switching
- **Screen sharing** with `media-state` broadcast so late joiners see the current sharer
- **Device management** — `switchDevice()` for mic/camera, unavailable-device detection, true-aspect-ratio video (`contain`) with optional `cover` fit
- **Demo app** — HTTP long-poll signaling relay, ngrok-friendly, deep-linkable via query params
- **Headless self-checks** — negotiation, media, and UI-layout checks runnable without a browser
