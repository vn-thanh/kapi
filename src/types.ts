export type BackgroundMode = 'none' | 'blur' | 'remove' | { image: string };

export type SignalPeer = {
  peerId: string;
  displayName?: string;
  /** Optional image URL shown on the tile / roster when video is off. */
  avatarUrl?: string;
  /** SFU rooms: this peer's published tracks, so a joiner can pull at once. */
  sfu?: SfuPublication;
};

/** Which local outbound slot a published SFU track carries. */
export type SfuSource = 'audio' | 'video' | 'share-audio';

export type SfuTrackInfo = { trackName: string; kind: 'audio' | 'video'; source: SfuSource };

/** A peer's SFU session and the tracks it publishes there. */
export type SfuPublication = { sessionId: string; tracks: SfuTrackInfo[] };

/** Relay-chosen room topology: `mesh` (P2P) or `sfu` (media server). */
export type KapiTopology = 'mesh' | 'sfu';

export type SfuSessionDescription = { type: 'offer' | 'answer'; sdp: string };

/** Track object of the Cloudflare Realtime SFU HTTPS API (all fields optional there). */
export type SfuTrackObject = {
  location?: 'local' | 'remote';
  mid?: string;
  trackName?: string;
  /** Publisher session, for `remote` tracks. */
  sessionId?: string;
  simulcast?: {
    preferredRid?: string;
    priorityOrdering?: 'none' | 'asciibetical';
    ridNotAvailable?: 'none' | 'asciibetical';
  };
  errorCode?: string;
  errorDescription?: string;
};

export type SfuTracksResponse = {
  requiresImmediateRenegotiation?: boolean;
  sessionDescription?: SfuSessionDescription;
  tracks?: SfuTrackObject[];
};

/**
 * Host-provided access to a selective forwarding unit, shaped like the
 * Cloudflare Realtime SFU HTTPS API so a backend proxy can forward bodies
 * as-is. kapi never sees the SFU credentials: the host's backend holds the
 * app secret and must authorize every call (session owner, same room).
 */
export interface SfuAdapter {
  newSession(): Promise<{ sessionId: string }>;
  newTracks(
    sessionId: string,
    body: { sessionDescription?: SfuSessionDescription; tracks: SfuTrackObject[] },
  ): Promise<SfuTracksResponse>;
  renegotiate(sessionId: string, body: { sessionDescription: SfuSessionDescription }): Promise<unknown>;
  updateTracks(
    sessionId: string,
    body: { tracks: SfuTrackObject[] },
  ): Promise<SfuTracksResponse>;
  closeTracks(
    sessionId: string,
    body: { tracks: { mid: string }[]; force: boolean },
  ): Promise<unknown>;
}

/**
 * What the relay allows this call. Times are relative (ms) so a device with a
 * wrong clock still shows the right one. An omitted field keeps its current
 * value; `null` lifts that limit.
 */
export interface SignalLimits {
  /** Most people in the call, this client included. */
  maxPeople?: number | null;
  /** How long the call has been running. */
  elapsedMs?: number;
  /** Time left before the call ends. */
  remainingMs?: number | null;
}

/** `room.limits`: the call's clock (`Date.now()` based) and caps. */
export interface RoomLimits {
  /** When the call started; `null` before joining. */
  startedAt: number | null;
  /** When it ends; `null` = no time limit. */
  endsAt: number | null;
  /** Most people in the call; `null` = unknown / unlimited. */
  maxPeople: number | null;
}

export type SignalMessage =
  | {
      type: 'join';
      peerId: string;
      displayName?: string;
      avatarUrl?: string;
      /** What this client can do; `sfu` = it can follow a mesh → SFU upgrade. */
      caps?: { sfu?: boolean; /** Can answer a `knock`. */ admit?: boolean };
    }
  /** Relay → joiner: someone in the call has to let you in first. */
  | { type: 'waiting' }
  /** Relay → peers: this person waits to be let in. */
  | { type: 'knock'; peerId: string; displayName?: string; avatarUrl?: string }
  /** Relay → peers: answered by someone, or the person gave up. */
  | { type: 'knock-end'; peerId: string }
  /** Peer → relay: the answer to a `knock`. */
  | { type: 'admit'; peerId: string; allow: boolean; from?: string }
  | { type: 'leave'; peerId: string }
  | { type: 'offer'; sdp: string; to: string; from?: string }
  | { type: 'answer'; sdp: string; to: string; from?: string }
  | { type: 'ice'; candidate: RTCIceCandidateInit; to: string; from?: string }
  | { type: 'reaction'; emoji: string; from?: string }
  /** Roster snapshot for the joiner; `mode: 'sfu'` = join straight into the SFU. */
  | { type: 'peers'; peers: SignalPeer[]; mode?: KapiTopology; limits?: SignalLimits }
  /** Relay → peers: the limits changed mid-call (extended, lifted, lowered). */
  | { type: 'limits'; limits: SignalLimits }
  /**
   * Relay → peers: the room moved to the SFU (one-way; sent when the room
   * outgrows the mesh). Peers publish to the SFU, pull everyone, then drop
   * their P2P links.
   */
  | { type: 'mode'; mode: KapiTopology }
  /** Relay → joiner: not admitted (room at its cap, or `reason: 'rejected'`). */
  | { type: 'full'; reason?: string }
  /** Broadcast once published to the SFU (and on re-publish). */
  | { type: 'sfu-tracks'; peerId: string; sessionId: string; tracks: SfuTrackInfo[]; from?: string }
  /**
   * Peer → relay telemetry: this peer's mesh link runs through TURN. Relays
   * may meter it and need not forward it; receivers ignore it.
   */
  | { type: 'path'; relay: boolean; from?: string }
  /**
   * Live identity update after join — displayName / avatarUrl. Relays that
   * drop unknown types only lose the roster refresh; media is unaffected.
   */
  | {
      type: 'peer-meta';
      peerId: string;
      displayName?: string;
      avatarUrl?: string;
      to?: string;
      from?: string;
    }
  /**
   * Broadcast when a peer's mic / camera / screen-share toggles (and sent
   * targeted with `to` to late joiners). Relays that only switch over the
   * documented types may drop it — media itself is unaffected; remote UIs
   * just lose mute chips and share-stage placement. `sharing` stays required
   * so older receivers keep parsing; `mic` / `cam` / `shareAudio` are optional
   * (`true` = on).
   */
  | {
      type: 'media-state';
      peerId: string;
      sharing: boolean;
      mic?: boolean;
      cam?: boolean;
      /** True when the current screen share includes tab/system audio. */
      shareAudio?: boolean;
      to?: string;
      from?: string;
    }
  /**
   * Receiver → sender hint: how large the sender's video renders on the
   * receiver's screen, in device px (Jitsi-style receiver constraint, mesh
   * flavor — applied per connection). Lets the sender stop encoding
   * resolution nobody sees. Cosmetic: relays that drop it only lose the
   * optimization, media is unaffected. Older receivers ignore it.
   */
  | { type: 'video-hint'; to: string; width: number; height: number; from?: string };

export interface SignalAdapter {
  send(msg: SignalMessage): void;
  onMessage(fn: (msg: SignalMessage) => void): () => void;
}

export type ToolbarButton =
  | 'mic'
  | 'cam'
  | 'share'
  | 'react'
  | 'participants'
  | 'layout'
  | 'background'
  | 'settings'
  | 'hangup';

/** Tile arrangement of the built-in UI. `'grid'` tiles everyone equally;
 *  `'spotlight'` gives one featured tile the stage with a bottom filmstrip;
 *  `'sidebar'` puts the filmstrip in a right-hand column instead. */
export type KapiLayout = 'grid' | 'spotlight' | 'sidebar';

/**
 * When to call `getUserMedia` for kinds allowed by `media.audio` / `media.video`.
 * - `'join'` — acquire on join for kinds that may be needed, then apply
 *   `startMic` via `track.enabled`. Camera off uses `replaceTrack(null)` and
 *   stops the camera track (LED off); turning the camera on re-acquires.
 * - `'on-enable'` — only acquire kinds that start on; acquire the rest when
 *   `setMic(true)` / `setCam(true)`. Best privacy (no LED until the user
 *   turns the camera on). Hosts that run a pre-join preview should pass
 *   their lobby toggles as `startMic` / `startCam` and usually keep `'join'`.
 */
export type KapiMediaAcquire = 'join' | 'on-enable';

export interface KapiMediaOptions {
  audio?: boolean | MediaTrackConstraints;
  video?: boolean | MediaTrackConstraints;
  /**
   * Initial microphone on/off after joining. Default `false` (privacy-friendly;
   * unmute when ready — Discord / Meet lobby pattern).
   */
  startMic?: boolean;
  /**
   * Initial camera on/off after joining. Default `false`.
   */
  startCam?: boolean;
  /** Device acquisition policy. Default `'join'`. */
  acquire?: KapiMediaAcquire;
}

/** Per-peer link quality for UI signal bars (Zoom/Meet-style). */
export type ConnectionQuality = 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';

/** Override packet-loss / RTT cutoffs used by the quality scorer. */
export interface KapiConnectionQualityThresholds {
  /** Max fraction of lost packets for `'excellent'` (default `0.02`). */
  excellentLoss?: number;
  /** Max fraction of lost packets for `'good'` (default `0.08`). */
  goodLoss?: number;
  /** Max RTT in seconds for `'excellent'` (default `0.15`). */
  excellentRtt?: number;
  /** Max RTT in seconds for `'good'` (default `0.4`). */
  goodRtt?: number;
}

export interface KapiConnectionQualityOptions {
  /** Sample peer links and emit `connection-quality`. Default `true`. */
  enabled?: boolean;
  /** Sampling interval in ms. Default `3000`. */
  intervalMs?: number;
  thresholds?: KapiConnectionQualityThresholds;
}

/** How the built-in UI renders link quality. */
export type KapiConnectionQualityUi = 'bars' | 'dot' | 'off';

export interface KapiEffectsOptions {
  background?: BackgroundMode;
  /** CDN or local URL for MediaPipe selfie segmenter model */
  modelUrl?: string;
  blurAmount?: number;
}

/** Proactive device / network capture presets (see `deviceAdaptation`). */
export type DeviceTier = 'low' | 'medium' | 'high';

export interface KapiDeviceAdaptationOptions {
  /** Default true. Set false for the static 720p-ideal capture ceiling. */
  enabled?: boolean;
  /** Force a tier; `'auto'` (default) scores from Navigator hints. */
  tier?: DeviceTier | 'auto';
}

export interface KapiRoomOptions {
  roomId: string;
  peerId: string;
  displayName?: string;
  /** Image URL for this peer's avatar (tile + roster when video is off).
   *  Relayed via `join` / `peers`; hosts should use HTTPS (or same-origin)
   *  URLs that peers can fetch without CORS issues. */
  avatarUrl?: string;
  signal: SignalAdapter;
  iceServers?: RTCIceServer[];
  maxPeers?: number;
  media?: KapiMediaOptions;
  effects?: KapiEffectsOptions;
  /** Prefer lower peerId as polite peer (perfect negotiation). Default true. */
  polite?: boolean;
  /** Max video bitrate bps applied when a sender exists. With `adaptive`
   *  on (the default), acts as a hard cap over the adaptive rung bitrate. */
  maxBitrate?: number;
  /**
   * Automatic per-connection video quality (default true) — Zoom/Jitsi-style:
   * steps resolution / bitrate / framerate down while the link reports
   * bandwidth/CPU limitation, back up when it recovers, never exceeds the
   * resolution each receiver actually renders (`video-hint`), and keeps
   * screen shares at full resolution with low fps. Set false to disable the
   * stat/hint engine and only honor `maxBitrate`.
   */
  adaptive?: boolean;
  /**
   * Proactive capture / effect presets from device + network hints (default
   * on). Picks 720p / 540p / 360p capture ceilings, starting adaptive rungs,
   * effect fps, and a soft `maxBitrate` on weak links *before* the first
   * frame. Complements `adaptive` (reactive encoder). Pass `false` for the
   * static 720p-ideal ceiling; or `{ tier: 'low' | 'medium' | 'high' }` to
   * force a preset.
   */
  deviceAdaptation?: boolean | KapiDeviceAdaptationOptions;
  /**
   * Per-peer connection quality for signal bars (default on). Pass `false` to
   * disable, or an object to tune interval / loss-RTT thresholds. Emits
   * `connection-quality` for headless UIs; the built-in UI also listens unless
   * `connectionQualityUi: 'off'`.
   */
  connectionQuality?: boolean | KapiConnectionQualityOptions;
  /** Preferred video codec mime, e.g. video/VP8 */
  videoCodec?: string;
  autoJoin?: boolean;
  /**
   * Send `leave` (hangup) when the page unloads — F5, tab close, navigation.
   * Without this, remote peers only notice the departure after ICE timeouts
   * (~15–30s) and keep showing a frozen tile. Default true.
   *
   * Note: `SignalAdapter.send` must be synchronous-safe during unload
   * (BroadcastChannel postMessage, WebSocket send, or fetch with
   * `keepalive: true`/sendBeacon for HTTP).
   */
  leaveOnUnload?: boolean;
  /**
   * Media server for rooms that outgrow the mesh. With it, `join` advertises
   * `caps.sfu` and the room follows the relay's `mode: 'sfu'` (publish once,
   * pull everyone, simulcast). Without it the room is mesh-only.
   */
  sfu?: SfuAdapter;
  /**
   * Hang up after being alone in the room this long (ms) — a forgotten call
   * stops holding devices (and SFU egress). Fires `alone-timeout` first.
   * Default off.
   */
  aloneTimeoutMs?: number;
  /**
   * End the call this long (ms) after it started. Fires `time-limit`, then hangs
   * up. The relay's `limits` win over it; without them each client counts from
   * its own join. Default off.
   */
  timeLimitMs?: number;
  /** Time left (ms) at which `time-warning` fires. Default 5 min and 1 min; `[]` = never. */
  timeWarningsMs?: number[];
}

export type RoomEventMap = {
  'peer-joined': { peerId: string; displayName?: string; avatarUrl?: string };
  /** Someone joined after us (unlike `peer-joined`, not for people already here). */
  'peer-arrived': { peerId: string; displayName?: string };
  'peer-left': { peerId: string };
  /** The relay holds this join until someone in the call accepts it. */
  waiting: undefined;
  /** The relay let us in (first roster received). */
  admitted: undefined;
  /** Someone asks to join: answer with `room.answerKnock(peerId, allow)`. */
  knock: { peerId: string; displayName?: string; avatarUrl?: string };
  /** That request is settled: answered by anyone here, or withdrawn. */
  'knock-end': { peerId: string };
  /**
   * A peer's displayName / avatarUrl changed after join (local `setIdentity`
   * or remote `peer-meta` signal).
   */
  'peer-meta': { peerId: string; displayName?: string; avatarUrl?: string };
  track: { peerId: string; track: MediaStreamTrack; streams: readonly MediaStream[] };
  /** RTCPeerConnection state per remote peer — drive UI connection badges. */
  'peer-state': { peerId: string; state: RTCPeerConnectionState };
  /**
   * Coarse link quality for a remote peer (inbound loss + RTT). Fires on a
   * timer while `connectionQuality` is enabled; also jumps to `'lost'` when
   * `peer-state` becomes disconnected/failed/closed.
   */
  'connection-quality': { peerId: string; quality: ConnectionQuality };
  'local-stream': { stream: MediaStream };
  /** An emoji reaction — fired for remote arrivals AND for the local one
   *  triggered by `sendReaction` (single stream for UI consumers). */
  reaction: { peerId: string; emoji: string };
  /** Mic / camera / screen-share state changed — fired locally by
   *  `setMic` / `setCam` / `shareScreen` and for remote peers via the
   *  `media-state` signal message. `mic` / `cam` / `shareAudio` may be
   *  omitted by older senders (`true` = on). */
  'media-state': {
    peerId: string;
    sharing: boolean;
    mic?: boolean;
    cam?: boolean;
    shareAudio?: boolean;
  };
  error: { error: Error };
  hangup: undefined;
  /** The relay refused this join: room at its cap, or `reason: 'rejected'`. The room stays empty. */
  'room-full': { reason?: string };
  /** The room switched topology (mesh → SFU). */
  mode: { mode: KapiTopology };
  /**
   * Drop every track previously delivered for this peer: its media now comes
   * over a new transport (mesh → SFU). `track` events for the new tracks
   * follow immediately.
   */
  'tracks-reset': { peerId: string };
  /** Nobody else was in the room for `aloneTimeoutMs`; the room hangs up next. */
  'alone-timeout': undefined;
  /** The call's clock or caps are known or changed (also in `room.limits`). */
  limits: RoomLimits;
  /** The call ends in `remainingMs` (see `timeWarningsMs`). */
  'time-warning': { remainingMs: number };
  /** The call reached its time limit; the room hangs up next. */
  'time-limit': undefined;
  /**
   * The SFU link is unusable (session could not start, or its connection
   * failed): this peer no longer sends or receives SFU media. Hosts should
   * rejoin with a fresh room.
   */
  'sfu-failed': { error: Error };
};

export type RoomEvent = keyof RoomEventMap;

/**
 * Any CSS colour, including `var(--your-token)`: with tokens the call follows a
 * light/dark switch of the host page on its own.
 */
export interface KapiUiTheme {
  bg?: string;
  fg?: string;
  accent?: string;
  danger?: string;
  tileBg?: string;
  toolbarBg?: string;
  /** Side panels, menus, notices and (docked) name chips. */
  panelBg?: string;
}

export interface KapiUiLabels {
  micOn?: string;
  micOff?: string;
  /** Tooltip for the mic button when no audioinput device exists. */
  noMic?: string;
  camOn?: string;
  camOff?: string;
  /** Tooltip for the cam button when no videoinput device exists. */
  noCam?: string;
  share?: string;
  stopShare?: string;
  /** Tooltip when `getDisplayMedia` is unavailable (e.g. many mobile browsers). */
  noShare?: string;
  /** Screen share that includes tab/system audio (toolbar tooltip suffix). */
  shareWithAudio?: string;
  /** Toast when getUserMedia / getDisplayMedia is denied by the user or policy. */
  permissionDenied?: string;
  react?: string;
  participants?: string;
  background?: string;
  /** Background-picker mode buttons (none / blur / remove). */
  bgNone?: string;
  bgBlur?: string;
  bgRemove?: string;
  /** "Pick an image file" button in the background picker. */
  bgImage?: string;
  /** "Background effects unavailable on this device" (low deviceAdaptation tier). */
  bgUnsupported?: string;
  settings?: string;
  hangup?: string;
  /** Overflow ("⋯") button that holds toolbar controls that don't fit. */
  more?: string;
  /** Toolbar view-cycle button tooltip (legacy static text — kept when the
   *  host sets it while leaving the per-view labels untouched). */
  layout?: string;
  /** Layout-button tooltips per current view — the tooltip tracks the view
   *  the button switched to instead of staying stuck on the initial one. */
  layoutGrid?: string;
  layoutSpotlight?: string;
  layoutSidebar?: string;
  /** Click-to-pin tile tooltip (pinned tiles win the spotlight/sidebar stage). */
  pin?: string;
  /** Tooltip of an already-pinned tile. */
  unpin?: string;
  /** Settings-panel select titles. */
  microphone?: string;
  camera?: string;
  /** Audio-output (speaker) select title. */
  speaker?: string;
  /** Empty speaker list / unsupported sink. */
  noSpeaker?: string;
  /** Hint when `setSinkId` is unavailable. */
  speakerUnsupported?: string;
  /** Settings dialog tabs. */
  settingsAudio?: string;
  settingsVideo?: string;
  settingsEffects?: string;
  settingsGeneral?: string;
  /** Close button aria-label in the settings dialog. */
  settingsClose?: string;
  /** Video fit control (contain vs cover). */
  videoFit?: string;
  videoFitContain?: string;
  videoFitCover?: string;
  /** Mirror local camera preview toggle. */
  mirrorVideo?: string;
  /** Audio processing toggles (Settings → Audio). */
  noiseSuppression?: string;
  echoCancellation?: string;
  autoGainControl?: string;
  /** Blur strength slider. */
  blurAmount?: string;
  /** Default layout control in General. */
  defaultLayout?: string;
  layoutGridShort?: string;
  layoutSpotlightShort?: string;
  layoutSidebarShort?: string;
  /** Keyboard shortcuts toggle. */
  shortcutsToggle?: string;
  shortcutsHint?: string;
  /** Aria label for the muted-mic chip (tile + participant roster). */
  muted?: string;
  you?: string;
  enableSound?: string;
  /** Tooltip / roster label for excellent link quality. */
  connectionExcellent?: string;
  connectionGood?: string;
  connectionPoor?: string;
  connectionLost?: string;
  connectionUnknown?: string;
  /** Toast when the relay refuses the join (room at its cap). */
  roomFull?: string;
  /** Toast when someone joins (`joinNotice`); `{name}` is replaced. */
  peerJoined?: string;
  /** Request card; `{name}` is replaced. */
  knock?: string;
  accept?: string;
  reject?: string;
  /** Shown to the person waiting to be let in. */
  waiting?: string;
  /** Toast when the request was turned down. */
  rejected?: string;
  /** Toast before the time limit; `{minutes}` is replaced. */
  timeWarning?: string;
  /** Shown over the call when its time is up. */
  timeUp?: string;
}

export interface KapiMountOptions extends KapiRoomOptions {
  toolbar?: ToolbarButton[];
  /** Toast when someone joins after you. Default `false`. */
  joinNotice?: boolean;
  /**
   * Google Meet-style readout in the top corner: call time (`12:34`, or
   * `12:34 / 60:00` with a time limit) and people (`3`, or `3/25` with a cap).
   * `true` = both. Default `false`.
   */
  callInfo?:
    | boolean
    | {
        time?: boolean;
        people?: boolean;
        /** Put the readout in this element (your own header) instead of over the video. */
        target?: HTMLElement;
      };
  /**
   * `'floating'` (default): round icon buttons in a pill over the call.
   * `'docked'`: flat look for a call that is part of an app: full-width bar with
   * a text under each icon, name chips with the mic state, the host's font.
   */
  variant?: 'floating' | 'docked';
  /**
   * Your own element next to the tiles, above the toolbar (e.g. a chat panel).
   * Show and hide it yourself; kapi resizes the tiles.
   */
  aside?: HTMLElement;
  /** Tile and avatar colours of a person without video (e.g. your app's avatar colours). */
  tileColor?: (displayName: string) => { bg: string; fg: string } | undefined;
  /**
   * Accept / Reject card when someone asks to join. Default `true`; only shows
   * when the relay asks (see docs/SIGNALING.md "Approving joins"). `false` =
   * handle the room's `knock` event yourself.
   */
  knockPrompt?: boolean;
  theme?: KapiUiTheme;
  labels?: KapiUiLabels;
  /** Initial tile layout (default `'grid'`). Switchable at runtime via the
   *  `layout` toolbar button or `handle.setLayout()`. */
  layout?: KapiLayout;
  /**
   * How camera video fits inside its tile. `'contain'` (default) always shows
   * the full frame at its true aspect ratio; `'cover'` fills the tile and
   * crops overflow (pre-0.2 behavior). Screen shares always use `contain` —
   * cropped screen content is unreadable.
   */
  videoFit?: 'contain' | 'cover';
  /**
   * Mirror the local camera preview horizontally (Zoom/Meet default). Does not
   * flip screen shares or remote tiles. Default `true`. Remembered in
   * preferences when enabled; host value wins when set.
   */
  mirror?: boolean;
  /**
   * Built-in UI connection indicator. Default `'bars'` when room
   * `connectionQuality` is on, else `'dot'` (legacy PC-state only).
   * `'off'` hides the indicator entirely.
   */
  connectionQualityUi?: KapiConnectionQualityUi;
  /**
   * In-call keyboard shortcuts, Jitsi-style: `M` toggles the mic, `V` toggles
   * the camera. Listened for inside the mounted UI only (host-page keys are
   * never hijacked) and ignored while an input/select has focus.
   * Default true.
   */
  shortcuts?: boolean;
  /**
   * Emoji choices shown in the reaction picker (default: the classic 8 —
   * 👍 ❤️ 😂 😮 😢 🎉 👏 👎). Entries are trimmed; empties and entries over
   * 24 chars are dropped (matching `sendReaction`'s on-wire cap) and the
   * picker shows at most 16.
   */
  reactions?: string[];
  /**
   * Remember devices, layout, background mode, video fit, mirror, shortcuts,
   * and mic processing toggles in `localStorage` (Zoom/Meet style). Explicit
   * host options still win when set. Pass `{ enabled: false }` to keep the
   * tabbed Settings UI without persistence.
   */
  preferences?: import('./preferences/types').KapiPreferencesOptions;
  onHangup?: () => void;
  /** The layout changed, from the toolbar, Settings or `handle.setLayout()`. */
  onLayoutChange?: (layout: KapiLayout) => void;
  onReady?: (room: import('./core/room').KapiRoom) => void;
  onError?: (error: Error) => void;
}

export interface KapiMountHandle {
  room: import('./core/room').KapiRoom | null;
  /** Current tile layout. */
  readonly layout: KapiLayout;
  /** Switch the tile layout at runtime. */
  setLayout: (layout: KapiLayout) => void;
  /** Change texts during the call, e.g. when the user switches language. */
  setLabels: (labels: KapiUiLabels) => void;
  dispose: () => void;
}
