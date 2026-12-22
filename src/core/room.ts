import { resolveRoomOptions } from '../options';
import type {
  BackgroundMode,
  ConnectionQuality,
  KapiRoomOptions,
  KapiTopology,
  RoomEvent,
  RoomEventMap,
  SfuPublication,
  SfuSource,
  SfuTrackInfo,
  RoomLimits,
  SignalLimits,
  SignalMessage,
  SignalPeer,
} from '../types';
import { BackgroundProcessor } from '../effects/background';
import { deviceIdFromConstraint } from '../preferences/storage';
import { getDisplayStream, getLocalStream } from './media';
import { KapiPeer } from './peer';
import { ridForSize, SfuTransport } from './sfu';

type Handler<E extends RoomEvent> = (payload: RoomEventMap[E]) => void;

/** Max wait for a peer's SFU media before its P2P link is dropped anyway. */
const SFU_SWAP_TIMEOUT_MS = 5000;
const SFU_SOURCES: readonly SfuSource[] = ['audio', 'video', 'share-audio'];

/** Relays are untrusted input: accept only well-formed publications. */
function asPublication(value: unknown): SfuPublication | null {
  const v = value as { sessionId?: unknown; tracks?: unknown } | null;
  if (!v || typeof v.sessionId !== 'string' || !v.sessionId || !Array.isArray(v.tracks)) return null;
  const tracks = (v.tracks as Partial<SfuTrackInfo>[]).filter(
    (t): t is SfuTrackInfo =>
      !!t &&
      typeof t.trackName === 'string' &&
      (t.kind === 'audio' || t.kind === 'video') &&
      SFU_SOURCES.includes(t.source as SfuSource),
  );
  return { sessionId: v.sessionId, tracks };
}

export class KapiRoom {
  readonly options: ReturnType<typeof resolveRoomOptions>;
  private localStream: MediaStream | null = null;
  private rawCameraStream: MediaStream | null = null;
  private screenStream: MediaStream | null = null;
  private readonly peers = new Map<string, KapiPeer>();
  private readonly peerMeta = new Map<string, SignalPeer>();
  private readonly listeners = new Map<RoomEvent, Set<Handler<RoomEvent>>>();
  private unsubSignal: (() => void) | null = null;
  private background: BackgroundProcessor | null = null;
  private currentBackground: BackgroundMode = 'none';
  /** Monotonic token so a slow background start can't clobber a newer one. */
  private backgroundSeq = 0;
  private closed = false;
  private micEnabled = false;
  private camEnabled = false;
  /** Last `switchDevice` picks — reused when cam/mic is re-acquired after stop. */
  private preferredAudioDeviceId: string | undefined;
  private preferredVideoDeviceId: string | undefined;
  /** Serialize signal handling so ICE cannot race ahead of offer/answer. */
  private signalChain: Promise<void> = Promise.resolve();
  /** Negotiations skipped while a peer was mid-offer — flushed on `stable`. */
  private readonly pendingNegotiation = new Map<string, { iceRestart?: boolean }>();
  private readonly restartAttempts = new Map<string, number>();
  private readonly restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Adaptive quality ticker (3s) — null when `adaptive: false`. */
  private qualityTimer: ReturnType<typeof setInterval> | null = null;
  /** Connection-quality ticker — null when sampling is disabled. */
  private connectionQualityTimer: ReturnType<typeof setInterval> | null = null;
  /** Last emitted quality per peer — avoid redundant UI events. */
  private readonly lastConnectionQuality = new Map<string, ConnectionQuality>();
  /** Bound once so start/hangup can add/remove the same unload listener. */
  private readonly onPageUnload = () => {
    // hangup()'s body is fully synchronous, so the `leave` message is queued
    // before the unload completes (fetch keepalive / BroadcastChannel /
    // WebSocket all flush from a pagehide handler).
    void this.hangup();
  };
  /** Transient drops (Wi-Fi roam, slow TURN) get this many ICE-restart tries
   *  before the link is torn down. */
  private static readonly MAX_ICE_RESTARTS = 3;
  /** Relay-chosen topology. `sfu` is one-way: the room never returns to mesh. */
  private topology: KapiTopology = 'mesh';
  private sfu: SfuTransport | null = null;
  private sfuReady: Promise<void> | null = null;
  /** Remote peers' SFU publications (from `sfu-tracks` / `peers`). */
  private readonly sfuPublications = new Map<string, SfuPublication>();
  /** Peers present over the SFU (no P2P link). */
  private readonly sfuPeers = new Set<string>();
  /** Peers whose delivered tracks already come from the SFU. */
  private readonly sfuDelivered = new Set<string>();
  /**
   * SFU tracks held until the P2P link they replace can be dropped. `ready`:
   * media is flowing (unmuted) or the wait timed out; the swap still waits
   * for the SFU connection itself.
   */
  private readonly pendingSfuTracks = new Map<
    string,
    { tracks: MediaStreamTrack[]; timer: ReturnType<typeof setTimeout>; ready: boolean }
  >();
  /** Last outbound video handed to peers (camera, effect canvas or screen). */
  private outboundVideo: MediaStreamTrack | null | undefined = undefined;
  private relayReported = false;
  private aloneTimer: ReturnType<typeof setTimeout> | null = null;
  private callLimits: RoomLimits = { startedAt: null, endsAt: null, maxPeople: null };
  private limitTimer: ReturnType<typeof setTimeout> | null = null;
  /** The relay set the end time (or lifted it): `timeLimitMs` no longer counts. */
  private relayTimed = false;

  private constructor(opts: KapiRoomOptions) {
    this.options = resolveRoomOptions(opts);
    // Seed preferred devices from constraints so re-acquire after stop
    // (setCam/setMic) remembers the user's last pick across a session —
    // and across reloads when the host/UI injects saved deviceIds.
    this.preferredAudioDeviceId = deviceIdFromConstraint(this.options.media?.audio);
    this.preferredVideoDeviceId = deviceIdFromConstraint(this.options.media?.video);
  }

  static async join(opts: KapiRoomOptions): Promise<KapiRoom> {
    const room = new KapiRoom(opts);
    await room.start();
    return room;
  }

  get peerId() {
    return this.options.peerId;
  }

  get localMedia(): MediaStream | null {
    return this.localStream;
  }

  /** Resolved device-tier preset (capture / rungs / effect fps). */
  get deviceAdaptation() {
    return this.options.deviceAdaptationResolved;
  }

  get participants(): SignalPeer[] {
    return [
      {
        peerId: this.options.peerId,
        displayName: this.options.displayName,
        avatarUrl: this.options.avatarUrl,
      },
      ...this.peerMeta.values(),
    ];
  }

  on<E extends RoomEvent>(event: E, handler: Handler<E>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(handler as Handler<RoomEvent>);
    return () => this.listeners.get(event)?.delete(handler as Handler<RoomEvent>);
  }

  /**
   * The signal adapter is host code at a trust boundary. Routing every send
   * through here means a throwing send() (socket already closed, HTTP hiccup)
   * surfaces as a recoverable 'error' event instead of wedging negotiation —
   * and, critically, can never abort hangup() mid-teardown and leak tracks.
   */
  private signalSend(msg: SignalMessage) {
    try {
      this.options.signal.send(msg);
    } catch (err) {
      this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  private emit<E extends RoomEvent>(event: E, payload: RoomEventMap[E]) {
    // Snapshot: a handler that unsubscribes itself must not skip the next one.
    const handlers = this.listeners.get(event);
    if (!handlers) return;
    for (const fn of [...handlers]) {
      try {
        (fn as Handler<E>)(payload);
      } catch (err) {
        console.error('[kapi] listener error', err);
      }
    }
  }

  private async start() {
    // F5 / tab close / navigation: notify the room immediately instead of
    // leaving remote peers to discover the drop via slow ICE timeouts.
    // Not `beforeunload`: it fires before the user answers a host's "Leave
    // site?" prompt, so choosing to stay would still end the call.
    if (this.options.leaveOnUnload && typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.onPageUnload);
    }

    this.unsubSignal = this.options.signal.onMessage((msg) => {
      this.signalChain = this.signalChain
        .then(() => this.onSignal(msg))
        .catch((err) => {
          this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
        });
    });

    try {
      const media = this.options.media!;
      this.micEnabled = media.startMic ?? false;
      this.camEnabled = media.startCam ?? false;
      const acquire = media.acquire ?? 'join';
      // Resolve what to ask getUserMedia for on join. `on-enable` skips kinds
      // that start off so the camera LED stays dark until the user turns it on.
      const audioConstraint: boolean | MediaTrackConstraints =
        media.audio === false
          ? false
          : acquire === 'on-enable' && !this.micEnabled
            ? false
            : media.audio === undefined || media.audio === true
              ? true
              : media.audio;
      // Camera off never keeps a live track (LED / black frames). Skip
      // getUserMedia for video until setCam(true), even with acquire:'join'.
      const videoConstraint: boolean | MediaTrackConstraints =
        media.video === false || !this.camEnabled
          ? false
          : typeof media.video === 'object'
            ? media.video
            : this.options.deviceAdaptationResolved.preset.video;

      this.rawCameraStream = await getLocalStream({
        audio: audioConstraint,
        video: videoConstraint,
      });
      this.localStream = this.rawCameraStream;
      this.applyMicState();
      // Belt-and-suspenders if a host somehow supplied a live video track.
      if (!this.camEnabled) {
        await this.unpublishCameraVideo();
      }

      const bg = this.options.effects?.background ?? 'none';
      this.currentBackground = bg === undefined ? 'none' : bg;
      if (
        this.camEnabled &&
        bg !== 'none' &&
        this.rawCameraStream.getVideoTracks().length > 0
      ) {
        // A broken effect (offline CDN, dead model URL) must not block joining.
        try {
          await this.setBackground(bg);
        } catch (err) {
          console.warn('[kapi] background effect unavailable, continuing without it', err);
          this.currentBackground = 'none';
        }
      }

      this.emit('local-stream', { stream: this.localStream });
    } catch (err) {
      // join() is about to reject — nothing else will, so tear down what
      // start() wired up (unload listeners, signal subscription, tracks).
      if (this.options.leaveOnUnload && typeof window !== 'undefined') {
        window.removeEventListener('pagehide', this.onPageUnload);
        }
      this.unsubSignal?.();
      this.unsubSignal = null;
      this.closed = true;
      this.rawCameraStream?.getTracks().forEach((t) => t.stop());
      this.rawCameraStream = null;
      this.localStream = null;
      throw err;
    }

    // Defer announce so callers can attach listeners after `await KapiRoom.join()`
    // (or mount's `.then`) before `peers` arrives — otherwise peer-joined is missed
    // when signaling delivers the roster synchronously.
    if (this.options.autoJoin) {
      setTimeout(() => {
        if (this.closed) return;
        this.announce();
      }, 0);
    }

    // Adaptive quality: each link steps its video encoding down on sustained
    // bandwidth/CPU limitation and back up when the pressure clears.
    if (this.options.adaptive) {
      this.qualityTimer = setInterval(() => {
        for (const peer of this.peers.values()) void peer.sampleVideoQuality();
      }, 3000);
    }

    const cq = this.options.connectionQualityResolved;
    if (cq.enabled) {
      this.connectionQualityTimer = setInterval(() => {
        void this.sampleAllConnectionQuality();
      }, cq.intervalMs);
    }
  }

  /** Send room join (roster / presence). Safe to call once after wiring events. */
  announce() {
    if (this.closed) return;
    this.signalSend({
      type: 'join',
      peerId: this.options.peerId,
      displayName: this.options.displayName,
      avatarUrl: this.options.avatarUrl,
      caps: { ...(this.options.sfu ? { sfu: true } : {}), admit: true },
    });
    this.syncAloneTimer();
    this.applyLimits();
  }

  /** The call's clock and caps, as the relay (or `timeLimitMs`) set them. */
  get limits(): RoomLimits {
    return { ...this.callLimits };
  }

  /** Merge what the relay sent; without a relay clock the call starts now. */
  private applyLimits(raw?: SignalLimits) {
    if (this.closed) return;
    const now = Date.now();
    const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    const l = this.callLimits;
    if (valid(raw?.elapsedMs)) l.startedAt = now - raw.elapsedMs;
    l.startedAt ??= now;
    if (raw?.remainingMs === null) l.endsAt = null;
    else if (valid(raw?.remainingMs)) l.endsAt = now + raw.remainingMs;
    else if (!this.relayTimed && this.options.timeLimitMs) {
      l.endsAt = l.startedAt + this.options.timeLimitMs;
    }
    if (raw?.remainingMs !== undefined) this.relayTimed = true;
    if (raw?.maxPeople === null) l.maxPeople = null;
    else if (valid(raw?.maxPeople)) l.maxPeople = raw.maxPeople;
    this.emit('limits', this.limits);
    this.armLimitTimer();
  }

  /** Sleep until the next warning, or the end. */
  private armLimitTimer() {
    if (this.limitTimer !== null) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    const { endsAt } = this.callLimits;
    if (endsAt === null || this.closed) return;
    const left = endsAt - Date.now();
    const next = Math.max(0, ...(this.options.timeWarningsMs ?? []).filter((w) => w > 0 && w < left));
    // Browsers fire a longer timeout at once (32-bit): wake up and look again.
    const wait = Math.min(Math.max(0, left - next), 2 ** 31 - 1);
    this.limitTimer = setTimeout(() => {
      this.limitTimer = null;
      if (this.closed) return;
      const remainingMs = endsAt - Date.now();
      if (remainingMs <= 0) {
        this.emit('time-limit', undefined);
        void this.hangup();
        return;
      }
      // A laptop waking up past a warning still gets it, with the real time left.
      if (next > 0 && remainingMs <= next) this.emit('time-warning', { remainingMs });
      this.armLimitTimer();
    }, wait);
  }

  /**
   * Answer a `knock`: let that person in or turn them away. The relay enforces
   * it and tells everyone with `knock-end`.
   */
  answerKnock(peerId: string, allow: boolean) {
    if (this.closed) return;
    this.signalSend({ type: 'admit', peerId, allow, from: this.options.peerId });
  }

  /** Current topology chosen by the relay (`mesh` until it says otherwise). */
  get mode(): KapiTopology {
    return this.topology;
  }

  private isPoliteToward(remoteId: string): boolean {
    if (!this.options.polite) return false;
    return this.options.peerId < remoteId;
  }

  private mergePeerMeta(
    remoteId: string,
    meta?: Pick<SignalPeer, 'displayName' | 'avatarUrl'> & { avatarUrl?: string },
  ): SignalPeer {
    const prev = this.peerMeta.get(remoteId);
    // Relays are untrusted input, so coerce instead of trusting the types: a
    // single non-string avatarUrl used to throw out of the `peers` loop and
    // skip every remaining peer in the roster — and those peers never connect,
    // because existing peers treat `join` as presence only.
    const next: SignalPeer = {
      peerId: remoteId,
      displayName:
        typeof meta?.displayName === 'string' ? meta.displayName : prev?.displayName,
      avatarUrl:
        meta && 'avatarUrl' in meta
          ? typeof meta.avatarUrl === 'string'
            ? meta.avatarUrl.trim() || undefined
            : prev?.avatarUrl
          : prev?.avatarUrl,
    };
    this.peerMeta.set(remoteId, next);
    return next;
  }

  private async ensurePeer(
    remoteId: string,
    meta?: Pick<SignalPeer, 'displayName' | 'avatarUrl'>,
  ): Promise<KapiPeer | null> {
    if (remoteId === this.options.peerId || this.closed) return null;
    // SFU room: new peers are presence only — media comes over the SFU link.
    if (this.topology === 'sfu' && !this.peers.has(remoteId)) {
      this.ensureSfuPeer(remoteId, meta);
      return null;
    }
    let peer = this.peers.get(remoteId);
    if (peer) {
      if (meta && (meta.displayName !== undefined || meta.avatarUrl !== undefined)) {
        this.mergePeerMeta(remoteId, meta);
      }
      return peer;
    }

    if (this.peers.size >= (this.options.maxPeers ?? 6)) {
      this.emit('error', {
        error: new Error(`maxPeers (${this.options.maxPeers}) reached`),
      });
      return null;
    }

    peer = new KapiPeer(remoteId, this.options.iceServers!, this.isPoliteToward(remoteId), {
      onIce: (candidate) =>
        this.signalSend({
          type: 'ice',
          candidate,
          to: remoteId,
          from: this.options.peerId,
        }),
      onTrack: (track, streams) =>
        this.emit('track', { peerId: remoteId, track, streams }),
      onConnectionState: (state) => {
        this.emit('peer-state', { peerId: remoteId, state });
        // SFU room: the other side dropped this link after its own swap (or it
        // broke) — the peer lives on over the SFU. Restarting would send offers
        // nobody answers, and removing it would drop its SFU media too.
        if (this.topology === 'sfu' && (state === 'failed' || state === 'closed')) {
          this.abandonP2P(remoteId);
          return;
        }
        if (state === 'disconnected' || state === 'failed' || state === 'closed') {
          this.emitConnectionQuality(remoteId, 'lost');
        } else if (state === 'connected') {
          // Fresh connected — sample ASAP instead of waiting for the tick.
          void this.samplePeerConnectionQuality(remoteId);
          if (peer) void this.reportPath(peer);
        }
        if (state === 'connected') {
          this.restartAttempts.delete(remoteId);
          this.clearRestartTimer(remoteId);
        } else if (state === 'disconnected' && this.topology !== 'sfu') {
          // Often transient — wait briefly, restart ICE if it does not recover.
          this.clearRestartTimer(remoteId);
          const timer = setTimeout(() => {
            this.restartTimers.delete(remoteId);
            const cur = this.peers.get(remoteId);
            if (
              cur &&
              (cur.pc.connectionState === 'disconnected' ||
                cur.pc.connectionState === 'failed')
            ) {
              void this.restartIce(remoteId);
            }
          }, 2500);
          this.restartTimers.set(remoteId, timer);
        } else if (state === 'failed') {
          // Do not tear down on first failure — previously a single hiccup
          // permanently killed the link (remote kept a frozen tile, this side
          // lost the peer entirely). Try ICE restart first.
          // Cancel the pending `disconnected` timer: it re-checks for
          // failed/disconnected and would spend a SECOND restart on the same
          // outage, burning the budget and removing the peer a drop early.
          this.clearRestartTimer(remoteId);
          void this.restartIce(remoteId);
        } else if (state === 'closed') {
          this.removePeer(remoteId);
        }
      },
      onStable: () => {
        const pending = this.pendingNegotiation.get(remoteId);
        if (!pending) return;
        this.pendingNegotiation.delete(remoteId);
        void this.negotiate(remoteId, pending.iceRestart);
      },
    }, {
      videoCodec: this.options.videoCodec,
      maxBitrate: this.options.maxBitrate,
      adaptive: this.options.adaptive,
      ...(this.options.adaptive && this.options.deviceAdaptationResolved.enabled
        ? {
            initialRung: this.options.deviceAdaptationResolved.preset.initialRung,
            bestRung: this.options.deviceAdaptationResolved.preset.bestRung,
          }
        : {}),
    });

    if (this.localStream) await peer.addLocalTracks(this.localStream);
    // Peers created while a share is already running must know: otherwise the
    // screen is announced as camera video and encoded with the camera rung
    // (up to 4× downscale) while the adaptive ticker keeps stepping it down.
    peer.setScreenSharing(!!this.screenStream);
    // Late joiners while we are already sharing: attach tab/system audio too.
    const shareAudio = this.screenShareAudioTrack();
    if (shareAudio) await peer.setShareAudioTrack(shareAudio);
    // hangup() can land while tracks were attaching — close the fresh
    // connection instead of re-populating peers on a dead room.
    if (this.closed) {
      peer.close();
      return null;
    }
    this.peers.set(remoteId, peer);
    const stored = this.mergePeerMeta(remoteId, meta);
    this.emit('peer-joined', {
      peerId: remoteId,
      displayName: stored.displayName,
      avatarUrl: stored.avatarUrl,
    });
    // Late joiners never saw earlier broadcasts — send the current mic/cam/
    // share snapshot targeted so relays route it to them only.
    this.broadcastMediaState(remoteId);
    this.syncAloneTimer();
    return peer;
  }

  /** A peer reached over the SFU: roster + UI tile now, media when pulled. */
  private ensureSfuPeer(
    remoteId: string,
    meta?: Pick<SignalPeer, 'displayName' | 'avatarUrl'>,
  ) {
    if (remoteId === this.options.peerId || this.closed) return;
    if (this.peers.has(remoteId) || this.sfuPeers.has(remoteId)) {
      if (meta && (meta.displayName !== undefined || meta.avatarUrl !== undefined)) {
        this.mergePeerMeta(remoteId, meta);
      }
      return;
    }
    this.sfuPeers.add(remoteId);
    const stored = this.mergePeerMeta(remoteId, meta);
    this.emit('peer-joined', {
      peerId: remoteId,
      displayName: stored.displayName,
      avatarUrl: stored.avatarUrl,
    });
    this.broadcastMediaState(remoteId);
    this.syncAloneTimer();
  }

  private removePeer(remoteId: string) {
    const peer = this.peers.get(remoteId);
    if (!peer && !this.sfuPeers.has(remoteId)) return;
    this.clearRestartTimer(remoteId);
    this.restartAttempts.delete(remoteId);
    this.pendingNegotiation.delete(remoteId);
    this.lastConnectionQuality.delete(remoteId);
    if (peer) {
      peer.close();
      this.peers.delete(remoteId);
    }
    this.sfuPeers.delete(remoteId);
    const pending = this.pendingSfuTracks.get(remoteId);
    if (pending) clearTimeout(pending.timer);
    this.pendingSfuTracks.delete(remoteId);
    this.sfuPublications.delete(remoteId);
    this.sfuDelivered.delete(remoteId);
    // Stop paying egress for a peer nobody here renders anymore.
    void this.sfu?.dropPeer(remoteId);
    this.peerMeta.delete(remoteId);
    this.emit('peer-left', { peerId: remoteId });
    this.syncAloneTimer();
  }

  /** Mesh → SFU swap: close the P2P link without announcing a departure. */
  private dropP2P(remoteId: string) {
    const peer = this.peers.get(remoteId);
    if (!peer) return;
    this.sfuPeers.add(remoteId);
    this.clearRestartTimer(remoteId);
    this.restartAttempts.delete(remoteId);
    this.pendingNegotiation.delete(remoteId);
    this.peers.delete(remoteId);
    peer.close();
  }

  /** SFU room, P2P link gone: show the peer's SFU media now, or once it is pulled. */
  private abandonP2P(remoteId: string) {
    if (this.pendingSfuTracks.has(remoteId)) this.swapToSfu(remoteId);
    else this.dropP2P(remoteId);
  }

  /** Telemetry for the relay: our mesh link runs through TURN (reported once). */
  private async reportPath(peer: KapiPeer) {
    if (this.relayReported) return;
    const relayed = await peer.isRelayed();
    if (!relayed || this.closed || this.relayReported) return;
    this.relayReported = true;
    this.signalSend({ type: 'path', relay: true, from: this.options.peerId });
  }

  private syncAloneTimer() {
    const ms = this.options.aloneTimeoutMs;
    if (!ms || this.closed) return;
    const alone = this.peers.size === 0 && this.sfuPeers.size === 0;
    if (!alone) {
      if (this.aloneTimer !== null) clearTimeout(this.aloneTimer);
      this.aloneTimer = null;
      return;
    }
    if (this.aloneTimer !== null) return;
    this.aloneTimer = setTimeout(() => {
      this.aloneTimer = null;
      if (this.closed || this.peers.size > 0 || this.sfuPeers.size > 0) return;
      this.emit('alone-timeout', undefined);
      void this.hangup();
    }, ms);
  }

  /**
   * Follow the relay into the SFU (idempotent, one-way). Publishes the live
   * outbound tracks and pulls every known peer; P2P links stay up until each
   * peer's SFU media arrives (see onSfuTrack).
   */
  private enterSfu(): Promise<void> {
    if (this.sfuReady) return this.sfuReady;
    const adapter = this.options.sfu;
    if (!adapter) {
      this.emit('error', { error: new Error('The room moved to an SFU but no `sfu` adapter was given') });
      return Promise.resolve();
    }
    this.topology = 'sfu';
    this.emit('mode', { mode: 'sfu' });
    const sfu = new SfuTransport(adapter, this.options.iceServers, {
      onTrack: (peerId, track) => this.onSfuTrack(peerId, track),
      onError: (error) => this.emit('error', { error }),
      onConnectionState: (state) => {
        if (this.closed) return;
        if (state === 'connected') {
          for (const peerId of [...this.pendingSfuTracks.keys()]) this.trySwapToSfu(peerId);
        } else if (state === 'failed') {
          this.emit('sfu-failed', { error: new Error('SFU connection failed') });
        }
      },
    });
    this.sfu = sfu;
    const started = sfu.start(this.outboundSfuTracks(), !!this.screenStream);
    // Pulls queue behind the publish on the transport's own chain.
    for (const [peerId, pub] of this.sfuPublications) void sfu.pull(peerId, pub);
    this.sfuReady = started.then(async (tracks) => {
      if (this.closed) return;
      if (!tracks) {
        // No session: nothing can be published or pulled. Only a new join helps.
        this.emit('sfu-failed', { error: new Error('SFU session could not be started') });
        return;
      }
      // Peers pulling before our session connected get `not_found_track_error`
      // (all of them at once on the mesh → SFU switch).
      await sfu.whenConnected();
      if (this.closed) return;
      this.signalSend({
        type: 'sfu-tracks',
        peerId: this.options.peerId,
        sessionId: sfu.sessionId,
        tracks,
        from: this.options.peerId,
      });
    });
    return this.sfuReady;
  }

  private outboundSfuTracks(): Record<SfuSource, MediaStreamTrack | null> {
    const shareAudio = this.screenShareAudioTrack();
    const mic =
      this.rawCameraStream
        ?.getAudioTracks()
        .find((t) => t.readyState === 'live' && t !== shareAudio) ?? null;
    const video =
      this.outboundVideo !== undefined
        ? this.outboundVideo
        : (this.screenStream?.getVideoTracks()[0] ??
          (this.camEnabled ? (this.localStream?.getVideoTracks()[0] ?? null) : null));
    return { audio: mic, video, 'share-audio': shareAudio };
  }

  private rememberSfuPublication(peerId: string, pub: SfuPublication) {
    const prev = this.sfuPublications.get(peerId);
    if (prev && prev.sessionId !== pub.sessionId) {
      // Re-published from a new session: drop the old subscriptions.
      void this.sfu?.dropPeer(peerId);
      this.sfuDelivered.delete(peerId);
    }
    this.sfuPublications.set(peerId, pub);
    if (this.sfu) void this.sfu.pull(peerId, pub);
  }

  private onSfuTrack(peerId: string, track: MediaStreamTrack) {
    if (this.closed) return;
    if (!this.peers.has(peerId)) {
      this.deliverSfuTrack(peerId, track);
      return;
    }
    // Still on P2P: keep it until the SFU path carries media, then swap.
    // Chrome never marks remote audio muted, so `unmute` alone is not proof:
    // the SFU connection must be up as well.
    let pending = this.pendingSfuTracks.get(peerId);
    if (!pending) {
      pending = {
        tracks: [],
        timer: setTimeout(() => this.markSfuReady(peerId), SFU_SWAP_TIMEOUT_MS),
        ready: false,
      };
      this.pendingSfuTracks.set(peerId, pending);
    }
    pending.tracks.push(track);
    if (!track.muted) this.markSfuReady(peerId);
    else track.addEventListener('unmute', () => this.markSfuReady(peerId), { once: true });
  }

  private markSfuReady(peerId: string) {
    const pending = this.pendingSfuTracks.get(peerId);
    if (!pending) return;
    pending.ready = true;
    this.trySwapToSfu(peerId);
  }

  /** Swap only once the SFU link is connected; until then the P2P link keeps the audio. */
  private trySwapToSfu(peerId: string) {
    if (!this.pendingSfuTracks.get(peerId)?.ready) return;
    if (this.sfu?.pc.connectionState !== 'connected') return;
    this.swapToSfu(peerId);
  }

  private swapToSfu(peerId: string) {
    const pending = this.pendingSfuTracks.get(peerId);
    if (!pending || this.closed) return;
    clearTimeout(pending.timer);
    this.pendingSfuTracks.delete(peerId);
    this.dropP2P(peerId);
    for (const t of pending.tracks) this.deliverSfuTrack(peerId, t);
  }

  private deliverSfuTrack(peerId: string, track: MediaStreamTrack) {
    if (!this.sfuDelivered.has(peerId)) {
      this.sfuDelivered.add(peerId);
      this.emit('tracks-reset', { peerId });
    }
    this.emit('track', { peerId, track, streams: [] });
  }

  private async sampleSfuConnectionQuality(peerId: string) {
    const sfu = this.sfu;
    if (!sfu || !sfu.hasPeer(peerId) || !this.options.connectionQualityResolved.enabled) return;
    const quality = await sfu.sampleConnectionQuality(
      peerId,
      this.options.connectionQualityResolved.thresholds,
    );
    if (this.closed || !this.sfuPeers.has(peerId)) return;
    this.emitConnectionQuality(peerId, quality);
  }

  private emitConnectionQuality(peerId: string, quality: ConnectionQuality) {
    if (!this.options.connectionQualityResolved.enabled) return;
    if (this.lastConnectionQuality.get(peerId) === quality) return;
    this.lastConnectionQuality.set(peerId, quality);
    this.emit('connection-quality', { peerId, quality });
  }

  private async samplePeerConnectionQuality(peerId: string) {
    if (this.closed || !this.options.connectionQualityResolved.enabled) return;
    const peer = this.peers.get(peerId);
    if (!peer) return;
    const quality = await peer.sampleConnectionQuality(
      this.options.connectionQualityResolved.thresholds,
    );
    if (this.closed || !this.peers.has(peerId)) return;
    this.emitConnectionQuality(peerId, quality);
  }

  private async sampleAllConnectionQuality() {
    if (this.closed) return;
    await Promise.all([
      ...[...this.peers.keys()].map((id) => this.samplePeerConnectionQuality(id)),
      ...[...this.sfuPeers].map((id) => this.sampleSfuConnectionQuality(id)),
    ]);
  }

  private clearRestartTimer(remoteId: string) {
    const timer = this.restartTimers.get(remoteId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.restartTimers.delete(remoteId);
    }
  }

  /**
   * Offer to a peer. Pass iceRestart to recover a broken link.
   * If the peer is mid-offer, the negotiation is queued and flushed when
   * signaling returns to `stable` (previously such offers were silently
   * dropped, which lost screen-share / ICE-restart renegotiations).
   */
  private async negotiate(remoteId: string, iceRestart = false) {
    const peer = this.peers.get(remoteId);
    if (!peer || this.closed) return;
    if (peer.makingOffer || peer.pc.signalingState !== 'stable') {
      const prev = this.pendingNegotiation.get(remoteId);
      this.pendingNegotiation.set(remoteId, { iceRestart: prev?.iceRestart || iceRestart });
      return;
    }
    try {
      const sdp = await peer.createAndSetOffer(iceRestart);
      if (this.closed || !this.peers.has(remoteId)) return;
      this.signalSend({
        type: 'offer',
        sdp,
        to: remoteId,
        from: this.options.peerId,
      });
    } catch (err) {
      this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  private async restartIce(remoteId: string) {
    const peer = this.peers.get(remoteId);
    if (!peer || this.closed) return;
    const attempts = (this.restartAttempts.get(remoteId) ?? 0) + 1;
    if (attempts > KapiRoom.MAX_ICE_RESTARTS) {
      this.emit('error', {
        error: new Error(
          `Connection to ${remoteId} failed — often NAT/firewall; configure a TURN server in iceServers`,
        ),
      });
      this.removePeer(remoteId);
      return;
    }
    this.restartAttempts.set(remoteId, attempts);
    // Both sides may restart at once — perfect negotiation resolves the glare.
    await this.negotiate(remoteId, true);
  }

  private async onSignal(msg: SignalMessage) {
    if (this.closed) return;
    try {
      switch (msg.type) {
        case 'join': {
          if (typeof msg.peerId !== 'string' || msg.peerId === this.options.peerId) return;
          // A join from an id we already have means the remote instance
          // restarted (F5/crash) and its `leave` never reached us — tear down
          // the stale link first so the fresh offer lands on a clean
          // RTCPeerConnection instead of a zombie one (which could also be
          // mid-ICE-restart with a pending local offer → glare / ignored offer).
          const known = this.peers.has(msg.peerId) || this.sfuPeers.has(msg.peerId);
          if (known) this.removePeer(msg.peerId);
          // Presence only — the joiner receives `peers` and offers to us (avoids
          // glare when 3+ peers join a mesh). Host relay must send `peers`.
          await this.ensurePeer(msg.peerId, {
            displayName: msg.displayName,
            avatarUrl: msg.avatarUrl,
          });
          if (!known && (this.peers.has(msg.peerId) || this.sfuPeers.has(msg.peerId))) {
            this.emit('peer-arrived', {
              peerId: msg.peerId,
              displayName: this.peerMeta.get(msg.peerId)?.displayName,
            });
          }
          break;
        }
        case 'waiting':
          // Not in the call yet: its clock starts when we are let in.
          if (this.limitTimer !== null) clearTimeout(this.limitTimer);
          this.limitTimer = null;
          this.callLimits = { startedAt: null, endsAt: null, maxPeople: null };
          this.emit('waiting', undefined);
          break;
        case 'knock':
          if (typeof msg.peerId !== 'string' || msg.peerId === this.options.peerId) return;
          this.emit('knock', {
            peerId: msg.peerId,
            displayName: typeof msg.displayName === 'string' ? msg.displayName : undefined,
            avatarUrl: typeof msg.avatarUrl === 'string' ? msg.avatarUrl : undefined,
          });
          break;
        case 'knock-end':
          if (typeof msg.peerId === 'string') this.emit('knock-end', { peerId: msg.peerId });
          break;
        case 'leave':
          this.removePeer(msg.peerId);
          break;
        case 'peers':
          if (!Array.isArray(msg.peers)) return;
          this.emit('admitted', undefined);
          this.applyLimits(msg.limits);
          // Joining a room the relay already moved to the SFU: no P2P at all.
          if (msg.mode === 'sfu') void this.enterSfu();
          for (const p of msg.peers) {
            if (!p || typeof p.peerId !== 'string') continue;
            if (p.peerId === this.options.peerId) continue;
            const meta = { displayName: p.displayName, avatarUrl: p.avatarUrl };
            if (this.topology === 'sfu') {
              this.ensureSfuPeer(p.peerId, meta);
              const pub = asPublication(p.sfu);
              if (pub) this.rememberSfuPublication(p.peerId, pub);
              continue;
            }
            await this.ensurePeer(p.peerId, meta);
            await this.negotiate(p.peerId);
          }
          break;
        case 'limits':
          this.applyLimits(msg.limits);
          break;
        case 'mode':
          if (msg.mode === 'sfu') void this.enterSfu();
          break;
        case 'full':
          this.emit('room-full', {
            reason: typeof msg.reason === 'string' ? msg.reason : undefined,
          });
          break;
        case 'sfu-tracks': {
          if (typeof msg.peerId !== 'string' || msg.peerId === this.options.peerId) return;
          const pub = asPublication(msg);
          if (!pub) return;
          if (this.topology === 'sfu') this.ensureSfuPeer(msg.peerId);
          this.rememberSfuPublication(msg.peerId, pub);
          break;
        }
        case 'offer': {
          const from = msg.from;
          if (!from || msg.to !== this.options.peerId) return;
          const peer = await this.ensurePeer(from);
          if (!peer || this.closed) return;
          const answer = await peer.handleOffer(msg.sdp);
          // hangup() may land mid-answer — sending it would connect the
          // remote to a hung-up tab (zombie participant).
          if (answer && !this.closed) {
            this.signalSend({
              type: 'answer',
              sdp: answer,
              to: from,
              from: this.options.peerId,
            });
          }
          break;
        }
        case 'answer': {
          const from = msg.from;
          if (!from || msg.to !== this.options.peerId) return;
          const peer = this.peers.get(from);
          if (peer) await peer.handleAnswer(msg.sdp);
          break;
        }
        case 'ice': {
          const from = msg.from;
          if (!from || msg.to !== this.options.peerId) return;
          const peer = this.peers.get(from);
          if (peer) await peer.handleIce(msg.candidate);
          break;
        }
        case 'reaction': {
          // Cosmetic broadcast — never let a malformed one throw into the
          // signaling chain.
          const emoji = typeof msg.emoji === 'string' ? msg.emoji.trim() : '';
          if (!emoji || emoji.length > 24) return;
          this.emit('reaction', { peerId: msg.from ?? '', emoji });
          break;
        }
        case 'video-hint': {
          // Rendered-size hint from a receiver (Jitsi receiver constraint,
          // mesh flavor). Cosmetic optimization — validate and drop malformed
          // ones like reactions, so a bad hint never breaks the chain.
          const from = msg.from;
          if (!from || msg.to !== this.options.peerId) return;
          if (!Number.isFinite(msg.width) || !Number.isFinite(msg.height)) return;
          const peer = this.peers.get(from);
          if (peer) peer.setVideoHint(msg.width, msg.height);
          break;
        }
        case 'media-state': {
          // Cosmetic hint for remote UIs (mute chip, camera-off, share stage)
          // — malformed ones are ignored like reactions.
          if (typeof msg.peerId !== 'string' || typeof msg.sharing !== 'boolean') return;
          if (msg.peerId === this.options.peerId) return;
          const mic = typeof msg.mic === 'boolean' ? msg.mic : undefined;
          const cam = typeof msg.cam === 'boolean' ? msg.cam : undefined;
          const shareAudio = typeof msg.shareAudio === 'boolean' ? msg.shareAudio : undefined;
          this.emit('media-state', {
            peerId: msg.peerId,
            sharing: msg.sharing,
            ...(mic !== undefined ? { mic } : {}),
            ...(cam !== undefined ? { cam } : {}),
            ...(shareAudio !== undefined ? { shareAudio } : {}),
          });
          break;
        }
        case 'peer-meta': {
          if (typeof msg.peerId !== 'string') return;
          if (msg.peerId === this.options.peerId) return;
          // Only patch fields present on the wire — a name-only update must
          // not clear a previously stored avatar (JSON omits undefined keys).
          const patch: Pick<SignalPeer, 'displayName' | 'avatarUrl'> & {
            avatarUrl?: string;
          } = {};
          if (typeof msg.displayName === 'string') patch.displayName = msg.displayName;
          if ('avatarUrl' in msg) {
            patch.avatarUrl =
              typeof msg.avatarUrl === 'string' ? msg.avatarUrl : undefined;
          }
          if (!('displayName' in patch) && !('avatarUrl' in patch)) return;
          this.mergePeerMeta(msg.peerId, patch);
          this.emit('peer-meta', {
            peerId: msg.peerId,
            ...('displayName' in patch ? { displayName: patch.displayName } : {}),
            // '' means cleared — keep the key so UI does not treat it as omit.
            ...('avatarUrl' in patch ? { avatarUrl: patch.avatarUrl ?? '' } : {}),
          });
          break;
        }
      }
    } catch (err) {
      this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  async setMic(enabled: boolean) {
    this.micEnabled = enabled;
    if (enabled) {
      try {
        await this.ensureLocalKind('audio');
      } catch (err) {
        this.micEnabled = false;
        this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
        return;
      }
    }
    this.applyMicState();
    this.broadcastMediaState();
  }

  async setCam(enabled: boolean) {
    this.camEnabled = enabled;
    if (enabled) {
      try {
        await this.ensureLocalKind('video');
        await this.publishCameraVideo();
      } catch (err) {
        this.camEnabled = false;
        // E.g. the background effect failed to load: release the camera (LED off).
        await this.unpublishCameraVideo();
        this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
        return;
      }
    } else {
      await this.unpublishCameraVideo();
    }
    this.broadcastMediaState();
  }

  /**
   * After a hot-plug (or when join fell back to an empty stream), re-acquire
   * mic/cam tracks for kinds the user already wants on. No-ops when a live
   * track exists or the kind is intentionally off.
   */
  async syncLocalMedia() {
    if (this.closed) return;
    if (this.micEnabled) {
      const live = this.rawCameraStream
        ?.getAudioTracks()
        .some((t) => t.readyState === 'live');
      if (!live) {
        try {
          await this.ensureLocalKind('audio');
          this.applyMicState();
        } catch (err) {
          this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
        }
      }
    }
    if (this.camEnabled) {
      const live = this.rawCameraStream
        ?.getVideoTracks()
        .some((t) => t.readyState === 'live');
      if (!live) {
        try {
          await this.ensureLocalKind('video');
          await this.publishCameraVideo();
        } catch (err) {
          this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
        }
      }
    }
    this.broadcastMediaState();
  }

  private applyMicState() {
    // Only mic tracks — never the screen-share audio track on screenStream.
    for (const t of this.rawCameraStream?.getAudioTracks() ?? []) t.enabled = this.micEnabled;
    for (const t of this.localStream?.getAudioTracks() ?? []) {
      if (this.screenStream?.getAudioTracks().includes(t)) continue;
      t.enabled = this.micEnabled;
    }
  }

  /**
   * While screen sharing the sent video is the screen track and must NOT be
   * touched — previously toggling the camera also froze the shared screen
   * because localStream carried it.
   */
  private applyCamState() {
    if (this.screenStream || !this.camEnabled) return;
    const seen = new Set<MediaStreamTrack>();
    for (const t of this.localStream?.getVideoTracks() ?? []) {
      t.enabled = true;
      seen.add(t);
    }
    for (const t of this.rawCameraStream?.getVideoTracks() ?? []) {
      if (!seen.has(t)) t.enabled = true;
    }
  }

  /**
   * Stop sending camera video and release the capture track (LED off). Screen
   * share outbound video is left alone; raw camera tracks are still stopped.
   */
  private async unpublishCameraVideo() {
    if (this.closed) return;
    // An effect still loading must not publish after the camera went off.
    this.backgroundSeq++;
    if (this.background) {
      this.background.stop();
      this.background = null;
    }
    if (!this.screenStream) {
      await this.replaceVideoTrack(null);
    }
    const screenVideos = new Set(this.screenStream?.getVideoTracks() ?? []);
    for (const stream of [this.rawCameraStream, this.localStream]) {
      if (!stream) continue;
      // localStream is the screen preview while sharing — same MediaStreamTrack
      // object peers receive. Stopping it would end the share for everyone.
      if (this.screenStream && stream === this.localStream) continue;
      for (const t of stream.getVideoTracks()) {
        if (screenVideos.has(t)) continue;
        stream.removeTrack(t);
        t.stop();
      }
    }
    if (!this.screenStream) {
      this.localStream = this.rawCameraStream;
      if (this.localStream) this.emit('local-stream', { stream: this.localStream });
    }
  }

  /** Push the live camera (or background-processed) track to peers. */
  private async publishCameraVideo() {
    if (this.closed || this.screenStream) return;
    if (this.currentBackground !== 'none') {
      await this.setBackground(this.currentBackground);
      return;
    }
    const cam = this.rawCameraStream?.getVideoTracks()[0] ?? null;
    if (cam) cam.enabled = true;
    await this.replaceVideoTrack(cam);
  }

  /**
   * Acquire a missing local audio/video track (used when `acquire: 'on-enable'`
   * or when join fell back to audio/video-less). Attaches to peers and may
   * renegotiate.
   */
  private async ensureLocalKind(kind: 'audio' | 'video') {
    if (this.closed) return;
    const media = this.options.media!;
    if (kind === 'audio' && media.audio === false) return;
    if (kind === 'video' && media.video === false) return;

    const live =
      kind === 'audio'
        ? this.rawCameraStream?.getAudioTracks().find((t) => t.readyState === 'live')
        : this.rawCameraStream?.getVideoTracks().find((t) => t.readyState === 'live');
    if (live) return;

    const baseAudio =
      media.audio === undefined || media.audio === true ? true : media.audio;
    const baseVideo =
      media.video === false
        ? false
        : typeof media.video === 'object'
          ? media.video
          : this.options.deviceAdaptationResolved.preset.video;

    const preferred =
      kind === 'audio' ? this.preferredAudioDeviceId : this.preferredVideoDeviceId;

    const buildConstraints = (deviceId: string | undefined): MediaStreamConstraints =>
      kind === 'audio'
        ? {
            audio:
              typeof baseAudio === 'object' || deviceId
                ? {
                    ...(typeof baseAudio === 'object' ? baseAudio : {}),
                    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
                  }
                : baseAudio,
            video: false as const,
          }
        : {
            audio: false as const,
            video:
              typeof baseVideo === 'object' || deviceId
                ? {
                    ...(typeof baseVideo === 'object' ? baseVideo : {}),
                    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
                  }
                : baseVideo,
          };

    // Prefer the remembered device, then soft-fall back without exact id
    // (stale prefs / unplugged cams must not leave mic/cam "on" with no track).
    let stream = await getLocalStream(buildConstraints(preferred));
    let track =
      kind === 'audio' ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
    if (!track && preferred) {
      if (kind === 'audio') this.preferredAudioDeviceId = undefined;
      else this.preferredVideoDeviceId = undefined;
      stream.getTracks().forEach((t) => t.stop());
      stream = await getLocalStream(buildConstraints(undefined));
      track = kind === 'audio' ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
    }
    if (this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    if (!track) {
      throw new Error(kind === 'audio' ? 'No microphone available' : 'No camera available');
    }

    if (!this.rawCameraStream) this.rawCameraStream = new MediaStream();
    // Drop dead tracks of the same kind before attaching the fresh one.
    for (const old of kind === 'audio'
      ? this.rawCameraStream.getAudioTracks()
      : this.rawCameraStream.getVideoTracks()) {
      this.rawCameraStream.removeTrack(old);
      old.stop();
    }
    this.rawCameraStream.addTrack(track);

    if (kind === 'audio') {
      track.enabled = this.micEnabled;
      const targets = new Set<MediaStream>(
        [this.rawCameraStream, this.localStream].filter((s): s is MediaStream => !!s),
      );
      for (const target of targets) {
        for (const old of target.getAudioTracks()) {
          if (old === track) continue;
          // Never steal / stop the screen-share audio track.
          if (this.screenStream?.getAudioTracks().includes(old)) continue;
          target.removeTrack(old);
          old.stop();
        }
        if (!target.getAudioTracks().includes(track)) target.addTrack(track);
      }
      if (!this.localStream) this.localStream = this.rawCameraStream;
      for (const [id, peer] of this.peers) {
        if (await peer.replaceTrack('audio', track)) await this.negotiate(id);
      }
      await this.sfu?.setTrack('audio', track);
      this.emit('local-stream', { stream: this.localStream });
      return;
    }

    // Video: respect background / screen-share paths. Caller (setCam /
    // publishCameraVideo) finishes attaching outbound video.
    track.enabled = this.camEnabled;
    if (this.currentBackground !== 'none' && !this.screenStream) {
      await this.setBackground(this.currentBackground);
      return;
    }
    if (!this.screenStream) {
      if (!this.localStream || this.localStream === this.rawCameraStream) {
        this.localStream = this.rawCameraStream;
      } else {
        for (const old of this.localStream.getVideoTracks()) {
          this.localStream.removeTrack(old);
        }
        this.localStream.addTrack(track);
      }
      await this.replaceVideoTrack(track);
      this.applyCamState();
    }
  }

  get micOn() {
    return this.micEnabled;
  }

  get camOn() {
    return this.camEnabled;
  }

  get sharing() {
    return !!this.screenStream;
  }

  /** Whether the active screen share includes a live tab/system audio track. */
  get sharingAudio() {
    return !!this.screenShareAudioTrack();
  }

  private screenShareAudioTrack(): MediaStreamTrack | null {
    return (
      this.screenStream?.getAudioTracks().find((t) => t.readyState === 'live') ?? null
    );
  }

  private async replaceShareAudioTrack(track: MediaStreamTrack | null) {
    for (const [id, peer] of this.peers) {
      if (await peer.setShareAudioTrack(track)) await this.negotiate(id);
    }
    await this.sfu?.setTrack('share-audio', track);
  }

  async shareScreen(enabled: boolean) {
    if (this.closed) return;
    if (enabled) {
      const stream = await getDisplayStream();
      // The screen picker can outlive the room — hangup() while it was open
      // left the granted stream assigned to a dead room, running forever.
      if (this.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (!track) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('getDisplayMedia returned no video track');
      }
      // Prefer quality for text/UI on shared screens
      if ('contentHint' in track) track.contentHint = 'detail';
      this.screenStream = stream;
      // Browser UI "Stop sharing" ends the video track; audio may end
      // independently — either one should tear the share down.
      const endShare = () => {
        void this.shareScreen(false).catch((err) => {
          this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
        });
      };
      track.onended = endShare;
      for (const a of stream.getAudioTracks()) a.onended = endShare;
      try {
        await this.replaceVideoTrack(track);
        await this.replaceShareAudioTrack(this.screenShareAudioTrack());
      } catch (err) {
        // Never straddle "sharing in state, camera on the wire" — roll back.
        track.onended = null;
        for (const a of stream.getAudioTracks()) a.onended = null;
        this.screenStream = null;
        stream.getTracks().forEach((t) => t.stop());
        await this.replaceShareAudioTrack(null);
        await this.restoreCameraTrack();
        throw err;
      }
      // Announce only after the swap actually succeeded — remote tiles should
      // promote to stage view exactly when the screen track starts flowing.
      this.broadcastMediaState();
      return;
    }

    const stream = this.screenStream;
    if (!stream) return;
    this.screenStream = null;
    for (const t of stream.getTracks()) {
      t.onended = null;
      t.stop();
    }
    await this.replaceShareAudioTrack(null);
    await this.restoreCameraTrack();
    this.broadcastMediaState();
  }

  /**
   * Update this peer's display name and/or avatar URL and broadcast to the
   * room. Omitted fields keep their previous value; pass an empty string to
   * clear `avatarUrl`.
   */
  setIdentity(identity: { displayName?: string; avatarUrl?: string }) {
    if (this.closed) return;
    if (identity.displayName !== undefined) {
      const name = identity.displayName.trim();
      this.options.displayName = name || this.options.peerId;
    }
    if (identity.avatarUrl !== undefined) {
      this.options.avatarUrl = identity.avatarUrl.trim() || undefined;
    }
    // Always send avatarUrl as a string so peers can distinguish "cleared"
    // ('') from "unchanged" (key omitted). Local UI gets the same snapshot.
    const avatarUrl = this.options.avatarUrl ?? '';
    this.signalSend({
      type: 'peer-meta',
      peerId: this.options.peerId,
      displayName: this.options.displayName,
      avatarUrl,
    });
    this.emit('peer-meta', {
      peerId: this.options.peerId,
      displayName: this.options.displayName,
      avatarUrl,
    });
  }

  /** Broadcast mic/cam/share state (and fire `media-state` locally) so remote
   *  UIs can show mute chips and give the sharer's tile stage placement.
   *  Cosmetic: relays that drop unknown message types only lose the indicator.
   *  Pass `to` to target a late joiner without echoing locally. */
  private broadcastMediaState(to?: string) {
    if (this.closed) return;
    const sharing = !!this.screenStream;
    const mic = this.micEnabled;
    const cam = this.camEnabled;
    const shareAudio = !!this.screenShareAudioTrack();
    this.signalSend({
      type: 'media-state',
      peerId: this.options.peerId,
      sharing,
      mic,
      cam,
      shareAudio,
      ...(to ? { to } : {}),
    });
    if (!to) {
      this.emit('media-state', {
        peerId: this.options.peerId,
        sharing,
        mic,
        cam,
        shareAudio,
      });
    }
  }

  /**
   * Tell a peer how large its video renders on our screen (device px), so it
   * can stop sending resolution nobody sees — Jitsi receiver constraints for
   * a mesh. The built-in UI calls this automatically from tile measurements.
   */
  sendVideoHint(toPeerId: string, width: number, height: number) {
    if (this.closed || !this.options.adaptive) return;
    // Over the SFU the hint picks a simulcast layer instead of a sender rung.
    if (this.sfuPeers.has(toPeerId)) {
      void this.sfu?.setPreferredRid(toPeerId, ridForSize(width, height));
      return;
    }
    this.signalSend({
      type: 'video-hint',
      to: toPeerId,
      from: this.options.peerId,
      width: Math.round(width),
      height: Math.round(height),
    });
  }

  private async restoreCameraTrack() {
    if (this.closed) return;
    if (!this.camEnabled) {
      await this.unpublishCameraVideo();
      return;
    }
    if (this.currentBackground !== 'none') {
      await this.setBackground(this.currentBackground);
    } else {
      const cam = this.rawCameraStream?.getVideoTracks()[0] ?? null;
      await this.replaceVideoTrack(cam);
      // camera reacquisition ends the share path; cam toggle applies again
      this.applyCamState();
    }
  }

  private async replaceVideoTrack(track: MediaStreamTrack | null) {
    const sharing = !!this.screenStream;
    this.outboundVideo = track;
    await this.sfu?.setSharing(sharing);
    await this.sfu?.setTrack('video', track);
    for (const [id, peer] of this.peers) {
      // Share swaps the quality profile first (full res / low fps), then the
      // track; capture size can also change on a device switch → resync.
      peer.setScreenSharing(sharing);
      // Renegotiate when the transceiver direction/m-line changed (e.g. a
      // peer that had no outbound video starts screen sharing).
      if (await peer.replaceTrack('video', track)) await this.negotiate(id);
      void peer.syncVideoParams();
    }
    // Keep local preview on a dedicated stream so we never mutate the camera /
    // canvas stream that peers may still reference after stopping share.
    if (track) {
      const preview = new MediaStream([
        track,
        ...(this.localStream?.getAudioTracks() ??
          this.rawCameraStream?.getAudioTracks() ??
          []),
      ]);
      this.localStream = preview;
      this.emit('local-stream', { stream: preview });
    } else {
      this.localStream = this.rawCameraStream;
      if (this.rawCameraStream) this.emit('local-stream', { stream: this.rawCameraStream });
    }
  }

  async setBackground(mode: BackgroundMode) {
    if (this.closed) return;
    // No camera → getLocalStream fell back to audio-only/empty. There is no
    // video to composite a background onto; changing modes would just spin up
    // a segmenter that waits 3s for dimensions that never arrive.
    if (!this.rawCameraStream?.getVideoTracks().length) {
      this.currentBackground = mode;
      return;
    }
    const seq = ++this.backgroundSeq;
    this.currentBackground = mode;

    if (mode === 'none') {
      this.background?.stop();
      this.background = null;
      // While screen sharing, localStream IS the share preview peers receive —
      // repointing it at the camera (or at an empty stream when the camera is
      // off) made the local tile show something other than what is sent.
      if (!this.screenStream) {
        this.localStream = this.rawCameraStream;
        const v = this.rawCameraStream.getVideoTracks()[0] ?? null;
        await this.replaceVideoTrack(this.camEnabled ? v : null);
        this.applyCamState();
        this.emit('local-stream', { stream: this.localStream });
      }
      return;
    }

    // Sharing: the outbound video is the screen, so there is nothing to
    // composite the effect onto. Keep the mode — restoreCameraTrack re-applies
    // it when the share ends — and skip paying for MediaPipe on a camera
    // nobody can see.
    if (this.screenStream) return;

    // Prefer a Worker for MediaPipe when available; falls back to main thread.
    if (!this.background) {
      this.background = new BackgroundProcessor({
        modelUrl: this.options.effects?.modelUrl,
        blurAmount: this.options.effects?.blurAmount,
        targetFps: this.options.deviceAdaptationResolved.preset.effectFps,
      });
    }
    const background = this.background;
    const processed = await background.start(this.rawCameraStream, mode);
    if (seq !== this.backgroundSeq || this.closed) {
      // Superseded. A newer effect reuses this processor, so only stop it once
      // the room dropped it (effect off, camera off, hangup).
      if (this.background !== background) background.stop();
      return;
    }
    this.localStream = processed;
    if (!this.screenStream && this.camEnabled) {
      const v = processed.getVideoTracks()[0] ?? null;
      await this.replaceVideoTrack(v);
    }
    this.applyCamState();
    this.emit('local-stream', { stream: this.localStream });
  }

  /** Update blur strength; applies immediately when a blur effect is running. */
  setBlurAmount(amount: number) {
    const n = Math.max(1, Math.min(40, Math.round(amount)));
    if (this.options.effects) this.options.effects.blurAmount = n;
    this.background?.setBlurAmount(n);
  }

  /**
   * Broadcast an emoji reaction (Jitsi-style floating emojis). Also fires the
   * `reaction` event locally with this room's peerId, so consumers render
   * local + remote reactions from a single event stream. Invalid input is
   * ignored rather than thrown — reactions are cosmetic.
   */
  sendReaction(emoji: string) {
    if (this.closed) return;
    const clean = typeof emoji === 'string' ? emoji.trim() : '';
    if (!clean || clean.length > 24) return;
    this.signalSend({
      type: 'reaction',
      emoji: clean,
      from: this.options.peerId,
    });
    this.emit('reaction', { peerId: this.options.peerId, emoji: clean });
  }

  async switchDevice(kind: 'audioinput' | 'videoinput', deviceId: string) {
    if (this.closed) return;
    if (kind === 'audioinput') {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId } },
        video: false,
      });
      // Permission prompts can outlive the room — stop the granted track.
      if (this.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const track = stream.getAudioTracks()[0];
      if (!track) return;
      this.preferredAudioDeviceId = deviceId;
      // Mute BEFORE attaching: a fresh getUserMedia track is enabled, and
      // replaceTrack puts it on the wire immediately — a muted user would
      // transmit live audio for the whole renegotiation (and stay hot if the
      // loop below aborts).
      track.enabled = this.micEnabled;
      for (const [id, peer] of this.peers) {
        if (await peer.replaceTrack('audio', track)) await this.negotiate(id);
      }
      await this.sfu?.setTrack('audio', track);
      // Swap the mic track in every stream that exposes it — raw camera plus
      // the current localStream, which may be the background-processed canvas
      // stream or the screen-share preview (both carry audio tracks of their
      // own; the old track was previously left in them, stopped).
      const targets = new Set<MediaStream>(
        [this.rawCameraStream, this.localStream].filter((s): s is MediaStream => !!s),
      );
      for (const target of targets) {
        for (const old of target.getAudioTracks()) {
          if (old === track) continue;
          if (this.screenStream?.getAudioTracks().includes(old)) continue;
          target.removeTrack(old);
          old.stop();
        }
        if (!target.getAudioTracks().includes(track)) target.addTrack(track);
      }
      if (this.localStream) this.emit('local-stream', { stream: this.localStream });
      return;
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId } },
      audio: false,
    });
    if (this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const track = stream.getVideoTracks()[0];
    if (!track) return;
    this.preferredVideoDeviceId = deviceId;
    if (this.rawCameraStream) {
      const old = this.rawCameraStream.getVideoTracks()[0];
      if (old) {
        this.rawCameraStream.removeTrack(old);
        old.stop();
      }
      this.rawCameraStream.addTrack(track);
    } else {
      this.rawCameraStream = new MediaStream([track]);
    }
    if (!this.camEnabled) {
      // Keep the preferred device id; release the live track so the LED stays off.
      await this.unpublishCameraVideo();
      return;
    }
    if (this.currentBackground !== 'none') {
      await this.setBackground(this.currentBackground);
    } else if (!this.screenStream) {
      this.localStream = this.rawCameraStream;
      await this.replaceVideoTrack(track);
      this.applyCamState();
    }
  }

  async hangup() {
    if (this.closed) return;
    this.closed = true;
    this.backgroundSeq++;
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.onPageUnload);
    }
    this.signalSend({ type: 'leave', peerId: this.options.peerId });
    this.unsubSignal?.();
    this.unsubSignal = null;
    if (this.qualityTimer !== null) {
      clearInterval(this.qualityTimer);
      this.qualityTimer = null;
    }
    if (this.connectionQualityTimer !== null) {
      clearInterval(this.connectionQualityTimer);
      this.connectionQualityTimer = null;
    }
    this.lastConnectionQuality.clear();
    for (const timer of this.restartTimers.values()) clearTimeout(timer);
    this.restartTimers.clear();
    this.pendingNegotiation.clear();
    this.restartAttempts.clear();
    if (this.aloneTimer !== null) clearTimeout(this.aloneTimer);
    this.aloneTimer = null;
    if (this.limitTimer !== null) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    // Close the SFU link first: per-peer dropPeer calls are moot after this.
    this.sfu?.close();
    this.sfu = null;
    for (const id of new Set([...this.peers.keys(), ...this.sfuPeers])) this.removePeer(id);
    this.background?.stop();
    this.background = null;
    // Detach onended before stopping: otherwise stopping the screen track
    // fires shareScreen(false) re-entry on an already-closing room.
    if (this.screenStream) {
      for (const t of this.screenStream.getTracks()) {
        t.onended = null;
        t.stop();
      }
      this.screenStream = null;
    }
    this.rawCameraStream?.getTracks().forEach((t) => t.stop());
    if (this.localStream && this.localStream !== this.rawCameraStream) {
      this.localStream.getTracks().forEach((t) => t.stop());
    }
    this.localStream = null;
    this.rawCameraStream = null;
    this.emit('hangup', undefined);
  }
}
