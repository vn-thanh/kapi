const STYLE_ID = 'kapi-ui-styles';

export function injectStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.kapi-root {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 240px;
  /* Size queries against the mount box (embed-safe), not the viewport. */
  container-type: inline-size;
  container-name: kapi;
  background: var(--kapi-bg, #0d1117);
  color: var(--kapi-fg, #f5f5f5);
  font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
  overflow: hidden;
}

/* ---------- grid & tiles ---------- */
.kapi-grid {
  flex: 1;
  display: grid;
  gap: 10px;
  padding: 12px;
  grid-template-columns: 1fr;
  min-height: 0;
  align-content: center;
}
.kapi-tile {
  position: relative;
  background: var(--kapi-tile, #1c2128);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 14px;
  overflow: hidden;
  min-height: 0;
  min-width: 0;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.28);
  /* Tiles are click-to-pin — make that discoverable and keyboard-visible. */
  cursor: pointer;
}
.kapi-tile video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  /* Fit the whole frame at its true aspect ratio — "cover" used to crop
     whatever overflowed the tile (screen share edges, faces near the frame
     border). Letterbox bars fall back to the tile background. */
  object-fit: contain;
  background: transparent;
  opacity: 1;
  transition: opacity 0.2s ease;
}
/* Opt back into edge-to-edge cropping (camera tiles only). Screen shares keep
   the .kapi-tile.screenshare rule below — that selector is less specific, so
   this one must exclude them explicitly or shared text gets cropped. */
.kapi-root.kapi-fit-cover .kapi-tile:not(.screenshare) video {
  object-fit: cover;
}
.kapi-tile:focus-visible {
  outline: 2px solid var(--kapi-accent, #3b82f6);
  outline-offset: 2px;
}
/* Active-speaker ring (WebAudio dominant speaker) and click-pinned state. */
.kapi-tile.speaking {
  border-color: var(--kapi-accent, #3b82f6);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--kapi-accent, #3b82f6) 45%, transparent);
}
.kapi-tile.pinned {
  border-color: color-mix(in srgb, var(--kapi-accent, #3b82f6) 55%, transparent);
}
.kapi-tile.pinned::after {
  content: '📌';
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  font-size: 14px;
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.6));
}
/* ---------- screen-share stage ----------
   The sharer's tile (local preview and remote alike) is promoted to a stage:
   it is placed first, spans the full grid width, and takes the lion's share
   of the grid height via the row template mount() writes. */
.kapi-tile.screenshare {
  order: -1;
  grid-column: 1 / -1;
  border-color: color-mix(in srgb, var(--kapi-accent, #3b82f6) 38%, transparent);
}
.kapi-tile.screenshare video {
  /* Screen content must never be cropped — even under videoFit: 'cover'. */
  object-fit: contain;
}

/* ---------- layout modes ----------
   grid (default): every tile lives in .kapi-grid (equal cells). Pinning a
   tile (or a screen share) flips on .layout-focus — same stage + bottom
   filmstrip chrome as spotlight, without leaving grid mode.
   spotlight: featured tile fills .kapi-stage, everyone else in a bottom
   filmstrip. sidebar: same stage, filmstrip as a right-hand column.
   .layout-solo: no filmstrip peers — hide the empty strip so the stage
   (or lone tile) uses the full area. */
.kapi-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.kapi-stage,
.kapi-strip {
  display: none;
  min-height: 0;
  min-width: 0;
}
.kapi-root.layout-spotlight .kapi-grid,
.kapi-root.layout-sidebar .kapi-grid,
.kapi-root.layout-focus .kapi-grid {
  display: none;
}
.kapi-root.layout-spotlight .kapi-stage,
.kapi-root.layout-sidebar .kapi-stage,
.kapi-root.layout-focus .kapi-stage {
  display: grid;
  flex: 1;
  padding: 12px;
}
.kapi-stage > .kapi-tile {
  grid-area: 1 / 1;
}
.kapi-root.layout-spotlight .kapi-strip,
.kapi-root.layout-focus .kapi-strip {
  display: flex;
  flex-direction: row;
  gap: 10px;
  padding: 0 12px 12px;
  height: clamp(96px, 18vh, 160px);
  overflow-x: auto;
}
.kapi-root.layout-spotlight .kapi-strip .kapi-tile,
.kapi-root.layout-focus .kapi-strip .kapi-tile {
  /* Fixed-ratio thumbs (Zoom/Meet filmstrip) — stretching to fill the strip
     used to produce huge letterboxed tiles when few peers were present. */
  flex: none;
  height: 100%;
  aspect-ratio: 16 / 9;
}
.kapi-root.layout-sidebar .kapi-main {
  flex-direction: row;
}
.kapi-root.layout-sidebar .kapi-strip {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  width: clamp(170px, 22vw, 280px);
  overflow-y: auto;
}
.kapi-root.layout-sidebar .kapi-strip .kapi-tile {
  flex: none;
  width: 100%;
  aspect-ratio: 16 / 9;
}
/* Narrow mount: sidebar column steals too much stage — use a bottom
   filmstrip like spotlight instead (same tiles, different chrome).
   Selectors target descendants of the container (.kapi-root); the root
   itself cannot appear in the selector path. */
@container kapi (max-width: 720px) {
  .kapi-main.is-sidebar {
    flex-direction: column;
  }
  .kapi-main.is-sidebar > .kapi-strip {
    flex-direction: row;
    width: auto;
    height: clamp(96px, 18vh, 160px);
    padding: 0 12px 12px;
    overflow-x: auto;
    overflow-y: hidden;
  }
  .kapi-main.is-sidebar > .kapi-strip > .kapi-tile {
    width: auto;
    height: 100%;
    aspect-ratio: 16 / 9;
  }
}
/* Alone (or focus with nobody left in the strip): don't reserve filmstrip. */
.kapi-root.layout-solo .kapi-strip {
  display: none !important;
  height: 0 !important;
  width: 0 !important;
  padding: 0 !important;
  overflow: hidden;
  border: none;
}
.kapi-root.layout-solo.layout-sidebar .kapi-main {
  flex-direction: column;
}
.kapi-tile.video-off video {
  opacity: 0;
}
.kapi-tile.mirror video {
  transform: scaleX(-1);
}
.kapi-avatar {
  position: absolute;
  inset: 0;
  display: none;
  align-items: center;
  justify-content: center;
  border-radius: inherit;
  background:
    radial-gradient(600px 300px at 50% 120%, rgba(59, 130, 246, 0.16), transparent 60%),
    var(--kapi-tile, #1c2128);
}
.kapi-tile.video-off .kapi-avatar {
  display: flex;
}
.kapi-avatar-initials {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: clamp(56px, 8vw, 88px);
  height: clamp(56px, 8vw, 88px);
  border-radius: 999px;
  background: linear-gradient(135deg, var(--kapi-accent, #3b82f6), #7c3aed);
  font-size: clamp(20px, 3vw, 32px);
  font-weight: 650;
  letter-spacing: 0.04em;
  color: #fff;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  user-select: none;
}
.kapi-avatar-initials[hidden] {
  display: none;
}
.kapi-avatar-img {
  width: clamp(56px, 8vw, 88px);
  height: clamp(56px, 8vw, 88px);
  border-radius: 999px;
  object-fit: cover;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  background: var(--kapi-tile, #1c2128);
}
.kapi-tile-meta {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 20px 12px 10px;
  background: linear-gradient(transparent, rgba(0, 0, 0, 0.55));
  font-size: 12px;
  pointer-events: none;
}
.kapi-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 550;
  text-shadow: 0 1px 2px rgba(0,0,0,0.6);
}
.kapi-conn {
  flex: none;
  display: inline-flex;
  align-items: flex-end;
  gap: 2px;
  height: 12px;
  padding: 0 1px;
  box-sizing: border-box;
}
.kapi-conn[data-ui='dot'],
.kapi-conn:not([data-ui]) {
  width: 8px;
  height: 8px;
  padding: 0;
  gap: 0;
  border-radius: 999px;
  background: #eab308;
  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.35);
}
.kapi-conn[data-ui='dot'] .kapi-conn-bar,
.kapi-conn:not([data-ui]) .kapi-conn-bar {
  display: none;
}
.kapi-conn[data-ui='bars'] {
  background: transparent;
  box-shadow: none;
  width: auto;
  height: 12px;
  border-radius: 0;
}
.kapi-conn[data-ui='bars'] .kapi-conn-bar,
.kapi-roster-quality .kapi-conn-bar {
  display: block;
  width: 3px;
  border-radius: 1px;
  background: rgba(255, 255, 255, 0.28);
  transition: background 0.2s ease;
}
.kapi-conn[data-ui='bars'] .kapi-conn-bar:nth-child(1),
.kapi-roster-quality .kapi-conn-bar:nth-child(1) { height: 4px; }
.kapi-conn[data-ui='bars'] .kapi-conn-bar:nth-child(2),
.kapi-roster-quality .kapi-conn-bar:nth-child(2) { height: 7px; }
.kapi-conn[data-ui='bars'] .kapi-conn-bar:nth-child(3),
.kapi-roster-quality .kapi-conn-bar:nth-child(3) { height: 10px; }
.kapi-conn[data-ui='bars'] .kapi-conn-bar:nth-child(4),
.kapi-roster-quality .kapi-conn-bar:nth-child(4) { height: 12px; }
.kapi-conn[data-ui='bars'][data-quality='excellent'] .kapi-conn-bar,
.kapi-roster-quality[data-quality='excellent'] .kapi-conn-bar {
  background: #22c55e;
}
.kapi-conn[data-ui='bars'][data-quality='good'] .kapi-conn-bar:nth-child(-n+3),
.kapi-roster-quality[data-quality='good'] .kapi-conn-bar:nth-child(-n+3) {
  background: #84cc16;
}
.kapi-conn[data-ui='bars'][data-quality='poor'] .kapi-conn-bar:nth-child(-n+2),
.kapi-roster-quality[data-quality='poor'] .kapi-conn-bar:nth-child(-n+2) {
  background: #eab308;
}
.kapi-conn[data-ui='bars'][data-quality='lost'] .kapi-conn-bar:nth-child(1),
.kapi-roster-quality[data-quality='lost'] .kapi-conn-bar:nth-child(1) {
  background: var(--kapi-danger, #ef4444);
}
.kapi-conn[data-ui='bars'][data-quality='unknown'] .kapi-conn-bar:nth-child(-n+2),
.kapi-roster-quality[data-quality='unknown'] .kapi-conn-bar:nth-child(-n+2) {
  background: #eab308;
  animation: kapi-pulse 1.2s ease-in-out infinite;
}
.kapi-conn[data-ui='dot'][data-state='connected'],
.kapi-conn:not([data-ui])[data-state='connected'] {
  background: #22c55e;
}
.kapi-conn[data-ui='dot'][data-state='disconnected'],
.kapi-conn:not([data-ui])[data-state='disconnected'] {
  background: #eab308;
  animation: kapi-pulse 1.2s ease-in-out infinite;
}
.kapi-conn[data-ui='dot'][data-state='failed'],
.kapi-conn:not([data-ui])[data-state='failed'] {
  background: var(--kapi-danger, #ef4444);
}
.kapi-conn[data-ui='off'] {
  display: none;
}
.kapi-tile.kapi-local .kapi-conn {
  display: none;
}
.kapi-roster-quality {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  align-items: flex-end;
  gap: 2px;
  height: 12px;
}
@keyframes kapi-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.kapi-mic-state,
.kapi-share-audio {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  color: #fff;
  line-height: 0;
}
.kapi-mic-state {
  background: rgba(239, 68, 68, 0.9);
}
.kapi-mic-state.hidden,
.kapi-share-audio.hidden {
  display: none;
}
.kapi-share-audio {
  background: color-mix(in srgb, var(--kapi-accent, #3b82f6) 85%, #000);
  font-size: 12px;
  line-height: 1;
}

/* ---------- toolbar ----------
   Single row. Controls that don't fit move into .kapi-overflow (the ⋯
   menu) — wrapping used to steal vertical space from the tiles. */
.kapi-toolbar {
  align-self: center;
  display: flex;
  flex-wrap: nowrap;
  gap: 8px;
  justify-content: center;
  max-width: calc(100% - 24px);
  margin: 4px max(12px, env(safe-area-inset-right, 0px))
    max(14px, env(safe-area-inset-bottom, 0px))
    max(12px, env(safe-area-inset-left, 0px));
  padding: 8px 12px;
  border-radius: 999px;
  background: var(--kapi-toolbar, rgba(13, 17, 23, 0.78));
  border: 1px solid rgba(255, 255, 255, 0.07);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35);
}
.kapi-toolbar button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 44px;
  height: 44px;
  border: 0;
  border-radius: 999px;
  padding: 0;
  cursor: pointer;
  background: rgba(255, 255, 255, 0.08);
  color: inherit;
  line-height: 0;
  transition: background 0.15s ease, transform 0.1s ease, box-shadow 0.15s ease;
}
.kapi-toolbar button svg {
  display: block;
  flex-shrink: 0;
}
.kapi-toolbar button:hover {
  background: rgba(255, 255, 255, 0.16);
}
@media (hover: none) {
  .kapi-toolbar button:hover {
    background: rgba(255, 255, 255, 0.08);
  }
  .kapi-toolbar button.is-off:hover {
    background: rgba(239, 68, 68, 0.92);
  }
  .kapi-toolbar button.is-active:hover {
    background: var(--kapi-accent, #3b82f6);
  }
  .kapi-toolbar button[data-id='hangup']:hover {
    filter: none;
  }
}
.kapi-toolbar button:active {
  transform: scale(0.94);
}
.kapi-toolbar button:focus-visible {
  outline: 2px solid var(--kapi-accent, #3b82f6);
  outline-offset: 2px;
}
.kapi-toolbar button.is-off,
.kapi-overflow button.is-off {
  background: rgba(239, 68, 68, 0.92);
  color: #fff;
}
.kapi-toolbar button.is-off:hover,
.kapi-overflow button.is-off:hover {
  background: rgba(239, 68, 68, 1);
}
.kapi-toolbar button.is-active {
  background: var(--kapi-accent, #3b82f6);
  color: #fff;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--kapi-accent, #3b82f6) 30%, transparent);
}
.kapi-overflow button.is-active {
  background: var(--kapi-accent, #3b82f6);
  color: #fff;
}
/* No such device on this machine — visibly dead, not another toggle state. */
.kapi-toolbar button.is-unavailable,
.kapi-overflow button.is-unavailable {
  opacity: 0.38;
  cursor: not-allowed;
  filter: grayscale(1);
}
.kapi-toolbar button.is-unavailable {
  box-shadow: none;
}
.kapi-toolbar button.is-unavailable:hover {
  background: rgba(255, 255, 255, 0.08);
}
.kapi-toolbar button.is-unavailable:active {
  transform: none;
}
.kapi-overflow button.is-unavailable:hover {
  background: transparent;
}
.kapi-toolbar button[data-id='hangup'] {
  background: var(--kapi-danger, #ef4444);
}
.kapi-toolbar button[data-id='hangup']:hover {
  filter: brightness(1.12);
}
.kapi-toolbar button[data-id='more'][aria-expanded='true'] {
  background: rgba(255, 255, 255, 0.16);
}

/* Overflow ("⋯") menu — labeled rows for controls that left the bar. */
.kapi-overflow {
  position: absolute;
  z-index: 7;
  min-width: 220px;
  max-width: min(280px, calc(100% - 16px));
  padding: 6px;
  border-radius: 14px;
  background: var(--kapi-toolbar, rgba(13, 17, 23, 0.92));
  border: 1px solid rgba(255, 255, 255, 0.09);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.kapi-overflow.hidden {
  display: none;
}
.kapi-overflow button {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  width: 100%;
  height: 40px;
  border: 0;
  border-radius: 10px;
  padding: 0 10px;
  cursor: pointer;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  font-weight: 550;
  line-height: 1;
  text-align: left;
  transition: background 0.15s ease;
}
.kapi-overflow button svg {
  display: block;
  flex-shrink: 0;
}
.kapi-overflow-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kapi-overflow button:hover {
  background: rgba(255, 255, 255, 0.1);
}
.kapi-overflow button:focus-visible {
  outline: 2px solid var(--kapi-accent, #3b82f6);
  outline-offset: -2px;
}

/* ---------- side panels ---------- */
.kapi-panel {
  position: absolute;
  top: 12px;
  right: 12px;
  width: min(280px, 86%);
  max-height: calc(100% - 120px);
  overflow: auto;
  background: rgba(17, 22, 28, 0.92);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 14px;
  padding: 14px;
  z-index: 4;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.4);
}
.kapi-panel.kapi-settings {
  width: min(360px, 92%);
  padding: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.kapi-panel.kapi-settings.hidden {
  display: none;
}
.kapi-settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 14px 14px 0;
}
.kapi-settings-header h3 {
  margin: 0;
}
.kapi-settings-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: rgba(255, 255, 255, 0.72);
  cursor: pointer;
}
.kapi-settings-close:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}
.kapi-settings-tabs {
  display: flex;
  gap: 2px;
  padding: 10px 10px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  overflow-x: auto;
}
.kapi-settings-tab {
  flex: 1 1 auto;
  min-width: 0;
  padding: 8px 6px;
  border: none;
  border-bottom: 2px solid transparent;
  border-radius: 8px 8px 0 0;
  background: transparent;
  color: rgba(255, 255, 255, 0.55);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.01em;
  cursor: pointer;
  white-space: nowrap;
}
.kapi-settings-tab:hover {
  color: rgba(255, 255, 255, 0.85);
  background: rgba(255, 255, 255, 0.04);
}
.kapi-settings-tab[aria-selected='true'] {
  color: #fff;
  border-bottom-color: var(--kapi-accent, #3b82f6);
}
.kapi-settings-body {
  padding: 12px 14px 14px;
  overflow: auto;
  flex: 1 1 auto;
  min-height: 0;
}
.kapi-settings-pane[hidden] {
  display: none;
}
/* Author display:block beats the UA [hidden] rule — the same reset the pane
   above needs, for fields toggled with hidden = true (blur strength). */
.kapi-settings-field[hidden],
.kapi-device[hidden] {
  display: none;
}
.kapi-settings-field {
  display: block;
  margin-bottom: 12px;
}
.kapi-settings-hint {
  margin: 6px 0 0;
  font-size: 11px;
  line-height: 1.4;
  color: rgba(255, 255, 255, 0.45);
}
.kapi-settings-value {
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.9);
}
.kapi-settings-segment {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.kapi-settings-chip {
  flex: 1 1 auto;
  min-width: 0;
  padding: 7px 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.28);
  color: inherit;
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
}
.kapi-settings-chip:hover {
  background: rgba(255, 255, 255, 0.08);
}
.kapi-settings-chip:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.kapi-settings-chip:disabled:hover {
  background: rgba(0, 0, 0, 0.28);
}
.kapi-settings-chip.is-active {
  border-color: color-mix(in srgb, var(--kapi-accent, #3b82f6) 65%, transparent);
  background: color-mix(in srgb, var(--kapi-accent, #3b82f6) 22%, transparent);
  color: #fff;
}
.kapi-settings-toggle {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 4px 0 8px;
  font-size: 13px;
  cursor: pointer;
  user-select: none;
}
.kapi-settings-toggle input {
  width: 16px;
  height: 16px;
  accent-color: var(--kapi-accent, #3b82f6);
}
.kapi-device-label {
  display: block;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.72);
}
.kapi-device input[type='range'] {
  width: 100%;
  margin-top: 8px;
  accent-color: var(--kapi-accent, #3b82f6);
}
.kapi-panel.hidden {
  display: none;
}
.kapi-panel h3 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 10px;
  font-size: 13px;
  font-weight: 650;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: rgba(255, 255, 255, 0.72);
}
.kapi-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.1);
  font-size: 11px;
}
.kapi-participants ul {
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: 13px;
}
.kapi-participants li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 4px;
  border-radius: 8px;
}
.kapi-participants li:hover {
  background: rgba(255, 255, 255, 0.05);
}
.kapi-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: #22c55e;
}
.kapi-roster-avatar,
.kapi-roster-initials {
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: 999px;
}
.kapi-roster-avatar {
  object-fit: cover;
  background: var(--kapi-tile, #1c2128);
}
.kapi-roster-initials {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, var(--kapi-accent, #3b82f6), #7c3aed);
  color: #fff;
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.02em;
  user-select: none;
}
.kapi-roster-mute {
  margin-left: auto;
  display: inline-flex;
  color: var(--kapi-danger, #ef4444);
  line-height: 0;
}
.kapi-device {
  display: block;
  margin-bottom: 10px;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.72);
}
.kapi-device select {
  width: 100%;
  margin-top: 5px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(0, 0, 0, 0.4);
  color: inherit;
  font-size: 13px;
}
.kapi-device select:focus-visible {
  outline: 2px solid var(--kapi-accent, #3b82f6);
}
.kapi-device select:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* ---------- reactions (Jitsi-style) ---------- */
.kapi-reaction-picker {
  position: absolute;
  bottom: 74px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 6;
  display: flex;
  gap: 2px;
  padding: 6px 8px;
  border-radius: 999px;
  background: var(--kapi-toolbar, rgba(13, 17, 23, 0.78));
  border: 1px solid rgba(255, 255, 255, 0.07);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35);
}
.kapi-reaction-picker.hidden {
  display: none;
}
.kapi-reaction-picker button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border: 0;
  border-radius: 999px;
  padding: 0;
  cursor: pointer;
  background: transparent;
  font-size: 22px;
  line-height: 1;
  transition: transform 0.12s ease, background 0.12s ease;
}
.kapi-reaction-picker button:hover {
  background: rgba(255, 255, 255, 0.12);
  transform: scale(1.18);
}
.kapi-reaction-picker button:active {
  transform: scale(0.9);
}
.kapi-reaction-picker button:focus-visible {
  outline: 2px solid var(--kapi-accent, #3b82f6);
  outline-offset: 2px;
}
/* Background picker reuses the reaction pill chrome; text buttons instead of
   emoji circles, active mode tinted. */
.kapi-bg-picker button {
  width: auto;
  padding: 0 14px;
  border-radius: 18px;
  font-size: 13px;
  font-weight: 500;
}
.kapi-bg-picker button:hover {
  transform: none;
}
.kapi-bg-picker button.is-active {
  background: var(--kapi-accent, #3b82f6);
  color: #fff;
}
.kapi-reaction-float {
  position: absolute;
  bottom: 64px;
  z-index: 5;
  font-size: 30px;
  line-height: 1;
  pointer-events: none;
  user-select: none;
  filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.45));
  will-change: transform, opacity;
  animation-name: kapi-reaction-rise;
  /* Per-keyframe curves below; linear covers any segment a keyframe leaves
     unstated (e.g. opacity between 22% and 70%). */
  animation-timing-function: linear;
  animation-fill-mode: forwards;
}
@keyframes kapi-reaction-rise {
  0% {
    transform: translate(0, 0) scale(0.5) rotate(0deg);
    opacity: 0;
    animation-timing-function: cubic-bezier(0.22, 0.75, 0.4, 1);
  }
  10% {
    transform: translate(calc(var(--kapi-drift, 0px) * 0.15), -14px)
      scale(1.25) rotate(calc(var(--kapi-spin, 0deg) * 0.2));
    opacity: 1;
    animation-timing-function: cubic-bezier(0.22, 0.75, 0.4, 1);
  }
  22% {
    transform: translate(calc(var(--kapi-drift, 0px) * 0.2), -40px)
      scale(1) rotate(0deg);
    /* Flight: a SINGLE segment from here to 100% — the 70% keyframe restates
       only opacity, so the curve is eased once instead of restarting at every
       keyframe (that per-segment restart is what made the float pulse). */
    animation-timing-function: cubic-bezier(0.25, 0.46, 0.45, 0.94);
  }
  70% {
    opacity: 1;
  }
  100% {
    transform: translate(var(--kapi-drift, 0px), var(--kapi-rise, -320px))
      scale(1) rotate(var(--kapi-spin, 0deg));
    opacity: 0;
  }
}

/* ---------- toast ---------- */
.kapi-toast {
  position: absolute;
  left: 50%;
  bottom: calc(86px + env(safe-area-inset-bottom, 0px));
  transform: translateX(-50%);
  z-index: 6;
  max-width: min(520px, 92%);
  padding: 10px 16px;
  border-radius: 999px;
  background: rgba(20, 26, 33, 0.95);
  border: 1px solid rgba(234, 179, 8, 0.45);
  color: #fde68a;
  font-size: 13px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  animation: kapi-toast-in 0.18s ease;
}
.kapi-toast.is-error {
  border-color: rgba(239, 68, 68, 0.5);
  color: #fecaca;
}
.kapi-toast.hidden {
  display: none;
}
@keyframes kapi-toast-in {
  from { opacity: 0; transform: translate(-50%, 6px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}

/* ---------- join requests ---------- */
.kapi-knocks {
  position: absolute;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 6;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(420px, calc(100% - 24px));
  max-height: 50%;
  overflow-y: auto;
}
.kapi-knocks:empty {
  display: none;
}
.kapi-knock {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 8px 8px 16px;
  border-radius: 14px;
  background: rgba(20, 26, 33, 0.95);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  font-size: 13px;
}
.kapi-knock span {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.kapi-knock button {
  flex: none;
  min-height: 36px;
  padding: 0 14px;
  border: 0;
  border-radius: 999px;
  cursor: pointer;
  font: inherit;
  background: rgba(255, 255, 255, 0.12);
  color: inherit;
}
.kapi-knock button[data-knock='accept'] {
  background: var(--kapi-accent, #3b82f6);
  color: #fff;
}
.kapi-knock button:focus-visible {
  outline: 2px solid var(--kapi-fg, #f5f5f5);
  outline-offset: 2px;
}
.kapi-waiting {
  position: absolute;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 4;
  max-width: calc(100% - 24px);
  padding: 10px 18px;
  border-radius: 999px;
  background: rgba(20, 26, 33, 0.95);
  border: 1px solid rgba(255, 255, 255, 0.12);
  font-size: 14px;
  text-align: center;
  pointer-events: none;
}
.kapi-waiting.hidden {
  display: none;
}

/* ---------- call time and people ---------- */
.kapi-info {
  position: absolute;
  top: 20px;
  left: 20px;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 28px;
  padding: 0 12px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.6);
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
}
.kapi-info.hidden {
  display: none;
}
.kapi-info-people {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.kapi-info-people svg {
  width: 14px;
  height: 14px;
}
.kapi-info[data-ending='soon'] .kapi-info-time {
  color: #fde68a;
}
.kapi-info[data-ending='now'] .kapi-info-time {
  color: #fca5a5;
}
.kapi-ended {
  position: absolute;
  inset: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.85);
  font-size: 16px;
  text-align: center;
}
.kapi-ended.hidden {
  display: none;
}

/* ---------- sound gate ---------- */
.kapi-sound-gate {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  margin: 0;
  padding: 16px 20px;
  cursor: pointer;
  background: rgba(0, 0, 0, 0.55);
  color: var(--kapi-fg, #f5f5f5);
  font: inherit;
  font-size: 1rem;
  font-weight: 600;
  backdrop-filter: blur(2px);
}
.kapi-sound-gate.hidden {
  display: none;
}
.kapi-sound-gate:hover {
  background: rgba(0, 0, 0, 0.65);
}
`;
  document.head.appendChild(style);
}
