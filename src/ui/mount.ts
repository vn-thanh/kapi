import { resolveDeviceAdaptation } from '../core/device';
import { KapiRoom } from '../core/room';
import { DEFAULT_LABELS, DEFAULT_THEME, DEFAULT_TOOLBAR, resolveConnectionQuality } from '../options';
import {
  DEFAULT_PREFERENCES_KEY,
  loadPreferences,
  patchPreferences,
  withAudioProcessing,
  withPreferredDevice,
} from '../preferences';
import type { KapiAudioProcessingPreferences, PersistedBackgroundMode } from '../preferences';
import type {
  BackgroundMode,
  ConnectionQuality,
  KapiConnectionQualityUi,
  KapiLayout,
  KapiMountHandle,
  KapiMountOptions,
  KapiUiLabels,
  ToolbarButton,
} from '../types';
import { toolbarIconHtml, statusIconHtml } from './icons';
import { createSettingsPanel } from './settings';
import { createSpeakerWatcher } from './speaker';
import { injectStyles } from './styles';

type Tile = {
  wrap: HTMLDivElement;
  video: HTMLVideoElement;
  label: HTMLSpanElement;
  avatar: HTMLDivElement;
  conn: HTMLSpanElement;
  micChip: HTMLSpanElement;
  /** Visible while this peer's screen share includes tab/system audio. */
  shareAudioChip: HTMLSpanElement;
  /** performance.now() when this video last presented a frame. */
  lastFrameAt: number;
  /** A frame was presented at least once on the current source. */
  presentedFrame: boolean;
  /** Pending requestVideoFrameCallback handle; null when none is armed. */
  frameHandle: number | null;
};

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const a = parts[0]![0] ?? '?';
  const b = parts.length > 1 ? parts[parts.length - 1]![0] : '';
  return (a + b).toUpperCase();
}

function fillConnBars(el: HTMLElement) {
  el.replaceChildren();
  for (let i = 0; i < 4; i++) {
    const bar = document.createElement('i');
    bar.className = 'kapi-conn-bar';
    el.appendChild(bar);
  }
}

function qualityLabel(quality: ConnectionQuality, labels: Required<KapiUiLabels>): string {
  switch (quality) {
    case 'excellent':
      return labels.connectionExcellent;
    case 'good':
      return labels.connectionGood;
    case 'poor':
      return labels.connectionPoor;
    case 'lost':
      return labels.connectionLost;
    default:
      return labels.connectionUnknown;
  }
}

/**
 * A tile whose video track still *looks* live (unmuted, enabled) but has
 * presented no frame for this long is treated as video-off. When a sender
 * stops a screen share (camera off or missing), frames stop flowing and the
 * receiver's <video> keeps displaying the LAST DECODED FRAME — the frozen
 * screen image — because remote `mute` events are unreliable and tardy across
 * browsers (Chrome mutes video late and audio never; Safari never fires
 * unmute; w3c/webrtc-pc#3077). Frame presence itself is the reliable signal.
 */
const FRAME_STALL_MS = 2000;

function supportsFrameCallback(): boolean {
  return (
    typeof HTMLVideoElement !== 'undefined' &&
    'requestVideoFrameCallback' in HTMLVideoElement.prototype
  );
}

export function mount(parent: HTMLElement, options: KapiMountOptions): KapiMountHandle {
  injectStyles();

  // ---------- preferences (localStorage) ----------
  const prefsOpts = options.preferences;
  const prefsEnabled = prefsOpts?.enabled !== false;
  const prefsKey = prefsOpts?.key ?? DEFAULT_PREFERENCES_KEY;
  const saved = prefsEnabled ? loadPreferences(prefsKey) : null;

  const persist = (patch: Parameters<typeof patchPreferences>[0]) => {
    if (!prefsEnabled) return;
    const next = patchPreferences(patch, prefsKey);
    prefsOpts?.onChange?.(next);
  };

  // Host options win when set; prefs fill the gaps (devices always merge
  // unless the host already pinned a deviceId in constraints).
  const resolvedLayout: KapiLayout =
    options.layout && ['grid', 'spotlight', 'sidebar'].includes(options.layout)
      ? options.layout
      : saved?.ui.layout && ['grid', 'spotlight', 'sidebar'].includes(saved.ui.layout)
        ? saved.ui.layout
        : 'grid';
  const resolvedFit: 'contain' | 'cover' =
    options.videoFit ?? saved?.ui.videoFit ?? 'contain';
  let mirrorOn = options.mirror ?? saved?.ui.mirror ?? true;
  let shortcutsOn = options.shortcuts ?? saved?.ui.shortcuts ?? true;
  const deviceAdapt = resolveDeviceAdaptation(options.deviceAdaptation);
  /** MediaPipe segmentation is too heavy on the lowest tier — keep effects off. */
  const effectsHeavyBlocked = deviceAdapt.enabled && deviceAdapt.tier === 'low';
  const rawBg: BackgroundMode =
    options.effects?.background ?? saved?.effects.background ?? 'none';
  const resolvedBg: BackgroundMode =
    effectsHeavyBlocked && rawBg !== 'none' ? 'none' : rawBg;
  const resolvedBlur = options.effects?.blurAmount ?? saved?.effects.blurAmount;

  // Host-pinned audio processing keys win; prefs fill the rest. Empty prefs
  // leave browser defaults alone until the user toggles Settings → Audio.
  const hostAudio =
    options.media?.audio && typeof options.media.audio === 'object'
      ? options.media.audio
      : null;
  const pickProcessing = (
    key: 'noiseSuppression' | 'echoCancellation' | 'autoGainControl',
  ): boolean | undefined => {
    const hostVal = hostAudio?.[key];
    if (typeof hostVal === 'boolean') return hostVal;
    return saved?.audio?.[key];
  };
  const audioProcessing: KapiAudioProcessingPreferences = {
    noiseSuppression: pickProcessing('noiseSuppression'),
    echoCancellation: pickProcessing('echoCancellation'),
    autoGainControl: pickProcessing('autoGainControl'),
  };

  const joinMedia = {
    ...options.media,
    audio: withAudioProcessing(
      withPreferredDevice(options.media?.audio ?? true, saved?.devices.audioInputId),
      audioProcessing,
    ),
    // Leave bare true/undefined so resolveRoomOptions can apply the
    // device-tier capture ceiling (deviceId-only prefs still merge there).
    video: withPreferredDevice(options.media?.video, saved?.devices.videoInputId),
  };
  const joinOptions: KapiMountOptions = {
    ...options,
    layout: resolvedLayout,
    videoFit: resolvedFit,
    mirror: mirrorOn,
    shortcuts: shortcutsOn,
    media: joinMedia,
    effects: {
      ...options.effects,
      background: resolvedBg,
      ...(resolvedBlur !== undefined ? { blurAmount: resolvedBlur } : {}),
    },
  };

  const theme = { ...DEFAULT_THEME, ...joinOptions.theme };
  const labels = { ...DEFAULT_LABELS, ...joinOptions.labels };
  const toolbarBtns = joinOptions.toolbar?.length ? joinOptions.toolbar : DEFAULT_TOOLBAR;
  const selfId = joinOptions.peerId;
  const selfName = joinOptions.displayName?.trim() || labels.you;
  const cqResolved = resolveConnectionQuality(joinOptions.connectionQuality);
  const connUi: KapiConnectionQualityUi =
    joinOptions.connectionQualityUi ?? (cqResolved.enabled ? 'bars' : 'dot');
  const startMic = joinOptions.media?.startMic ?? false;
  const startCam = joinOptions.media?.startCam ?? false;
  const peerQuality = new Map<string, ConnectionQuality>();

  const root = document.createElement('div');
  root.className = 'kapi-root';
  // 'contain' (default) keeps every frame fully visible at its true aspect
  // ratio; 'cover' restores edge-to-edge cropping for camera tiles.
  if (resolvedFit === 'cover') root.classList.add('kapi-fit-cover');
  const docked = options.variant === 'docked';
  if (docked) root.classList.add('kapi-docked');
  for (const [key, value] of Object.entries({
    bg: theme.bg,
    fg: theme.fg,
    accent: theme.accent,
    danger: theme.danger,
    tile: theme.tileBg,
    toolbar: theme.toolbarBg,
    panel: theme.panelBg,
  })) {
    root.style.setProperty(`--kapi-${key}`, value);
  }

  const grid = document.createElement('div');
  grid.className = 'kapi-grid';
  // spotlight/sidebar hosts: the featured tile goes to the stage, everyone
  // else to the strip (grid mode hides both and uses .kapi-grid alone).
  const main = document.createElement('div');
  main.className = 'kapi-main';
  const stage = document.createElement('div');
  stage.className = 'kapi-stage';
  const strip = document.createElement('div');
  strip.className = 'kapi-strip';
  main.append(grid, stage, strip);
  const body = document.createElement('div');
  body.className = 'kapi-body';
  body.append(main);
  if (options.aside) body.append(options.aside);
  const bar = document.createElement('div');
  bar.className = 'kapi-toolbar';
  const pane = document.createElement('div');
  pane.className = 'kapi-panel kapi-participants hidden';
  pane.setAttribute('role', 'region');
  let audioOutputId = saved?.devices.audioOutputId;
  let videoFit: 'contain' | 'cover' = resolvedFit;
  let blurAmount = resolvedBlur ?? 12;

  const settings = createSettingsPanel({
    labels,
    getRoom: () => room,
    getBackground: () => bgMode,
    getBlurAmount: () => blurAmount,
    getLayout: () => layoutMode,
    getVideoFit: () => videoFit,
    getMirror: () => mirrorOn,
    getShortcuts: () => shortcutsOn,
    getAudioOutputId: () => audioOutputId,
    getAudioProcessing: () => ({ ...audioProcessing }),
    getBackgroundEffectsAllowed: () => !effectsHeavyBlocked,
    onDevicePick: (kind, deviceId) => {
      void (async () => {
        try {
          await room?.switchDevice(kind, deviceId);
          if (kind === 'audioinput') {
            persist({ devices: { audioInputId: deviceId } });
            await applyAudioProcessing();
          } else persist({ devices: { videoInputId: deviceId } });
        } catch (err) {
          reportError(err);
        }
      })();
    },
    onAudioOutputPick: (deviceId) => {
      audioOutputId = deviceId;
      persist({ devices: { audioOutputId: deviceId } });
      void applyAudioOutput(deviceId);
    },
    onBackground: (mode) => applyBackground(mode),
    onBackgroundImage: (file) => pickBackgroundImage(file),
    onBlurAmount: (amount) => {
      blurAmount = amount;
      persist({ effects: { blurAmount: amount } });
      room?.setBlurAmount(amount);
    },
    onLayout: (layout) => setLayout(layout),
    onVideoFit: (fit) => setVideoFit(fit),
    onMirror: (on) => setMirror(on),
    onAudioProcessing: (key, on) => {
      audioProcessing[key] = on;
      persist({ audio: { [key]: on } });
      void applyAudioProcessing();
    },
    onShortcuts: (on) => {
      shortcutsOn = on;
      persist({ ui: { shortcuts: on } });
    },
    onError: (err) => reportError(err),
  });
  const settingsEl = settings.el;
  const reactPanel = document.createElement('div');
  reactPanel.className = 'kapi-reaction-picker hidden';
  reactPanel.setAttribute('role', 'group');
  const bgPanel = document.createElement('div');
  bgPanel.className = 'kapi-reaction-picker kapi-bg-picker hidden';
  bgPanel.setAttribute('role', 'group');
  const overflowMenu = document.createElement('div');
  overflowMenu.className = 'kapi-overflow hidden';
  overflowMenu.id = `kapi-overflow-${selfId.replace(/[^a-zA-Z0-9_-]/g, '') || 'menu'}`;
  overflowMenu.setAttribute('role', 'menu');
  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.dataset.id = 'more';
  moreBtn.hidden = true;
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.setAttribute('aria-controls', overflowMenu.id);
  const toast = document.createElement('div');
  toast.className = 'kapi-toast hidden';
  toast.setAttribute('role', 'alert');

  const soundGate = document.createElement('button');
  soundGate.type = 'button';
  soundGate.className = 'kapi-sound-gate hidden';

  // Join requests waiting for an answer, and our own wait to be let in.
  const knocks = document.createElement('div');
  knocks.className = 'kapi-knocks';
  knocks.setAttribute('role', 'alert');
  const waiting = document.createElement('div');
  waiting.className = 'kapi-waiting hidden';
  waiting.setAttribute('role', 'status');

  // Call time and people count (Google Meet-style readout).
  const infoOpt = options.callInfo;
  const showTime = infoOpt === true || (typeof infoOpt === 'object' && !!infoOpt.time);
  const showPeople = infoOpt === true || (typeof infoOpt === 'object' && !!infoOpt.people);
  const info = document.createElement('div');
  info.className = 'kapi-info hidden';
  const infoTime = document.createElement('span');
  infoTime.className = 'kapi-info-time';
  infoTime.setAttribute('role', 'timer');
  const infoPeople = document.createElement('span');
  infoPeople.className = 'kapi-info-people';
  infoPeople.innerHTML = toolbarIconHtml('participants');
  const infoCount = document.createElement('span');
  infoPeople.append(infoCount);
  if (showTime) info.append(infoTime);
  if (showPeople) info.append(infoPeople);
  // Covers the finished call so people learn why it ended.
  const ended = document.createElement('div');
  ended.className = 'kapi-ended hidden';
  ended.setAttribute('role', 'alert');

  // Over the tiles, never over the host's aside.
  main.append(pane, settingsEl);
  root.append(
    body, reactPanel, bgPanel, bar, overflowMenu, waiting, knocks, toast, soundGate, ended,
  );
  const infoTarget = typeof infoOpt === 'object' ? infoOpt.target : undefined;
  if (infoTarget) info.classList.add('is-inline');
  (infoTarget ?? root).append(info);
  parent.appendChild(root);

  const tiles = new Map<string, Tile>();
  const buttons = new Map<ToolbarButton, HTMLButtonElement>();
  /** Mic / share state that arrived before the peer's tile existed (broadcast
   *  raced ahead of presence) — applied in ensureTile. */
  const pendingMediaState = new Map<
    string,
    { sharing?: boolean; mic?: boolean; shareAudio?: boolean }
  >();
  /** Signaled mic-on per peer. Prefer this over remote `track.muted`, which
   *  Chrome never fires for audio (w3c/webrtc-pc#3077). */
  const peerMicOn = new Map<string, boolean>();
  /** Signaled "share includes audio" per peer. */
  const peerShareAudio = new Map<string, boolean>();
  /** One managed stream per remote peer — never trust `ontrack` stream
   *  identity: with replaceTrack/renegotiation browsers may report audio and
   *  video on *different* MediaStream objects (or none at all), which used to
   *  break remote audio. We merge tracks ourselves. */
  const remoteStreams = new Map<string, MediaStream>();
  /** Separate <audio> for remotes — muted <video> satisfies autoplay, audio needs a gesture. */
  const remoteAudio = new Map<string, HTMLAudioElement>();
  let soundUnlocked = false;
  let room: KapiRoom | null = null;
  let disposed = false;
  let timeUp = false;
  let bgMode: BackgroundMode = resolvedBg;
  /** Blob URL of the user-picked background image (revoked on re-pick). */
  let bgImageUrl: string | null = null;
  const unsubs: Array<() => void> = [];
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  // ---------- layout modes (grid / spotlight / sidebar) ----------

  const LAYOUTS: readonly KapiLayout[] = ['grid', 'spotlight', 'sidebar'];
  let layoutMode: KapiLayout = resolvedLayout;
  /** Click-pinned peer — wins the spotlight/sidebar stage (after screen shares). */
  let pinnedPeer: string | null = null;
  /** Last audible peer — the auto-featured candidate when nothing is pinned. */
  let dominant: string | null = null;
  const speakers = createSpeakerWatcher();
  unsubs.push(speakers.dispose);
  unsubs.push(
    speakers.onspeaking((peerId) => {
      dominant = peerId;
      for (const t of tiles.values()) t.wrap.classList.toggle('speaking', t.wrap.dataset.peerId === peerId);
      applyLayout();
    }),
  );

  // ---------- receiver video hints (Jitsi-style receiver constraints) ----------
  // Tell each remote sender how large its tile renders here (device px), so
  // a filmstrip thumbnail stops receiving 720p nobody sees. Event-driven
  // (ResizeObserver + layout switches), debounced, and skipped under 64px
  // drift — no per-tick spam.

  const hintsOn = options.adaptive !== false;
  /** Last size hinted per remote peer — resend only on a real change. */
  const lastHint = new Map<string, { w: number; h: number }>();
  let hintTimer: ReturnType<typeof setTimeout> | undefined;

  function sendHints() {
    if (!room || disposed) return;
    const dpr = window.devicePixelRatio || 1;
    for (const [peerId, tile] of tiles) {
      if (peerId === selfId || !tile.wrap.isConnected) continue;
      // Screen shares and camera-off tiles gain nothing from downscaling —
      // the sender keeps its share profile and sends nothing anyway.
      if (tile.wrap.classList.contains('screenshare')) continue;
      if (tile.wrap.classList.contains('video-off')) continue;
      const w = Math.round(tile.wrap.clientWidth * dpr);
      const h = Math.round(tile.wrap.clientHeight * dpr);
      if (!w || !h) continue;
      const prev = lastHint.get(peerId);
      if (prev && Math.abs(prev.w - w) < 64 && Math.abs(prev.h - h) < 64) continue;
      lastHint.set(peerId, { w, h });
      room.sendVideoHint(peerId, w, h);
    }
  }

  function scheduleHints() {
    if (!hintsOn || disposed) return;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(sendHints, 400);
  }

  const hintRo = new ResizeObserver(scheduleHints);
  unsubs.push(() => {
    hintRo.disconnect();
    clearTimeout(hintTimer);
    lastHint.clear();
  });

  // ---------- frozen-frame watchdog ----------

  // Re-evaluate every tile once a second: if a video element still holds a
  // "live-looking" track but no frame has been presented recently (screen
  // share just stopped, camera turned off mid-call), syncVideoVisibility
  // flips it to video-off so the stale last frame is hidden behind the
  // avatar. document.hidden pauses presentation (no rVFC callbacks) and
  // would cause false positives.
  const frameWatchdog = setInterval(() => {
    if (disposed || document.hidden) return;
    for (const tile of tiles.values()) {
      syncVideoVisibility(tile, tile.video.srcObject as MediaStream | null);
    }
  }, 1000);

  // ---------- device availability ----------

  /** A missing device flips its toolbar button into an "unavailable" state
   *  (dimmed, explanatory tooltip, click → toast) instead of leaving a
   *  toggle that silently does nothing. Re-checked on `devicechange` so
   *  hot-plugging a camera/mic restores the button live. */
  const deviceMissing: Record<'mic' | 'cam', boolean> = { mic: false, cam: false };
  /** Many mobile browsers lack getDisplayMedia — dim Share like a missing mic. */
  const shareUnsupported =
    typeof navigator === 'undefined' ||
    typeof navigator.mediaDevices?.getDisplayMedia !== 'function';

  async function refreshDeviceAvailability() {
    if (disposed || !room) return;
    const md = navigator.mediaDevices;
    if (!md?.enumerateDevices) {
      // Insecure context or ancient browser — nothing can ever be captured.
      deviceMissing.mic = true;
      deviceMissing.cam = true;
      updateToolbarLabels();
      return;
    }
    let devices: MediaDeviceInfo[] = [];
    try {
      devices = await md.enumerateDevices();
    } catch {
      return; // unknown state — leave the buttons as they are
    }
    deviceMissing.mic = !devices.some((d) => d.kind === 'audioinput');
    deviceMissing.cam = !devices.some((d) => d.kind === 'videoinput');
    updateToolbarLabels();
  }

  // ---------- toast / errors ----------

  function showToast(text: string, isError = true) {
    if (disposed) return;
    toast.textContent = text;
    toast.classList.toggle('is-error', isError);
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), 4500);
  }

  function errorName(err: unknown): string {
    if (err && typeof err === 'object' && 'name' in err) return String((err as { name: unknown }).name);
    return '';
  }

  /** User dismissed the screen-share picker (Chrome: NotAllowedError; Firefox: AbortError). */
  function isSharePickerDismissed(err: unknown): boolean {
    const name = errorName(err);
    if (name === 'AbortError') return true;
    if (name !== 'NotAllowedError') return false;
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    // Permissions-Policy / iframe blocks should still toast; user cancel should not.
    if (msg.includes('policy')) return false;
    return true;
  }

  function friendlyErrorMessage(err: unknown): string {
    const name = errorName(err);
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return labels.permissionDenied;
    }
    if (name === 'NotSupportedError') {
      return labels.noShare;
    }
    const msg = err instanceof Error ? err.message : '';
    if (/no microphone/i.test(msg)) return labels.noMic;
    if (/no camera/i.test(msg)) return labels.noCam;
    if (err instanceof Error && err.message) return err.message;
    return String(err);
  }

  function reportError(err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error('[kapi]', error);
    showToast(friendlyErrorMessage(err));
    options.onError?.(error);
  }

  // ---------- sound gate ----------

  function showSoundGate() {
    if (soundUnlocked || disposed) return;
    soundGate.classList.remove('hidden');
  }

  function unlockSound() {
    if (disposed || soundUnlocked) return;
    soundUnlocked = true;
    speakers.wake();
    soundGate.classList.add('hidden');
    for (const audio of remoteAudio.values()) {
      audio.muted = false;
      void audio.play().catch(() => undefined);
    }
  }

  soundGate.addEventListener('click', unlockSound);
  // Any in-call click also counts as the autoplay gesture.
  root.addEventListener(
    'pointerdown',
    () => {
      if (!soundUnlocked && remoteAudio.size > 0) unlockSound();
    },
    { passive: true },
  );

  // ---------- tiles ----------

  /** Column/row math for grid mode only. Zoom-style: try every column count
   *  and keep the one whose 16:9-ish cells cover the most area — the old
   *  1/2/3 lookup ignored container aspect and produced tall letterboxed
   *  tiles on wide screens. Screen-share rows (2.5× a camera row) are part
   *  of the height budget. */
  function sizeGrid() {
    let shares = 0;
    let cams = 0;
    for (const tile of tiles.values()) {
      if (tile.wrap.classList.contains('screenshare')) shares++;
      else cams++;
    }
    // grid is display:none in spotlight/sidebar — clientWidth is 0 then.
    const w = grid.clientWidth - 24;
    const h = grid.clientHeight - 24;
    let cols = 1;
    let bestTw = 0;
    if (cams > 0 && w > 0 && h > 0) {
      for (let c = 1; c <= cams; c++) {
        const camRows = Math.ceil(cams / c);
        const rowH = (h - (camRows + shares - 1) * 10) / (2.5 * shares + camRows);
        const tw = Math.min((w - (c - 1) * 10) / c, rowH * (16 / 9));
        if (tw > bestTw) {
          bestTw = tw;
          cols = c;
        }
      }
    }
    // Phones: portrait cameras fill tall tiles better than wide ones.
    if (docked && w <= 560 && w < h && cams > 2) cols = Math.max(cols, 2);
    const camRows = Math.ceil(cams / cols);
    // Size rows explicitly: auto rows sized themselves to the video's
    // intrinsic resolution (e.g. 1280×720) and blew out of the grid. Stage
    // rows take ~2.5× a camera row so shared screens stay readable.
    const rows: string[] = [];
    if (shares > 0) rows.push(`repeat(${shares}, minmax(0, 2.5fr))`);
    if (camRows > 0) rows.push(`repeat(${camRows}, minmax(0, 1fr))`);
    grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    grid.style.gridTemplateRows = rows.join(' ') || 'none';
  }

  /** Spotlight/sidebar featured tile priority: screen share > pinned >
   *  dominant speaker > local tile.
   *  Grid stays equal-tiles unless the user pins someone (or someone is
   *  sharing) — then that tile enlarges Zoom/Meet-style. Active-speaker
   *  auto-follow stays spotlight/sidebar only (Gallery doesn't jump). */
  function pickFeatured(): Tile | null {
    for (const t of tiles.values()) {
      if (t.wrap.classList.contains('screenshare')) return t;
    }
    if (pinnedPeer) return tiles.get(pinnedPeer) ?? null;
    if (layoutMode === 'grid') return null;
    if (dominant) return tiles.get(dominant) ?? null;
    return tiles.get(selfId) ?? tiles.values().next().value ?? null;
  }

  /** Re-home tiles for the current layout mode and re-apply grid sizing.
   *  The single entry point every tile/peer/share change funnels through. */
  function applyLayout() {
    const featured = pickFeatured();
    // Grid + pin/share uses the same stage+filmstrip chrome as spotlight.
    const focusInGrid = layoutMode === 'grid' && featured !== null;
    const useStage = layoutMode !== 'grid' || focusInGrid;
    const rest = useStage
      ? [...tiles.values()].filter((t) => t !== featured)
      : [];

    root.classList.toggle('layout-spotlight', layoutMode === 'spotlight');
    root.classList.toggle('layout-sidebar', layoutMode === 'sidebar');
    root.classList.toggle('layout-focus', focusInGrid);
    // Hide the empty filmstrip when alone (or focus with nobody left to strip).
    root.classList.toggle('layout-solo', useStage && rest.length === 0);
    // Marker for @container rules (container queries only style descendants).
    main.classList.toggle('is-sidebar', layoutMode === 'sidebar');

    for (const t of tiles.values()) t.wrap.classList.toggle('featured', t === featured);

    if (!useStage) {
      grid.append(...[...tiles.values()].map((t) => t.wrap));
      sizeGrid();
      scheduleHints();
      return;
    }

    if (featured) stage.append(featured.wrap);
    if (rest.length) strip.append(...rest.map((t) => t.wrap));
    // Tiles moved between stage/strip/grid sizes — re-hint the senders.
    scheduleHints();
  }

  /** View-button tooltip tracks the current layout. A host that customized
   *  the legacy static `layout` label keeps their text unless they also
   *  override the per-view label. */
  function layoutTip(mode: KapiLayout): string {
    const key =
      mode === 'grid' ? 'layoutGrid' : mode === 'spotlight' ? 'layoutSpotlight' : 'layoutSidebar';
    if (labels[key] === DEFAULT_LABELS[key] && labels.layout !== DEFAULT_LABELS.layout) {
      return labels.layout;
    }
    return labels[key];
  }

  function setLayout(mode: KapiLayout) {
    if (mode === layoutMode || !LAYOUTS.includes(mode)) return;
    layoutMode = mode;
    const b = buttons.get('layout');
    if (b) paintButton(b, 'layout', layoutTip(mode));
    applyLayout();
    persist({ ui: { layout: mode } });
    options.onLayoutChange?.(mode);
  }

  function setVideoFit(fit: 'contain' | 'cover') {
    if (fit === videoFit) return;
    videoFit = fit;
    root.classList.toggle('kapi-fit-cover', fit === 'cover');
    persist({ ui: { videoFit: fit } });
  }

  function setMirror(on: boolean) {
    if (on === mirrorOn) return;
    mirrorOn = on;
    persist({ ui: { mirror: on } });
    paintLocalMirror();
  }

  function paintLocalMirror() {
    const tile = tiles.get(selfId);
    if (!tile) return;
    // Never mirror a screen share — text would flip.
    tile.wrap.classList.toggle('mirror', mirrorOn && !(room?.sharing ?? false));
  }

  async function applyAudioProcessing() {
    if (!room || disposed) return;
    const patch: MediaTrackConstraints = {};
    if (audioProcessing.noiseSuppression !== undefined) {
      patch.noiseSuppression = audioProcessing.noiseSuppression;
    }
    if (audioProcessing.echoCancellation !== undefined) {
      patch.echoCancellation = audioProcessing.echoCancellation;
    }
    if (audioProcessing.autoGainControl !== undefined) {
      patch.autoGainControl = audioProcessing.autoGainControl;
    }
    if (!Object.keys(patch).length) return;
    const tracks = new Set<MediaStreamTrack>();
    for (const stream of [room.localMedia].filter((s): s is MediaStream => !!s)) {
      for (const t of stream.getAudioTracks()) {
        if (t.readyState === 'live') tracks.add(t);
      }
    }
    for (const track of tracks) {
      try {
        await track.applyConstraints(patch);
      } catch (err) {
        reportError(err);
      }
    }
  }

  async function setAudioSink(el: HTMLMediaElement, deviceId: string) {
    const media = el as HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };
    if (typeof media.setSinkId !== 'function') return;
    await media.setSinkId(deviceId || '');
  }

  async function applyAudioOutput(deviceId: string) {
    for (const audio of remoteAudio.values()) {
      try {
        await setAudioSink(audio, deviceId);
      } catch (err) {
        reportError(err);
      }
    }
  }

  function setPinned(peerId: string | null) {
    if (pinnedPeer === peerId) return;
    pinnedPeer = peerId;
    for (const t of tiles.values()) {
      const on = t.wrap.dataset.peerId === peerId;
      t.wrap.classList.toggle('pinned', on);
      t.wrap.setAttribute('aria-pressed', on ? 'true' : 'false');
      t.wrap.title = on ? labels.unpin : labels.pin;
    }
    applyLayout();
  }

  function togglePin(peerId: string) {
    setPinned(pinnedPeer === peerId ? null : peerId);
  }

  function tint(el: HTMLElement, name: string) {
    const color = options.tileColor?.(name);
    if (!color) return;
    el.style.setProperty('--kapi-tint', color.bg);
    el.style.setProperty('--kapi-tint-fg', color.fg);
  }

  /** Paint a custom image avatar, or fall back to initials. Passing
   *  `undefined` with `keepIfOmitted` leaves a previously-set image alone
   *  (e.g. track attach that only knows the peer id). */
  function applyAvatar(
    tile: Tile,
    avatarUrl: string | undefined,
    name: string,
    keepIfOmitted = false,
  ) {
    tint(tile.wrap, name);
    const chip = tile.avatar.querySelector('.kapi-avatar-initials') as HTMLSpanElement | null;
    let img = tile.avatar.querySelector('.kapi-avatar-img') as HTMLImageElement | null;

    if (avatarUrl === undefined && keepIfOmitted) {
      if (chip && !img) chip.textContent = initials(name);
      return;
    }

    const url = avatarUrl?.trim() || '';
    if (!url) {
      img?.remove();
      if (chip) {
        chip.hidden = false;
        chip.textContent = initials(name);
      }
      return;
    }

    if (!img) {
      img = document.createElement('img');
      img.className = 'kapi-avatar-img';
      img.alt = '';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => {
        img?.remove();
        if (chip) {
          chip.hidden = false;
          chip.textContent = initials(name);
        }
      });
      tile.avatar.appendChild(img);
    }
    if (img.getAttribute('src') !== url) img.setAttribute('src', url);
    if (chip) chip.hidden = true;
  }

  function ensureTile(peerId: string, label: string, avatarUrl?: string): Tile {
    let tile = tiles.get(peerId);
    if (tile) {
      tile.label.textContent = label;
      applyAvatar(
        tile,
        avatarUrl,
        peerId === selfId ? selfName : label,
        avatarUrl === undefined,
      );
      return tile;
    }
    const wrap = document.createElement('div');
    wrap.className = 'kapi-tile video-off';
    wrap.dataset.peerId = peerId;
    if (peerId === selfId) wrap.classList.add('kapi-local');
    // Click / Enter / Space pins the peer. In grid that enlarges the tile
    // (stage + filmstrip); in spotlight/sidebar it wins the stage over the
    // active speaker. Click again to unpin.
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'button');
    wrap.setAttribute('aria-pressed', 'false');
    wrap.title = labels.pin;
    wrap.addEventListener('click', () => togglePin(peerId));
    wrap.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      togglePin(peerId);
    });

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    // Always muted on <video> to satisfy autoplay; remote audio uses <audio>.
    video.muted = true;

    const avatar = document.createElement('div');
    avatar.className = 'kapi-avatar';
    const avatarInitials = document.createElement('span');
    avatarInitials.className = 'kapi-avatar-initials';
    avatarInitials.textContent = initials(label || peerId);
    avatar.appendChild(avatarInitials);

    const meta = document.createElement('div');
    meta.className = 'kapi-tile-meta';
    const conn = document.createElement('span');
    conn.className = 'kapi-conn';
    conn.dataset.ui = connUi;
    if (connUi === 'bars') fillConnBars(conn);
    conn.dataset.quality = 'unknown';
    conn.dataset.state = 'connecting';
    conn.title = labels.connectionUnknown;
    const tag = document.createElement('span');
    tag.className = 'kapi-label';
    tag.textContent = label;
    const micChip = document.createElement('span');
    micChip.className = 'kapi-mic-state hidden';
    micChip.setAttribute('aria-hidden', 'true');
    micChip.innerHTML = statusIconHtml('micOff');
    const shareAudioChip = document.createElement('span');
    shareAudioChip.className = 'kapi-share-audio hidden';
    shareAudioChip.setAttribute('aria-hidden', 'true');
    shareAudioChip.title = labels.shareWithAudio;
    shareAudioChip.textContent = '♪';
    meta.append(conn, tag, shareAudioChip, micChip);

    wrap.append(video, avatar, meta);
    grid.appendChild(wrap);
    hintRo.observe(wrap);
    tile = {
      wrap,
      video,
      label: tag,
      avatar,
      conn,
      micChip,
      shareAudioChip,
      lastFrameAt: performance.now(),
      presentedFrame: false,
      frameHandle: null,
    };
    tiles.set(peerId, tile);
    applyAvatar(tile, avatarUrl, peerId === selfId ? selfName : label);
    const pending = pendingMediaState.get(peerId);
    if (pending) {
      pendingMediaState.delete(peerId);
      applyMediaState(peerId, pending);
    }
    armFrameWatch(tile);
    applyLayout();
    return tile;
  }

  /** Reflect "no live video" (muted/disabled/no track, or frames stopped
   *  arriving while the track still looks live) with an avatar overlay. */
  function syncVideoVisibility(tile: Tile, stream: MediaStream | null) {
    const tracks = stream?.getVideoTracks() ?? [];
    const enabledLive = tracks.some((t) => t.enabled && t.readyState === 'live');
    const looksLive = enabledLive && tracks.some((t) => !t.muted && t.enabled && t.readyState === 'live');
    const framesFlowing =
      enabledLive && tile.presentedFrame && performance.now() - tile.lastFrameAt <= FRAME_STALL_MS;
    // Show video when frames are actually being presented (this also rescues
    // browsers whose muted flag sticks while media flows), or when a
    // live-looking track has yet to present its first frame (startup decode —
    // the historical behavior). presentedFrame is only ever set by
    // requestVideoFrameCallback, so browsers without it keep the pure
    // track-state logic.
    const videoOn = framesFlowing || (looksLive && !tile.presentedFrame);
    tile.wrap.classList.toggle('video-off', !videoOn);
  }

  /** Track real frame presentation per tile — the trustworthy replacement for
   *  the unreliable remote track `mute`/`unmute` events (w3c/webrtc-pc#3077).
   *  Re-armed after every srcObject swap so the callback chain cannot die
   *  with the old source. */
  function armFrameWatch(tile: Tile) {
    if (!supportsFrameCallback()) return;
    const video = tile.video;
    if (tile.frameHandle !== null) video.cancelVideoFrameCallback(tile.frameHandle);
    const onFrame = () => {
      if (disposed) return;
      tile.presentedFrame = true;
      tile.lastFrameAt = performance.now();
      // Frames resumed (camera back, connection recovered) — clear the
      // video-off state at once instead of waiting for the watchdog tick.
      if (tile.wrap.classList.contains('video-off')) {
        syncVideoVisibility(tile, video.srcObject as MediaStream | null);
      }
      tile.frameHandle = video.requestVideoFrameCallback(onFrame);
    };
    tile.frameHandle = video.requestVideoFrameCallback(onFrame);
  }

  function attachLocalStream(stream: MediaStream) {
    speakers.watch(selfId, stream);
    const tile = ensureTile(
      selfId,
      selfName === labels.you ? labels.you : `${selfName} (${labels.you})`,
      options.avatarUrl,
    );
    if (tile.video.srcObject !== stream) {
      tile.video.srcObject = stream;
      // New source: old frames no longer count as "flowing".
      tile.presentedFrame = false;
      armFrameWatch(tile);
    }
    void tile.video.play().catch(() => undefined);
    // Mirror the camera preview when enabled, but never a screen share
    // (text would flip). The share preview also promotes the tile to stage.
    tile.wrap.classList.toggle('mirror', mirrorOn && !(room?.sharing ?? false));
    tile.wrap.classList.toggle('screenshare', room?.sharing ?? false);
    syncVideoVisibility(tile, stream);
    if (room) {
      peerMicOn.set(selfId, room.micOn);
      updateMicChip(tile, stream, selfId);
    }
    applyLayout();
    void applyAudioProcessing();
  }

  function mergeRemoteTrack(peerId: string, track: MediaStreamTrack): MediaStream {
    let stream = remoteStreams.get(peerId);
    if (!stream) {
      stream = new MediaStream();
      remoteStreams.set(peerId, stream);
    }
    if (!stream.getTracks().includes(track)) stream.addTrack(track);
    return stream;
  }

  function attachRemoteTrack(peerId: string, track: MediaStreamTrack) {
    const stream = mergeRemoteTrack(peerId, track);
    speakers.watch(peerId, stream);
    const meta = room?.participants.find((p) => p.peerId === peerId);
    const tile = ensureTile(peerId, meta?.displayName ?? peerId, meta?.avatarUrl);
    if (tile.video.srcObject !== stream) {
      tile.video.srcObject = stream;
      // New source: old frames no longer count as "flowing".
      tile.presentedFrame = false;
      armFrameWatch(tile);
    }

    const refresh = () => {
      if (disposed) return;
      syncVideoVisibility(tile, stream);
      void tile.video.play().catch(() => undefined);
      if (stream.getAudioTracks().length) bindRemoteAudio(peerId, stream);
      updateMicChip(tile, stream, peerId);
    };
    // Sender-side track.enabled=false stops RTP → remote onmute fires;
    // onunmute marks recovery / replaceTrack content swaps (screen share).
    track.addEventListener('mute', refresh);
    track.addEventListener('unmute', refresh);
    track.addEventListener('ended', refresh);
    refresh();
  }

  function updateMicChip(tile: Tile, stream: MediaStream | null, peerId?: string) {
    const id = peerId ?? tile.wrap.dataset.peerId;
    const signaled = id ? peerMicOn.get(id) : undefined;
    let micOff: boolean;
    if (signaled !== undefined) {
      micOff = !signaled;
    } else {
      // Older peers that don't broadcast `mic` — last-resort guess. Remote
      // `track.muted` is unreliable (Chrome never fires it for audio).
      const aud = stream?.getAudioTracks()[0];
      micOff = !!aud && (aud.muted || !aud.enabled) && aud.readyState === 'live';
    }
    // The docked name chip shows the mic either way; the overlay only when muted.
    tile.micChip.classList.toggle('hidden', !micOff && !docked);
    tile.micChip.classList.toggle('is-on', !micOff);
    tile.micChip.innerHTML = statusIconHtml(micOff ? 'micOff' : 'mic');
    tile.micChip.setAttribute('aria-hidden', micOff ? 'false' : 'true');
    if (micOff) tile.micChip.setAttribute('aria-label', labels.muted);
    else tile.micChip.removeAttribute('aria-label');
  }

  /** Apply a `media-state` snapshot (live or stashed until the tile exists). */
  function applyMediaState(
    peerId: string,
    state: { sharing?: boolean; mic?: boolean; shareAudio?: boolean },
  ) {
    if (state.mic !== undefined) peerMicOn.set(peerId, state.mic);
    if (state.shareAudio !== undefined) peerShareAudio.set(peerId, state.shareAudio);
    const tile = tiles.get(peerId);
    if (!tile) {
      const prev = pendingMediaState.get(peerId) ?? {};
      pendingMediaState.set(peerId, { ...prev, ...state });
      return;
    }
    if (state.sharing !== undefined) {
      const next = state.sharing;
      if (tile.wrap.classList.contains('screenshare') !== next) {
        tile.wrap.classList.toggle('screenshare', next);
        applyLayout();
      }
      if (!next) peerShareAudio.set(peerId, false);
    }
    const shareAudioOn =
      (state.sharing ?? tile.wrap.classList.contains('screenshare')) &&
      (peerShareAudio.get(peerId) ?? false);
    tile.shareAudioChip.classList.toggle('hidden', !shareAudioOn);
    tile.shareAudioChip.setAttribute('aria-hidden', shareAudioOn ? 'false' : 'true');
    if (shareAudioOn) tile.shareAudioChip.setAttribute('aria-label', labels.shareWithAudio);
    else tile.shareAudioChip.removeAttribute('aria-label');
    const stream =
      peerId === selfId
        ? (room?.localMedia ?? (tile.video.srcObject as MediaStream | null))
        : (remoteStreams.get(peerId) ?? (tile.video.srcObject as MediaStream | null));
    updateMicChip(tile, stream, peerId);
    if (!pane.classList.contains('hidden')) renderParticipants();
  }

  function bindRemoteAudio(peerId: string, stream: MediaStream) {
    if (!stream.getAudioTracks().length) return;
    let audio = remoteAudio.get(peerId);
    if (!audio) {
      audio = document.createElement('audio');
      audio.autoplay = true;
      audio.setAttribute('playsinline', '');
      audio.style.display = 'none';
      root.appendChild(audio);
      remoteAudio.set(peerId, audio);
      if (audioOutputId) {
        void setAudioSink(audio, audioOutputId).catch(() => undefined);
      }
    }
    if (audio.srcObject !== stream) audio.srcObject = stream;
    if (soundUnlocked) {
      audio.muted = false;
      void audio.play().catch(() => undefined);
      return;
    }
    // Try unmuted playback first — joining is usually a click, and browsers
    // often allow audio near that activation. Fall back to muted + the
    // "Tap to enable sound" gate only if autoplay is blocked.
    audio.muted = false;
    void audio
      .play()
      .then(() => unlockSound())
      .catch(() => {
        if (soundUnlocked || disposed) return;
        audio!.muted = true;
        void audio!.play().catch(() => undefined);
        showSoundGate();
      });
  }

  function removeTile(peerId: string) {
    const tile = tiles.get(peerId);
    if (!tile) return;
    hintRo.unobserve(tile.wrap);
    lastHint.delete(peerId);
    if (tile.frameHandle !== null) tile.video.cancelVideoFrameCallback(tile.frameHandle);
    tile.video.srcObject = null;
    tile.wrap.remove();
    tiles.delete(peerId);
    pendingMediaState.delete(peerId);
    peerMicOn.delete(peerId);
    peerShareAudio.delete(peerId);
    speakers.forget(peerId);
    if (pinnedPeer === peerId) pinnedPeer = null;
    remoteStreams.get(peerId)?.getTracks().forEach((t) => t.stop());
    remoteStreams.delete(peerId);
    const audio = remoteAudio.get(peerId);
    if (audio) {
      audio.srcObject = null;
      audio.remove();
      remoteAudio.delete(peerId);
    }
    applyLayout();
  }

  // ---------- panels ----------

  function showParticipants(show: boolean) {
    if (show) {
      closeOverflow();
      settings.close();
    }
    pane.classList.toggle('hidden', !show);
  }

  // ---------- reactions (Jitsi-style floating emojis) ----------

  const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🎉', '👏', '👎'];
  /** Host-provided emoji set, sanitized to what the wire protocol accepts. */
  const reactionChoices = (options.reactions ?? REACTIONS)
    .map((e) => (typeof e === 'string' ? e.trim() : ''))
    .filter((e) => e.length > 0 && e.length <= 24)
    .slice(0, 16);
  /** Cap concurrent floats so a reaction storm cannot flood the DOM. */
  const MAX_FLOATS = 24;

  function closePickers() {
    reactPanel.classList.add('hidden');
    bgPanel.classList.add('hidden');
  }

  function toggleReactions() {
    closeOverflow();
    bgPanel.classList.add('hidden');
    reactPanel.classList.toggle('hidden');
  }

  // Hot-plug: plugging in a camera/mic mid-call restores its toolbar button
  // (and re-acquires tracks when mic/cam were already "on" but join had no
  // hardware). OS enumeration often lags the event — refresh twice.
  let deviceChangeTimer: ReturnType<typeof setTimeout> | null = null;
  const onDeviceChange = () => {
    const run = async () => {
      await refreshDeviceAvailability();
      await room?.syncLocalMedia();
      updateToolbarLabels();
      void settings.refreshIfOpen();
    };
    void run();
    if (deviceChangeTimer) clearTimeout(deviceChangeTimer);
    deviceChangeTimer = setTimeout(() => {
      deviceChangeTimer = null;
      void run();
    }, 400);
  };
  const md = navigator.mediaDevices;
  if (md?.addEventListener) {
    md.addEventListener('devicechange', onDeviceChange);
    unsubs.push(() => {
      md.removeEventListener('devicechange', onDeviceChange);
      if (deviceChangeTimer) clearTimeout(deviceChangeTimer);
    });
  }

  for (const emoji of reactionChoices) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = emoji;
    b.title = emoji;
    b.setAttribute('aria-label', emoji);
    b.addEventListener('click', () => {
      closePickers();
      if (room) room.sendReaction(emoji);
      else spawnReactionFloat(emoji); // join still in flight — local feedback only
    });
    reactPanel.appendChild(b);
  }

  /** Rise-and-fade emoji, like Jitsi's reactions. Called for local picks (via
   *  the room's own `reaction` emit) and for remote arrivals alike. */
  function spawnReactionFloat(emoji: string) {
    if (disposed) return;
    const floats = root.querySelectorAll('.kapi-reaction-float');
    if (floats.length >= MAX_FLOATS) floats[0]?.remove();
    const el = document.createElement('span');
    el.className = 'kapi-reaction-float';
    el.textContent = emoji;
    // Rise across (almost) the whole root from just above the toolbar.
    el.style.left = `${(8 + Math.random() * 74).toFixed(1)}%`;
    el.style.setProperty('--kapi-rise', `-${Math.max(160, root.clientHeight - 140)}px`);
    el.style.setProperty('--kapi-drift', `${Math.round(Math.random() * 120 - 60)}px`);
    el.style.setProperty('--kapi-spin', `${(Math.random() * 48 - 24).toFixed(0)}deg`);
    el.style.animationDuration = `${(3.4 + Math.random() * 1.2).toFixed(2)}s`;
    el.addEventListener('animationend', () => el.remove());
    root.appendChild(el);
  }

  // ---------- background picker (none / blur / remove / image) ----------

  function toggleBgPicker() {
    closeOverflow();
    reactPanel.classList.add('hidden');
    bgPanel.classList.toggle('hidden');
  }

  /** Highlight the mode matching the current `bgMode`. */
  function paintBgPicker() {
    const active = typeof bgMode === 'string' ? bgMode : 'image';
    for (const b of bgPanel.querySelectorAll<HTMLButtonElement>('button[data-bg]')) {
      b.classList.toggle('is-active', b.dataset.bg === active);
    }
  }

  function pickBackgroundImage(file: File) {
    if (bgImageUrl) URL.revokeObjectURL(bgImageUrl);
    bgImageUrl = URL.createObjectURL(file);
    applyBackground({ image: bgImageUrl });
  }

  /** Optimistically paint, then hand off to the room (errors toast). */
  function applyBackground(mode: BackgroundMode) {
    if (!room) return; // picker only opens once joined, but stay safe
    if (effectsHeavyBlocked && mode !== 'none') {
      showToast(labels.bgUnsupported);
      return;
    }
    const prev = bgMode;
    bgMode = mode;
    paintBgPicker();
    updateToolbarLabels();
    const target = room;
    void target.setBackground(mode).catch((err) => {
      reportError(err);
      // Do not show an effect that is not running: back to the previous one,
      // never straight to the bare camera. A newer pick wins.
      if (disposed || bgMode !== mode || mode === prev) return;
      bgMode = prev;
      paintBgPicker();
      updateToolbarLabels();
      void settings.refreshIfOpen();
      void target.setBackground(prev).catch(reportError);
    });
    bgPanel.classList.add('hidden');
    if (mode === 'none' || mode === 'blur' || mode === 'remove') {
      persist({ effects: { background: mode as PersistedBackgroundMode } });
    } else {
      // The picked file cannot be stored: next time start blurred, never exposed.
      persist({ effects: { background: 'blur' } });
    }
  }

  for (const mode of ['none', 'blur', 'remove'] as const) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.bg = mode;
    b.addEventListener('click', () => applyBackground(mode));
    bgPanel.appendChild(b);
  }
  const bgImageBtn = document.createElement('button');
  bgImageBtn.type = 'button';
  bgImageBtn.dataset.bg = 'image';
  const bgFile = document.createElement('input');
  bgFile.type = 'file';
  bgFile.accept = 'image/*';
  bgFile.hidden = true;
  bgImageBtn.addEventListener('click', () => bgFile.click());
  bgFile.addEventListener('change', () => {
    const file = bgFile.files?.[0];
    bgFile.value = '';
    if (file) pickBackgroundImage(file);
  });
  bgPanel.append(bgImageBtn, bgFile);
  paintBgPicker();

  function removeKnock(peerId: string) {
    for (const el of knocks.querySelectorAll<HTMLElement>('.kapi-knock')) {
      if (el.dataset.peerId === peerId) el.remove();
    }
  }

  function showKnock(peerId: string, displayName?: string) {
    removeKnock(peerId);
    const card = document.createElement('div');
    card.className = 'kapi-knock';
    card.dataset.peerId = peerId;
    const text = document.createElement('span');
    text.textContent = labels.knock.replace('{name}', () => displayName?.trim() || peerId);
    card.append(text);
    for (const allow of [false, true]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.knock = allow ? 'accept' : 'reject';
      b.textContent = allow ? labels.accept : labels.reject;
      b.addEventListener('click', () => {
        unlockSound();
        room?.answerKnock(peerId, allow);
        card.remove();
      });
      card.append(b);
    }
    knocks.append(card);
  }

  function applyConnectionQuality(peerId: string, quality: ConnectionQuality) {
    peerQuality.set(peerId, quality);
    const tile = tiles.get(peerId);
    if (tile && connUi !== 'off') {
      tile.conn.dataset.quality = quality;
      tile.conn.title = qualityLabel(quality, labels);
    }
    if (!pane.classList.contains('hidden')) renderParticipants();
  }

  function rosterAvatar(displayName: string, avatarUrl?: string): HTMLElement {
    const url = avatarUrl?.trim();
    if (url) {
      const img = document.createElement('img');
      img.className = 'kapi-roster-avatar';
      img.alt = '';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.src = url;
      img.addEventListener('error', () => {
        img.replaceWith(rosterAvatar(displayName));
      });
      return img;
    }
    const chip = document.createElement('span');
    chip.className = 'kapi-roster-initials';
    chip.textContent = initials(displayName);
    tint(chip, displayName);
    return chip;
  }

  /** `3`, or `3/25` when the call has a cap. */
  function peopleText(): string {
    const max = room?.limits.maxPeople;
    const count = room?.participants.length ?? 1;
    return max ? `${count}/${max}` : String(count);
  }

  function clockText(ms: number): string {
    const s = Math.floor(Math.max(0, ms) / 1000);
    const two = (n: number) => String(n).padStart(2, '0');
    const h = Math.floor(s / 3600);
    const m = Math.floor(s / 60) % 60;
    return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${two(m)}:${two(s % 60)}`;
  }

  function renderInfo() {
    const limits = room?.limits;
    if (!limits || limits.startedAt === null) {
      info.classList.add('hidden');
      return;
    }
    info.classList.remove('hidden');
    infoCount.textContent = peopleText();
    infoPeople.title = labels.participants;
    const { startedAt, endsAt } = limits;
    const now = Date.now();
    infoTime.textContent =
      endsAt === null
        ? clockText(now - startedAt)
        : `${clockText(Math.min(now, endsAt) - startedAt)} / ${clockText(endsAt - startedAt)}`;
    // Amber from the first warning on, red from the last one.
    const warnings = room?.options.timeWarningsMs ?? [];
    const left = endsAt === null ? Infinity : endsAt - now;
    if (!warnings.length || left > Math.max(...warnings)) delete info.dataset.ending;
    else info.dataset.ending = left <= Math.min(...warnings) ? 'now' : 'soon';
  }
  if (showTime || showPeople) {
    const infoTimer = setInterval(renderInfo, 1000);
    unsubs.push(() => clearInterval(infoTimer));
  }

  function renderParticipants() {
    if (!room) return;
    if (showTime || showPeople) renderInfo();
    pane.innerHTML = '';
    const h = document.createElement('h3');
    h.textContent = labels.participants;
    const count = document.createElement('span');
    count.className = 'kapi-count';
    count.textContent = peopleText();
    h.appendChild(count);
    pane.appendChild(h);
    const ul = document.createElement('ul');
    for (const p of room.participants) {
      const li = document.createElement('li');
      const display =
        p.peerId === selfId
          ? `${p.displayName ?? p.peerId} (${labels.you})`
          : (p.displayName ?? p.peerId);
      const name = document.createElement('span');
      name.textContent = display;
      li.append(rosterAvatar(p.displayName ?? p.peerId, p.avatarUrl), name);
      if (p.peerId !== selfId && connUi === 'bars') {
        const q = peerQuality.get(p.peerId) ?? 'unknown';
        const sig = document.createElement('span');
        sig.className = 'kapi-roster-quality';
        sig.dataset.quality = q;
        sig.title = qualityLabel(q, labels);
        fillConnBars(sig);
        li.append(sig);
      }
      const muted =
        p.peerId === selfId ? !(room.micOn) : peerMicOn.get(p.peerId) === false;
      if (muted) {
        const mute = document.createElement('span');
        mute.className = 'kapi-roster-mute';
        mute.innerHTML = statusIconHtml('micOff');
        mute.setAttribute('aria-label', labels.muted);
        if (p.peerId !== selfId && connUi === 'bars') mute.style.marginLeft = '0';
        li.append(mute);
      }
      ul.appendChild(li);
    }
    pane.appendChild(ul);
  }

  function buttonText(text: string): HTMLSpanElement {
    const span = document.createElement('span');
    span.className = 'kapi-overflow-label';
    span.textContent = text;
    return span;
  }

  function paintButton(b: HTMLButtonElement, id: ToolbarButton, text: string, mode: 'on' | 'off' | 'active' = 'on') {
    const unavailable =
      (id === 'share' && shareUnsupported) ||
      (id === 'background' && (deviceMissing.cam || effectsHeavyBlocked)) ||
      ((id === 'mic' || id === 'cam') && deviceMissing[id]);
    // An unavailable device replaces the toggle label ("Mute"/"Unmute") — a
    // mute tooltip on a button that cannot capture anything would be a lie.
    const label = unavailable
      ? id === 'mic'
        ? labels.noMic
        : id === 'share'
          ? labels.noShare
          : id === 'background' && effectsHeavyBlocked && !deviceMissing.cam
            ? labels.bgUnsupported
            : labels.noCam
      : text;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-pressed', mode === 'off' ? 'false' : 'true');
    b.setAttribute('aria-disabled', unavailable ? 'true' : 'false');
    b.innerHTML = toolbarIconHtml(id, mode === 'off');
    const inMenu = overflowMenu.contains(b);
    b.setAttribute('role', inMenu ? 'menuitem' : 'button');
    if (inMenu || docked) b.append(buttonText(label));
    // The unavailable look wins over the on/off/accent paints, so the button
    // reads as "not usable here" rather than as another toggle state.
    b.classList.toggle('is-off', mode === 'off' && !unavailable);
    b.classList.toggle('is-active', mode === 'active' && !unavailable);
    b.classList.toggle('is-unavailable', unavailable);
  }

  function updateToolbarLabels() {
    for (const [id, b] of buttons) {
      if (id === 'mic') {
        const on = room?.micOn ?? startMic;
        paintButton(b, id, on ? labels.micOn : labels.micOff, on ? 'on' : 'off');
      } else if (id === 'cam') {
        const on = room?.camOn ?? startCam;
        paintButton(b, id, on ? labels.camOn : labels.camOff, on ? 'on' : 'off');
      } else if (id === 'share') {
        const sharing = room?.sharing ?? false;
        const withAudio = sharing && (room?.sharingAudio ?? false);
        const tip = sharing
          ? withAudio
            ? labels.shareWithAudio
            : labels.stopShare
          : labels.share;
        paintButton(b, id, tip, sharing ? 'active' : 'on');
      } else if (id === 'background') {
        paintButton(b, id, labels.background, bgMode !== 'none' ? 'active' : 'on');
      } else if (id === 'layout') {
        paintButton(b, id, layoutTip(layoutMode));
      } else {
        const text = (labels as Record<string, string>)[id] ?? b.title;
        paintButton(b, id, text);
      }
    }
    if (!room) return;
    const selfTile = tiles.get(selfId);
    if (selfTile) {
      if (room.localMedia) syncVideoVisibility(selfTile, room.localMedia);
      peerMicOn.set(selfId, room.micOn);
      updateMicChip(selfTile, room.localMedia, selfId);
    }
  }

  /** Texts that are set once and only change with `setLabels()`. */
  function paintStaticLabels() {
    pane.setAttribute('aria-label', labels.participants);
    reactPanel.setAttribute('aria-label', labels.react);
    bgPanel.setAttribute('aria-label', labels.background);
    overflowMenu.setAttribute('aria-label', labels.more);
    moreBtn.title = labels.more;
    moreBtn.setAttribute('aria-label', labels.more);
    moreBtn.innerHTML = toolbarIconHtml('more');
    if (docked) moreBtn.append(buttonText(labels.more));
    soundGate.textContent = labels.enableSound;
    waiting.textContent = labels.waiting;
    const bg: Record<string, string> = {
      none: labels.bgNone,
      blur: labels.bgBlur,
      remove: labels.bgRemove,
      image: labels.bgImage,
    };
    for (const b of bgPanel.querySelectorAll<HTMLButtonElement>('button[data-bg]')) {
      b.textContent = bg[b.dataset.bg!]!;
    }
  }

  function setLabels(next: KapiUiLabels) {
    if (disposed) return;
    const you = ` (${labels.you})`;
    Object.assign(labels, next);
    paintStaticLabels();
    updateToolbarLabels();
    for (const [peerId, tile] of tiles) {
      tile.wrap.title = tile.wrap.classList.contains('pinned') ? labels.unpin : labels.pin;
      tile.shareAudioChip.title = labels.shareWithAudio;
      if (connUi === 'bars') tile.conn.title = qualityLabel(peerQuality.get(peerId) ?? 'unknown', labels);
      if (tile.micChip.hasAttribute('aria-label')) tile.micChip.setAttribute('aria-label', labels.muted);
      if (peerId === selfId && tile.label.textContent?.endsWith(you)) {
        tile.label.textContent = `${tile.label.textContent.slice(0, -you.length)} (${labels.you})`;
      }
    }
    renderParticipants();
    void settings.refreshIfOpen();
  }

  async function showSettings() {
    if (!room) return;
    const opening = !settings.isOpen();
    if (opening) {
      showParticipants(false);
      closeOverflow();
      await settings.open();
    } else {
      settings.close();
    }
  }

  function makeButton(id: ToolbarButton, text: string, onClick: () => void) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.id = id;
    paintButton(b, id, text, 'on');
    b.addEventListener('click', () => {
      unlockSound();
      onClick();
    });
    return b;
  }

  // ---------- toolbar overflow (Meet/Zoom-style ⋯) ----------
  // Mic, camera and leave stay on the bar; everything else collapses from
  // the right as the chrome shrinks. Sizes here must match .kapi-toolbar
  // padding/gap and .kapi-toolbar button width in styles.ts (and the docked
  // sizes with their 560px container query).

  const PINNED = new Set<ToolbarButton>(['mic', 'cam', 'hangup']);

  function clusterWidth(count: number): number {
    const btn = 44;
    const gap = 8;
    const pad = 26; // 12px padding × 2 + 1px border × 2
    if (count <= 0) return pad;
    return pad + count * btn + (count - 1) * gap;
  }

  function closeOverflow() {
    const active = document.activeElement;
    const restore = overflowMenu.contains(active) && !overflowMenu.classList.contains('hidden');
    overflowMenu.classList.add('hidden');
    moreBtn.setAttribute('aria-expanded', 'false');
    if (restore && !moreBtn.hidden) moreBtn.focus();
  }

  function placeOverflow() {
    if (overflowMenu.classList.contains('hidden') || moreBtn.hidden) return;
    const rootRect = root.getBoundingClientRect();
    const btnRect = moreBtn.getBoundingClientRect();
    const menuW = overflowMenu.offsetWidth || 220;
    let left = btnRect.right - rootRect.left - menuW;
    left = Math.max(8, Math.min(left, rootRect.width - menuW - 8));
    overflowMenu.style.left = `${left}px`;
    overflowMenu.style.bottom = `${rootRect.bottom - btnRect.top + 8}px`;
    overflowMenu.style.top = 'auto';
    overflowMenu.style.right = 'auto';
  }

  function toggleOverflow() {
    if (moreBtn.hidden) return;
    const opening = overflowMenu.classList.contains('hidden');
    if (!opening) {
      closeOverflow();
      return;
    }
    closePickers();
    overflowMenu.classList.remove('hidden');
    moreBtn.setAttribute('aria-expanded', 'true');
    placeOverflow();
    overflowMenu.querySelector('button')?.focus();
  }

  function layoutToolbar() {
    if (disposed) return;
    const hangupBtn = buttons.get('hangup');
    const rest = toolbarBtns.filter((id) => id !== 'hangup' && buttons.has(id));
    const width = root.clientWidth;
    // Docked and wide, leave is a text button of up to two slots.
    const hangupSlot = !hangupBtn ? 0 : docked && width > 560 ? 2 : 1;
    const fits = (n: number) =>
      !docked
        ? clusterWidth(n) <= Math.max(0, width - 24)
        : width > 560
          ? 32 + n * 88 <= width
          : 12 + n * 66 <= width;

    let overflowIds: ToolbarButton[] = [];
    const visibleIds = [...rest];

    if (!fits(visibleIds.length + hangupSlot)) {
      while (visibleIds.length) {
        if (fits(visibleIds.length + hangupSlot + 1)) break;
        let idx = -1;
        for (let i = visibleIds.length - 1; i >= 0; i--) {
          if (!PINNED.has(visibleIds[i]!)) {
            idx = i;
            break;
          }
        }
        if (idx < 0) break;
        overflowIds.unshift(visibleIds.splice(idx, 1)[0]!);
      }
    }

    const showMore = overflowIds.length > 0;
    moreBtn.hidden = !showMore;
    if (!showMore) closeOverflow();

    for (const id of visibleIds) {
      const b = buttons.get(id);
      if (b) bar.appendChild(b);
    }
    if (showMore) bar.appendChild(moreBtn);
    else moreBtn.remove();
    if (hangupBtn) bar.appendChild(hangupBtn);

    for (const id of overflowIds) {
      const b = buttons.get(id);
      if (b) overflowMenu.appendChild(b);
    }

    updateToolbarLabels();
    if (!overflowMenu.classList.contains('hidden')) placeOverflow();
  }

  moreBtn.addEventListener('click', () => {
    unlockSound();
    toggleOverflow();
  });
  overflowMenu.addEventListener('click', (e) => {
    if (e.target instanceof Element && e.target.closest('button')) closeOverflow();
  });

  // Click-away closes overflow + pickers (pointerdown before click so the
  // toggle buttons and their panels are excluded).
  const onDocPointerDown = (e: Event) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    if (!overflowMenu.classList.contains('hidden')) {
      if (!target.closest('.kapi-overflow') && !target.closest('button[data-id="more"]')) {
        closeOverflow();
      }
    }

    if (reactPanel.classList.contains('hidden') && bgPanel.classList.contains('hidden')) return;
    if (
      target.closest('.kapi-reaction-picker') ||
      target.closest('button[data-id="react"]') ||
      target.closest('button[data-id="background"]')
    ) {
      return;
    }
    closePickers();
  };
  document.addEventListener('pointerdown', onDocPointerDown);
  unsubs.push(() => document.removeEventListener('pointerdown', onDocPointerDown));

  const onKeyForChrome = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    if (settings.isOpen()) {
      settings.close();
      e.preventDefault();
      return;
    }
    if (!pane.classList.contains('hidden')) {
      showParticipants(false);
      e.preventDefault();
      return;
    }
    closeOverflow();
    closePickers();
  };
  document.addEventListener('keydown', onKeyForChrome);
  unsubs.push(() => document.removeEventListener('keydown', onKeyForChrome));

  // Root resize: re-fit the toolbar, re-pick grid columns (Zoom-style area
  // math is aspect-sensitive), and re-hint senders about new tile sizes.
  const toolbarRo = new ResizeObserver(() => {
    layoutToolbar();
    if (!disposed && layoutMode === 'grid') sizeGrid();
    scheduleHints();
  });
  unsubs.push(() => toolbarRo.disconnect());

  // iOS Safari URL bar / keyboard: visualViewport changes without always
  // resizing the mount box — refresh chrome so the toolbar stays reachable.
  const onVisualViewport = () => {
    if (disposed) return;
    layoutToolbar();
    if (layoutMode === 'grid') sizeGrid();
    if (!overflowMenu.classList.contains('hidden')) placeOverflow();
  };
  if (typeof window !== 'undefined' && window.visualViewport) {
    window.visualViewport.addEventListener('resize', onVisualViewport);
    window.visualViewport.addEventListener('scroll', onVisualViewport);
    unsubs.push(() => {
      window.visualViewport?.removeEventListener('resize', onVisualViewport);
      window.visualViewport?.removeEventListener('scroll', onVisualViewport);
    });
  }

  // ---------- lifecycle ----------

  const dispose = (silent = false) => {
    if (disposed) return;
    disposed = true;
    clearTimeout(toastTimer);
    clearInterval(frameWatchdog);
    if (bgImageUrl) {
      URL.revokeObjectURL(bgImageUrl);
      bgImageUrl = null;
    }
    for (const tile of tiles.values()) {
      if (tile.frameHandle !== null) tile.video.cancelVideoFrameCallback(tile.frameHandle);
    }
    unsubs.forEach((u) => u());
    unsubs.length = 0;
    for (const audio of remoteAudio.values()) {
      audio.srcObject = null;
      audio.remove();
    }
    remoteAudio.clear();
    remoteStreams.clear();
    pendingMediaState.clear();
    peerMicOn.clear();
    peerQuality.clear();
    tiles.clear();
    const r = room;
    room = null;
    void r?.hangup();
    root.remove();
    info.remove();
    // Single dispatch point: the toolbar button and an external room.hangup()
    // (via the 'hangup' listener below) both funnel through dispose().
    // `silent` is only used when join itself failed — there was no call to end,
    // so onError reports it and hosts that use onHangup to return to a lobby
    // do not bounce on a permission denial.
    if (!silent) options.onHangup?.();
  };

  const actions: Record<ToolbarButton, () => void> = {
    mic: () => {
      if (!room) return;
      void (async () => {
        // enumerateDevices often lags a hot-plug — re-check before blocking.
        if (deviceMissing.mic) await refreshDeviceAvailability();
        const enabling = !room.micOn;
        // Turning off while still marked missing is a no-op; turning on always
        // attempts getUserMedia (device lists are advisory until first grant).
        if (deviceMissing.mic && !enabling) {
          showToast(labels.noMic);
          return;
        }
        await room.setMic(enabling);
        if (enabling) await refreshDeviceAvailability();
        updateToolbarLabels();
      })().catch(reportError);
    },
    cam: () => {
      if (!room) return;
      void (async () => {
        if (deviceMissing.cam) await refreshDeviceAvailability();
        const enabling = !room.camOn;
        if (deviceMissing.cam && !enabling) {
          showToast(labels.noCam);
          return;
        }
        await room.setCam(enabling);
        if (enabling) await refreshDeviceAvailability();
        updateToolbarLabels();
      })().catch(reportError);
    },
    share: () => {
      if (!room) return;
      if (shareUnsupported) {
        showToast(labels.noShare);
        return;
      }
      const enabling = !room.sharing;
      room
        .shareScreen(enabling)
        .catch((err) => {
          // Dismissing the picker is normal — don't toast "Permission denied".
          if (enabling && isSharePickerDismissed(err)) return;
          if (enabling && errorName(err) === 'NotSupportedError') {
            showToast(labels.noShare);
            return;
          }
          reportError(err);
        })
        .finally(updateToolbarLabels);
    },
    react: () => toggleReactions(),
    participants: () => {
      const opening = pane.classList.contains('hidden');
      if (opening) renderParticipants();
      showParticipants(opening);
    },
    layout: () => {
      setLayout(LAYOUTS[(LAYOUTS.indexOf(layoutMode) + 1) % LAYOUTS.length]!);
    },
    background: () => {
      if (!room) return;
      // Compositing needs camera frames — with no camera, say so like mic/cam
      // instead of spinning up a segmenter on an audio-only fallback stream.
      if (deviceMissing.cam) {
        showToast(labels.noCam);
        return;
      }
      if (effectsHeavyBlocked) {
        showToast(labels.bgUnsupported);
        return;
      }
      toggleBgPicker();
    },
    settings: () => void showSettings(),
    hangup: () => dispose(),
  };

  for (const id of toolbarBtns) {
    const text =
      id === 'mic'
        ? labels.micOn
        : id === 'cam'
          ? labels.camOn
          : id === 'share'
            ? labels.share
            : id === 'layout'
              ? layoutTip(layoutMode)
              : labels[id];
    const b = makeButton(id, text, actions[id]);
    buttons.set(id, b);
    bar.appendChild(b);
  }
  paintStaticLabels();
  layoutToolbar();
  toolbarRo.observe(root);
  // Showing the aside resizes the tiles but not the root.
  if (options.aside) toolbarRo.observe(main);

  // In-call keyboard shortcuts (Jitsi-style): M mute, V camera. Scoped to
  // the mounted root so host-page shortcuts are never hijacked, and ignored
  // while a form control has focus (typing in settings must not mute you).
  // `shortcutsOn` can be toggled later from Settings → General.
  {
    const onShortcut = (e: KeyboardEvent) => {
      if (!shortcutsOn) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t instanceof HTMLElement && t.closest('input, textarea, select, [contenteditable]')) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'm') actions.mic();
      else if (key === 'v') actions.cam();
      else return;
      // A keypress is a user gesture — count it toward audio autoplay too.
      unlockSound();
    };
    root.addEventListener('keydown', onShortcut);
    unsubs.push(() => root.removeEventListener('keydown', onShortcut));
  }

  // Wire UI events before announce so a sync `peers` roster is not missed.
  // Prefer joinOptions so remembered devices / effects / layout apply.
  void KapiRoom.join({ ...joinOptions, autoJoin: false })
    .then((r) => {
      if (disposed) {
        void r.hangup();
        return;
      }
      room = r;
      blurAmount = r.options.effects?.blurAmount ?? blurAmount;
      options.onReady?.(r);
      updateToolbarLabels();
      void refreshDeviceAvailability();
      if (r.localMedia) attachLocalStream(r.localMedia);

      unsubs.push(
        r.on('local-stream', ({ stream }) => attachLocalStream(stream)),
        r.on('peer-joined', ({ peerId, displayName, avatarUrl }) => {
          ensureTile(peerId, displayName ?? peerId, avatarUrl);
          renderParticipants();
        }),
        r.on('peer-left', ({ peerId }) => {
          removeTile(peerId);
          peerQuality.delete(peerId);
          renderParticipants();
        }),
        r.on('track', ({ peerId, track }) => attachRemoteTrack(peerId, track)),
        // Mesh → SFU: the peer's media moved to a new link. A fresh managed
        // stream makes the tile and <audio> rebind instead of keeping the
        // closed P2P tracks around.
        r.on('tracks-reset', ({ peerId }) => {
          remoteStreams.delete(peerId);
        }),
        r.on('waiting', () => waiting.classList.remove('hidden')),
        r.on('admitted', () => waiting.classList.add('hidden')),
        r.on('peer-arrived', ({ peerId, displayName }) => {
          if (options.joinNotice) {
            showToast(labels.peerJoined.replace('{name}', () => displayName?.trim() || peerId), false);
          }
        }),
        r.on('knock', ({ peerId, displayName }) => {
          if (options.knockPrompt !== false) showKnock(peerId, displayName);
        }),
        r.on('knock-end', ({ peerId }) => removeKnock(peerId)),
        r.on('limits', () => renderParticipants()),
        r.on('time-warning', ({ remainingMs }) => {
          const minutes = String(Math.max(1, Math.round(remainingMs / 60_000)));
          showToast(labels.timeWarning.replace('{minutes}', minutes), false);
        }),
        r.on('time-limit', () => {
          timeUp = true;
          ended.textContent = labels.timeUp;
          ended.classList.remove('hidden');
        }),
        r.on('room-full', ({ reason }) => {
          waiting.classList.add('hidden');
          showToast(reason === 'rejected' ? labels.rejected : labels.roomFull);
          setTimeout(() => dispose(), 2500);
        }),
        r.on('reaction', ({ emoji }) => spawnReactionFloat(emoji)),
        r.on('media-state', ({ peerId, sharing, mic, shareAudio }) => {
          applyMediaState(peerId, { sharing, mic, shareAudio });
          if (peerId === selfId) updateToolbarLabels();
        }),
        r.on('peer-meta', ({ peerId, displayName, avatarUrl }) => {
          if (peerId === selfId) {
            const tile = tiles.get(selfId);
            if (tile) {
              const name =
                displayName !== undefined
                  ? displayName.trim() || labels.you
                  : tile.label.textContent || labels.you;
              if (displayName !== undefined) tile.label.textContent = name;
              // Local setIdentity always sends a full snapshot (avatarUrl '' =
              // cleared). Never keepIfOmitted — that left stale images after clear.
              if (avatarUrl !== undefined) applyAvatar(tile, avatarUrl, name, false);
              else if (displayName !== undefined) {
                applyAvatar(tile, undefined, name, true);
              }
            }
          } else {
            const existing = tiles.get(peerId);
            const label =
              displayName !== undefined
                ? displayName.trim() || peerId
                : existing?.label.textContent?.trim() || peerId;
            ensureTile(peerId, label, avatarUrl);
          }
          renderParticipants();
        }),
        r.on('peer-state', ({ peerId, state }) => {
          const tile = tiles.get(peerId);
          if (!tile) return;
          tile.conn.dataset.state = state;
          if (connUi === 'dot') tile.conn.title = state;
        }),
        r.on('connection-quality', ({ peerId, quality }) => {
          applyConnectionQuality(peerId, quality);
        }),
        r.on('error', ({ error }) => reportError(error)),
        // External hangup (API, unload hook) also tears the UI down;
        // dispose() is the single onHangup dispatch point.
        // Out of time: leave the reason on screen for a moment first.
        r.on('hangup', () => {
          if (timeUp) setTimeout(() => dispose(), 4000);
          else dispose();
        }),
      );

      if (options.autoJoin !== false) r.announce();
    })
    .catch((err) => {
      reportError(err);
      // Join failed (e.g. permission denied) — everything above was allocated
      // synchronously, so without disposing, each retry leaks the frame
      // watchdog, document listeners, and the ResizeObserver. Silent: no call
      // ever started, so this is not a hangup.
      dispose(true);
    });

  return {
    get room() {
      return room;
    },
    get layout() {
      return layoutMode;
    },
    setLayout,
    setLabels,
    dispose,
  };
}
