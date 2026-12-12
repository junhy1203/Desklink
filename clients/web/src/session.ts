import { cloud, iPadApp, iPadViewer, onlineApp, settings, defaults, maxBitrateMbps, DeviceBusy, CloudSessionEnded, SignalingUnavailable, type Options } from "./cloud";
import { secureOffer, type ViewerKey } from "./peer-security";
export type ConnectionChoice = "join" | "view" | "replace" | "cancel";
export type Metrics = {
  fps?: number;
  receivedFPS?: number;
  presentedFPS?: number;
  mbps?: number;
  hostMbps?: number;
  networkMbps?: number;
  rtt?: number;
  width?: number;
  height?: number;
  jitter?: number;
  decode?: number;
  recentDecode?: number;
  buffer?: number;
  dropped?: number;
  loss?: number;
  target?: number;
  route?: string;
  recentLoss?: number;
  recentBuffer?: number;
  codec?: string;
  dtlsCipher?: string;
  srtpCipher?: string;
  av1Fallback?: "offer" | "answer";
};
export const touchKeepsMousePosition = 0x80;
const controlMotionBufferBytes = 128; // Eight input reports ahead of a key or button.
const wheelBufferBytes = 512;

export function presentedFrameCount(video: HTMLVideoElement) {
  const quality = video.getVideoPlaybackQuality?.();
  if (!quality) return undefined;
  const frames = quality.totalVideoFrames - quality.droppedVideoFrames;
  return Number.isSafeInteger(frames) && frames >= 0 ? frames : undefined;
}

export class Session {
  private pc = new RTCPeerConnection(
    onlineApp ? { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] } : {},
  );
  private tuning = this.pc.createDataChannel("quality", { ordered: true });
  private remote = "";
  private viewOnly = false;
  sharedCursor = false;
  private independentTouch = false;
  get keepsTouchAlive() { return this.independentTouch; }
  private av1Requested = false;
  private av1Offered = false;
  private options = defaults;
  private lastQuality = "";
  private hostRelayRoute?: string;
  private videoDiagnostics = false;
  private extendedVideoDiagnostics = false;
  private hostRate?: { mbps: number; receivedAt: number };
  private networkSample?: { id: string; time: number; bytes: number };
  private stalledSince?: number;
  private recoveryAfter = 0;
  private lastRefresh = -Infinity;
  private refreshAttempts = 0;
  private resumedSamples = 0;
  private lastVideoFrame = 0;
  private lastVideoResume = -Infinity;
  private lastPlaybackRepair = -Infinity;
  private deviceTest?: { run: string; overrides: Partial<Pick<Options, "playoutDelayMs" | "fps" | "mbps" | "preset">>; timer: number };
  private presentationDelays: number[] = [];
  private lastPresentation?: Pick<VideoFrameCallbackMetadata, "expectedDisplayTime" | "presentedFrames">;
  private displayGapMs?: number;
  private displayGaps = 0;
  private presentedTimestamp?: number;
  private desktopFrame?: { timestamp: number; secure: boolean; shown: boolean; ready: boolean };
  private lastDesktopFrame = "";
  private relativePointer = false;
  securePrompt = false;
  setRelativePointer(relative: boolean) {
    if (this.relativePointer === relative) return;
    this.relativePointer = relative;
    if (!this.viewOnly && this.control.readyState === "open")
      this.control.send(relative ? "pointer-relative" : "pointer-absolute");
  }
  private handleDesktopStatus(data: string) {
    const frame = /^input-desktop-frame:(uac|normal):(\d{1,10})$/.exec(data);
    if (frame) {
      const timestamp = Number(frame[2]);
      if (timestamp > 0xffffffff || this.lastDesktopFrame === data) return;
      this.lastDesktopFrame = data;
      this.desktopFrame = { timestamp, secure: frame[1] === "uac", ready: false,
        shown: this.presentedTimestamp !== undefined && ((this.presentedTimestamp - timestamp) | 0) >= 0 };
      if (!this.desktopBlocked) this.blockDesktop(false);
    } else if (data === "input-desktop-ready") {
      if (!this.desktopBlocked && !this.desktopFrame) return;
      if (this.desktopFrame) {
        this.desktopFrame.ready = true;
        if (!this.desktopFrame.shown) {
          this.resumeVideo();
          return;
        }
      }
      this.securePrompt = !!this.desktopFrame?.secure;
      this.desktopFrame = undefined;
      if (this.desktopBlocked) {
        this.desktopBlocked = false;
        this.resetPlaybackEvidence();
        this.desktopStatus(false, false);
      }
    } else if (data === "input-desktop-pending" || data === "input-desktop-blocked") {
      this.lastDesktopFrame = "";
      this.desktopFrame = undefined;
      this.blockDesktop(data === "input-desktop-blocked");
    }
  }
  private blockDesktop(localRequired: boolean) {
    this.desktopBlocked = true;
    this.securePrompt = false;
    this.resetPlaybackEvidence();
    this.send(5); // Clear unsent deltas and contacts at the desktop boundary.
    this.desktopStatus(true, localRequired);
  }
  private displayTransition?: { ready: boolean; rtpTimestamp?: number };
  videoPresented(displayDelay?: number, rtpTimestamp?: number, presentation?: typeof this.lastPresentation) {
    this.lastVideoFrame = performance.now();
    this.presentedTimestamp = rtpTimestamp;
    const desktop = this.desktopFrame;
    if (desktop && (rtpTimestamp === undefined || ((rtpTimestamp - desktop.timestamp) | 0) >= 0)) {
      desktop.shown = true;
      if (desktop.ready) this.handleDesktopStatus("input-desktop-ready");
    }
    const output = this.displayTransition;
    if (output?.ready && (output.rtpTimestamp === undefined || rtpTimestamp === undefined ||
        ((rtpTimestamp - output.rtpTimestamp) | 0) >= 0)) this.displayTransition = undefined;
    if ((this.videoDiagnostics || this.deviceTest) && displayDelay !== undefined && this.presentationDelays.length < 240)
      this.presentationDelays.push(displayDelay);
    const previous = this.lastPresentation;
    const current = this.lastPresentation = this.videoDiagnostics && !document.hidden ? presentation : undefined;
    if (!current || !previous || current.presentedFrames !== previous.presentedFrames + 1) return;
    const gap = current.expectedDisplayTime - previous.expectedDisplayTime;
    if (gap > 0 && gap <= 10000) {
      this.displayGapMs = Math.max(this.displayGapMs ?? 0, gap);
      if (gap > 1500 / (this.deviceTest?.overrides.fps ?? this.options.fps)) this.displayGaps++;
    }
  }
  private finishDeviceTest() {
    if (!this.deviceTest) return;
    clearTimeout(this.deviceTest.timer);
    this.deviceTest = undefined;
    this.presentationDelays = [];
    if (!this.closed) this.configure(this.options);
  }
  private handleDeviceTest(event: MessageEvent) {
    if (this.closed || this.viewOnly || typeof event.data !== "string" || event.data.length > 256) return;
    const command = JSON.parse(event.data);
    if (!command || typeof command.desklinkTest !== "string" || !/^[a-zA-Z0-9_-]{16}$/.test(command.desklinkTest)) return;
    const { desklinkTest: run, seconds, playoutDelayMs, fps, mbps, preset } = command;
    if (seconds === 0) {
      if (this.deviceTest?.run === run) this.finishDeviceTest();
      return;
    }
    const valid = (value: unknown, min: number, max: number) =>
      value === undefined || (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max);
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 120 ||
        !valid(fps, 15, 120) || !valid(mbps, 1, 500) || !valid(preset, 1, 3) ||
        (playoutDelayMs !== undefined && (!Number.isInteger(playoutDelayMs) ||
          playoutDelayMs < 0 || playoutDelayMs > 200 || playoutDelayMs % 10 !== 0))) return;
    if (this.deviceTest) clearTimeout(this.deviceTest.timer);
    const overrides = { ...(fps !== undefined && { fps }), ...(mbps !== undefined && { mbps }),
      ...(preset !== undefined && { preset }), ...(playoutDelayMs !== undefined && { playoutDelayMs }) };
    this.deviceTest = { run, overrides, timer: window.setTimeout(() => this.finishDeviceTest(), seconds * 1000) };
    this.presentationDelays = [];
    this.configure(this.options);
    this.tuning.send(JSON.stringify({ deviceTestAck: run }));
  }
  private checkPlayback(decoded: number, presentedFPS?: number) {
    const now = performance.now();
    const stream = this.video.srcObject as MediaStream | null;
    if (document.hidden || (this.desktopBlocked && !this.desktopFrame?.ready) || this.pc.connectionState !== "connected" ||
        !stream || (!this.video.requestVideoFrameCallback && (presentedFPS ?? 0) > 0)) {
      this.lastVideoFrame = now;
      return;
    }
    if (this.video.paused || now - Math.max(this.lastVideoFrame, this.lastVideoResume) < 3000 ||
        now - this.lastPlaybackRepair < 8000) return;
    const track = stream.getVideoTracks()[0];
    if (!track || track.readyState !== "live") return;
    if (!Number.isFinite(decoded) || decoded <= 0 || (!this.video.requestVideoFrameCallback && presentedFPS !== 0)) return;
    // Recreate the renderer's stream without stopping the connected receiver.
    this.lastPlaybackRepair = now;
    this.video.srcObject = new MediaStream([track]);
    this.playVideo();
  }
  private playVideo() {
    const stream = this.video.srcObject;
    if (!stream || this.closed || document.hidden) return;
    void this.video.play().catch((error: DOMException) => {
      if (error.name === "NotSupportedError" && !this.closed && !document.hidden && this.video.srcObject === stream)
        this.close("영상 재생에 실패했습니다.");
    });
  }
  private resetPlaybackEvidence = () => {
    // A suspended WebView can resume without a pause event or any intermediate
    // stats samples. Never attribute that whole interval to a frozen decoder.
    this.lastVideoFrame = performance.now();
    this.recoveryAfter = this.lastVideoFrame + 1000;
    this.lastPresentation = undefined;
    this.prev = undefined;
    this.stalledSince = undefined;
    this.resumedSamples = 0;
    this.displayGapMs = undefined;
    this.displayGaps = 0;
    this.presentationDelays = [];
    this.resumeVideo();
  };
  private resumeVideo = () => {
    const now = performance.now();
    if (this.closed || document.hidden || (this.desktopBlocked && !this.desktopFrame?.ready) || !this.video.paused ||
        now - this.lastVideoResume < 1000) return;
    const stream = this.video.srcObject as MediaStream | null;
    if (!stream?.getVideoTracks().some(track => track.readyState === "live")) return;
    this.lastVideoResume = now;
    this.playVideo();
  };
  recoverVideo() {
    const retryAfter = 4000 * 2 ** this.refreshAttempts;
    if (this.closed || document.hidden || this.desktopBlocked || this.pc.connectionState !== "connected" ||
        performance.now() < this.recoveryAfter ||
        performance.now() - this.lastRefresh < retryAfter ||
        !this.configure(this.options, this.refreshAttempts ? "restart" : "keyframe")) return false;
    this.refreshAttempts = Math.min(3, this.refreshAttempts + 1);
    this.resumedSamples = 0;
    return true;
  }
  get targetBitrate() { return this.options.mbps; }
  setTargetBitrate(mbps: number, options: Options) {
    if (this.closed || this.tuning.readyState !== "open" || !Number.isInteger(mbps) || mbps < 1 || mbps > maxBitrateMbps) return false;
    this.configure({ ...options, mbps });
    return true;
  }
  configure(value: Options, refresh?: "keyframe" | "restart") {
    this.options = value;
    const requested = { ...value, ...this.deviceTest?.overrides };
    const quality = { ...settings(requested, this.video), playoutDelayMs: requested.playoutDelayMs };
    const encoded = JSON.stringify(quality);
    if (
      this.tuning.readyState === "open" &&
      (refresh || encoded !== this.lastQuality)
    ) {
      this.tuning.send(JSON.stringify({ ...quality, refresh: Boolean(refresh), ...(refresh === "restart" && { restart: true }) }));
      if (refresh) this.lastRefresh = performance.now();
      this.lastQuality = encoded;
      return true;
    }
    return false;
  }
  private ws?: WebSocket;
  private control = this.pc.createDataChannel("control", { ordered: true });
  private motion = this.createMotionChannel();
  private motionRetry?: number;
  private motionFailures = 0;
  private pendingPointer?: { x: number; y: number };
  private pendingTouchMoves = new Map<number, { x: number; y: number; flags: number }>();
  private desktopBlocked = false;
  private pendingInputRelease = false;
  private relativeInput = { op: 6 as 4 | 6, x: 0, y: 0 };
  private relativeButtons = 0;
  private get motionLimit() {
    // Reserve two short reports for motion between button edges in the same
    // browser task. The low-water event still drains at the usual threshold.
    return this.control.bufferedAmountLowThreshold + (this.relativeButtons ? 32 : 0);
  }
  private wheelPoint?: number;
  private motionExpires = Infinity;
  private soundChannel = this.pc.createDataChannel("sound");
  private tools = this.pc.createDataChannel("session-tools");
  gamepad(state: ArrayBuffer) {
    if (this.tools.readyState === "open" && this.tools.bufferedAmount < 16384)
      this.tools.send(state);
  }
  private requestID = 0;
  private pending = new Map<
    number,
    {
      done: (text: string) => void;
      fail: (reason: Error) => void;
      timer: number;
    }
  >();
  async tool(action: string, enabled = false, text = ""): Promise<string> {
    if (this.tools.readyState !== "open")
      return Promise.reject(Error("이 기능은 업데이트된 호스트가 필요합니다."));
    const id = ++this.requestID;
    const output: typeof this.displayTransition = action === "select-output" || action === "add-output" || action === "virtual-count"
      ? { ready: false } : undefined;
    if (output) this.displayTransition = output;
    try {
      const result = await new Promise<string>((done, fail) => {
        const timer = window.setTimeout(() => {
          this.pending.delete(id);
          fail(Error("호스트 응답 시간이 초과되었습니다."));
        }, action === "add-output" ? 35000 : action === "virtual-count" ? 22000 : action === "select-output" ? 15000 : 7000);
        this.pending.set(id, { done, fail, timer });
        try {
          this.tools.send(JSON.stringify({ id, action, enabled, text }));
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          fail(error instanceof Error ? error : Error("호스트에 요청을 보내지 못했습니다."));
        }
      });
      if (output) {
        const timestamp = JSON.parse(result).rtpTimestamp;
        if (Number.isInteger(timestamp) && timestamp >= 0 && timestamp <= 0xffffffff) {
          output.rtpTimestamp = timestamp;
          if (this.displayTransition === output && this.presentedTimestamp !== undefined &&
              ((this.presentedTimestamp - timestamp) | 0) >= 0) this.displayTransition = undefined;
        }
      }
      return result;
    } finally {
      if (output) output.ready = true;
    }
  }
  private player?: HTMLAudioElement;
  private audioContext?: AudioContext;
  private audioSource?: MediaStreamAudioSourceNode;
  private audioResumeTimer?: number;
  private audioResumePending = false;
  private audioTrack?: MediaStreamTrack;
  private audible = true;
  private setIPadAudioSession(type: "ambient" | "playback") {
    if (!iPadViewer || navigator.userAgent.includes("DesklinkAudio/1")) return;
    const audioSession = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (audioSession) {
      try { audioSession.type = type; } catch { /* Let the browser pick the audio route. */ }
    }
  }
  private playSound() {
    if (!this.audioTrack || this.player) return;
    const player = this.player = new Audio();
    const stream = new MediaStream([this.audioTrack]);
    const context = this.audioContext;
    player.muted = Boolean(context);
    player.srcObject = stream;
    if (!context) {
      this.playSoundDirect(player);
      return;
    }
    this.setIPadAudioSession("ambient");
    // WebKit needs active media playback as well as a running Web Audio graph.
    try {
      this.audioSource = context.createMediaStreamSource(stream);
      this.audioSource.connect(context.destination);
    } catch {
      this.playSoundDirect(player);
      return;
    }
    context.addEventListener("statechange", this.resumeSound);
    document.addEventListener("visibilitychange", this.resumeSound);
    player.addEventListener("pause", this.resumeSound);
    this.resumeSound();
  }
  private resumeSound = () => {
    const player = this.player;
    const context = this.audioContext;
    if (!player || !context || !this.audioSource || !this.audible || this.closed || document.hidden) return;
    if (!player.paused && context.state === "running" && !this.audioResumePending) {
      clearTimeout(this.audioResumeTimer);
      return;
    }
    if (this.audioResumePending) return;
    this.audioResumePending = true;
    clearTimeout(this.audioResumeTimer);
    this.audioResumeTimer = window.setTimeout(() => {
      if (this.player === player) this.audioResumePending = false;
      if ((player.paused || context.state !== "running") && !document.hidden) this.playSoundDirect(player);
    }, 1000);
    void Promise.all([player.play(), context.resume()]).then(() => {
      if (this.player !== player || !this.audioSource) return;
      this.audioResumePending = false;
      if (!player.paused && context.state === "running") clearTimeout(this.audioResumeTimer);
    }, () => {
      if (this.player !== player || !this.audioSource) return;
      this.audioResumePending = false;
      if (!document.hidden) this.playSoundDirect(player);
    });
  };
  private stopMixedSound(player: HTMLAudioElement | undefined) {
    clearTimeout(this.audioResumeTimer);
    this.audioResumePending = false;
    this.audioContext?.removeEventListener("statechange", this.resumeSound);
    document.removeEventListener("visibilitychange", this.resumeSound);
    player?.removeEventListener("pause", this.resumeSound);
    this.audioSource?.disconnect();
    this.audioSource = undefined;
  }
  private playSoundDirect(player: HTMLAudioElement) {
    if (this.player !== player || this.closed) return;
    this.stopMixedSound(player);
    this.setIPadAudioSession("playback");
    player.muted = false;
    void player.play().catch(() => {
      if (this.player === player) this.soundUnavailable();
    });
  }
  private stopSound() {
    const player = this.player;
    this.stopMixedSound(player);
    if (this.audioContext && !this.closed) void this.audioContext.suspend().catch(() => {});
    if (!player) return;
    this.player = undefined;
    player.pause();
    player.srcObject = null;
  }
  private soundUnavailable = () => {
    if (!this.audible || this.closed) return;
    this.sound(false);
    this.soundFailed();
  };
  sound(enabled: boolean) {
    if (this.closed || (enabled && this.soundChannel.readyState === "closed")) return false;
    this.audible = enabled;
    if (enabled) this.playSound();
    else this.stopSound();
    if (this.soundChannel.readyState === "open") this.soundChannel.send(enabled ? "on" : "off");
    return true;
  }
  private seq = 0;
  private closed = false;
  private timer?: number;
  private statsTimer?: number;
  private measuring = false;
  private connectionTimer?: number;
  private disconnectTimer?: number;
  private touchAckTimer?:number;
  private prev?: {
    bytes: number;
    time: number;
    frames: number;
    droppedFrames?: number;
    freezes?: number;
    decodeTime?: number;
    receivedFrames?: number;
    presentedFrames?: number;
    lost: number;
    packets: number;
    retransmittedPackets?: number;
    discardedPackets?: number;
    nackCount?: number;
    pliCount?: number;
    keyframesDecoded?: number;
    emitted: number;
    bufferDelay: number;
    bufferTarget?: number;
    bufferMinimum?: number;
    ssrc: number;
  };
  private createMotionChannel() {
    const dc = this.pc.createDataChannel("motion", { ordered: false, maxRetransmits: 0 });
    dc.bufferedAmountLowThreshold = 64;
    const flush = () => {
      if (this.closed || dc !== this.motion) return;
      const latest = this.pendingPointer;
      this.pendingPointer = undefined;
      if (latest) this.send(1, latest.x, latest.y);
    };
    dc.onbufferedamountlow = flush;
    dc.onopen = () => {
      if (this.motion === dc) this.motionFailures = 0;
      flush();
    };
    dc.onclose = () => {
      if (this.closed || dc !== this.motion || this.viewOnly) return;
      this.pendingPointer = undefined;
      this.retryMotion();
    };
    return dc;
  }
  private retryMotion() {
    if (this.motionRetry !== undefined || this.motionFailures >= 4) return;
    this.motionRetry = window.setTimeout(() => {
      this.motionRetry = undefined;
      if (this.closed || this.viewOnly || this.control.readyState !== "open" ||
          this.pc.connectionState !== "connected" || this.motion.readyState !== "closed") return;
      this.motionFailures++;
      try { this.motion = this.createMotionChannel(); }
      catch { this.retryMotion(); }
    }, this.motionFailures === 0 ? 0 : 250 * 2 ** (this.motionFailures - 1));
  }
  constructor(
    private video: HTMLVideoElement,
    private status: (s: string) => void,
    private end: (reason: string) => void,
    private stats: (m: Metrics) => void,
    private soundFailed: () => void,
    private switchState: (action: string, enabled: boolean) => void,
    private touchStatus:(status:string)=>void,
    private hostName: (name: string) => void,
    private imeStatus: (status: string) => void,
    private inputWarning: (status: string) => void,
    private desktopStatus: (blocked: boolean, localRequired: boolean) => void,
    private sharedCursorChanged?: () => void,
  ) {
    if (iPadViewer) {
      this.setIPadAudioSession("ambient");
      // The connect click can start Web Audio before the host answers asynchronously.
      try {
        this.audioContext = new AudioContext();
        void this.audioContext.resume().catch(() => {});
      } catch { /* Use the media element if Web Audio is unavailable. */ }
    }
    this.control.bufferedAmountLowThreshold = controlMotionBufferBytes;
    this.control.onbufferedamountlow = () => {
      if (this.pendingInputRelease) {
        this.pendingInputRelease = false;
        this.send(5);
      } else if (this.motionExpires !== Infinity) {
        this.flushRelativeInput();
      }
      for (const [slot, move] of this.pendingTouchMoves) {
        if (this.control.bufferedAmount > this.control.bufferedAmountLowThreshold) break;
        this.pendingTouchMoves.delete(slot);
        this.send(8, move.x, move.y, move.flags);
      }
    };
  }
  async start(code: string, options: Options, chooseConflict: (busy: DeviceBusy) => Promise<ConnectionChoice>,
              onViewOnly: () => void, peerKey: ViewerKey | undefined, toolsReady: () => void) {
    this.options = options;
    this.av1Requested = options.preferAV1;
    // Older hosts only accept the playout limit on the quality channel.
    this.tuning.onopen = () => this.configure(this.options);
    this.tuning.onmessage = event => {
      if (typeof event.data === "string" && event.data.startsWith("network-send-mbps:")) {
        const raw = event.data.slice("network-send-mbps:".length);
        if (/^\d{1,5}\.\d$/.test(raw)) this.hostRate = { mbps: Number(raw), receivedAt: performance.now() };
        return;
      }
      try { this.handleDeviceTest(event); } catch { /* Ignore invalid test commands or a closing data channel. */ }
    };
    this.tuning.onclose = () => this.finishDeviceTest();
    this.tools.onopen = toolsReady;
    this.tools.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (["privacy", "mute", "gamepad"].includes(msg.action))
        this.switchState(msg.action, msg.enabled === true);
      const req = this.pending.get(msg.id);
      if (!req) return;
      clearTimeout(req.timer);
      this.pending.delete(msg.id);
      if (msg.ok) req.done(msg.text);
      else req.fail(Error(msg.text || "호스트에서 요청을 처리하지 못했습니다."));
    };
    const pc = this.pc;
    const trickle = onlineApp;
    const localCandidates: RTCIceCandidateInit[] = [];
    let notifyCandidate: (() => void) | undefined;
    let relayCandidate = false;
    let relayError: number | undefined;
    const connectionFailure = () => {
      const relayConfigured = pc.getConfiguration().iceServers?.some(({ urls }) =>
        (typeof urls === "string" ? [urls] : urls).some(url => /^turns?:/i.test(url)),
      );
      const reason = !relayConfigured ? "TURN 중계가 설정되어 있지 않습니다." :
        relayCandidate ? "TURN 경로를 찾았지만 두 기기 사이에서 연결되지 않았습니다." :
        "이 기기에서 TURN 중계에 연결하지 못했습니다.";
      const code = relayConfigured && !relayCandidate && relayError ? ` (ICE ${relayError})` : "";
      return `호스트 승인 후 원격 연결에 실패했습니다. ${reason}${code}`;
    };
    let answered = false;
    let connected = false;
    pc.onicecandidate = ({ candidate }) => {
      if (candidate?.candidate && localCandidates.length < 64) {
        if (candidate.type === "relay") relayCandidate = true;
        localCandidates.push(candidate.toJSON());
        notifyCandidate?.();
      }
    };
    pc.onicecandidateerror = (event) => {
      if (/^turns?:/i.test(event.url)) relayError = event.errorCode;
    };
    const tr = pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });
    this.soundChannel.onopen = () => { if (this.audible) this.soundChannel.send("on"); };
    this.soundChannel.onmessage = this.soundUnavailable;
    this.soundChannel.onclose = this.soundUnavailable;
    const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs;
    if (!codecs?.some((c) => c.mimeType.toLowerCase() === "video/h264"))
      throw Error("H.264 디코딩을 지원하는 브라우저가 필요합니다.");
    // Preserve retransmission formats and keep H.264 available to older hosts.
    if (tr.setCodecPreferences) {
      const av1 = options.preferAV1 ? codecs.filter(c => c.mimeType.toLowerCase() === "video/av1" &&
        !/(^|;)\s*profile=(?!0(?:\s*(?:;|$)))/i.test(c.sdpFmtpLine ?? "")) : [];
      const hevc = iPadViewer && options.preferHEVC ? codecs.filter(c => c.mimeType.toLowerCase() === "video/h265") : [];
      const fallback = codecs.filter(c => ["video/h264", "video/rtx", "video/red", "video/ulpfec", "video/flexfec-03"].includes(c.mimeType.toLowerCase()));
      try { tr.setCodecPreferences([...av1, ...hevc, ...fallback]); }
      catch (error) {
        if (!av1.length && !hevc.length) throw error;
        try { tr.setCodecPreferences([...hevc, ...fallback]); }
        catch { tr.setCodecPreferences(fallback); }
      }
    }
    this.video.addEventListener("pause", this.resumeVideo);
    document.addEventListener("visibilitychange", this.resetPlaybackEvidence);
    pc.ontrack = (e) => {
      if (this.closed) return;
      if (e.track.kind === "audio") {
        this.audioTrack = e.track;
        if (this.audible) this.playSound();
        return;
      }
      if ("jitterBufferTarget" in e.receiver) {
        try { e.receiver.jitterBufferTarget = 0; } catch { /* Keep the browser's automatic target. */ }
      }
      const receiver = e.receiver as RTCRtpReceiver & { playoutDelayHint?: number };
      if ("playoutDelayHint" in receiver) {
        try { receiver.playoutDelayHint = 0; } catch { /* Older browsers may expose a read-only hint. */ }
      }
      this.video.srcObject = new MediaStream([e.track]);
      this.lastVideoFrame = performance.now();
      this.playVideo();
    };
    this.control.onopen = () => {
      if (this.relativePointer && !this.viewOnly) this.control.send("pointer-relative");
      if (this.motion.readyState === "closed") this.retryMotion();
      connected = true;
      clearTimeout(this.connectionTimer);
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = undefined;
      this.status("연결됨");
      this.statsTimer = window.setInterval(async () => {
        if (this.closed) return;
        this.resumeVideo();
        if (this.measuring) return;
        this.measuring = true;
        try { await this.measure(); } catch { /* Statistics may be unavailable during ICE recovery. */ }
        finally { this.measuring = false; }
      }, 1000);
      this.touchAckTimer=window.setTimeout(()=>this.touchStatus("터치 확인을 지원하지 않는 호스트입니다. 최신 Windows 호스트를 실행하세요."),3500);
    };
    this.control.onmessage=({data})=>{
      if (data === "video-diagnostics" || data === "video-diagnostics-v2") {
        this.videoDiagnostics = true;
        if (data === "video-diagnostics-v2") this.extendedVideoDiagnostics = true;
      }
      else if (data === "touch-independent") this.independentTouch = true;
      else if (data === "ime-korean") this.imeStatus("한글 입력");
      else if (data === "ime-english") this.imeStatus("영문 입력");
      else if (data === "ime-toggled") this.imeStatus("한/영 전환");
      else if (data === "ime-error") this.imeStatus("Windows가 한/영 키를 받지 못했습니다.");
      else if (data === "ime-layout-error") this.imeStatus("Windows에서 한국어 입력기를 선택할 수 없습니다.");
      else if (data === "input-elevation-required") this.inputWarning("이 창을 조작하려면 호스트 PC에서 Desklink를 관리자 권한으로 실행하고 다시 연결하세요.");
      else if (data === "ice-route:host relay") this.hostRelayRoute = "호스트 중계";
      else if (data === "ice-route:host and external relay") this.hostRelayRoute = "호스트 · 외부 중계";
      else if (data === "ice-route:direct" || data === "ice-route:external relay") this.hostRelayRoute = undefined;
      else if (typeof data === "string" && data.startsWith("input-desktop-")) this.handleDesktopStatus(data);
      else if(data==="display-ready" || data==="display-invalid" || data==="mouse-error"){
        this.touchStatus(data==="display-ready" ? "" :
          data==="display-invalid" ? "Windows 화면이 바뀌어 입력 대상을 다시 찾는 중입니다." : "Windows가 마우스 입력을 거부했습니다.");
      } else if(data==="pen-injected" || data==="pen-error"){
        clearTimeout(this.touchAckTimer);
        this.touchStatus(data==="pen-error"?"Windows가 펜 입력을 거부했습니다.":"");
      } else if(data==="touch-ready" || data==="touch-injected" || data==="touch-error"){
        clearTimeout(this.touchAckTimer);
        this.touchStatus(data==="touch-error"?"Windows가 터치 입력을 거부했습니다.":"");
      }
    };
    this.control.onclose = () => this.close("호스트와의 제어 연결이 종료되었습니다.");
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.close(answered && !connected ? connectionFailure() :
          "PC까지 연결 가능한 네트워크 경로를 찾지 못했습니다. 다른 네트워크에서 다시 시도하세요.");
      } else if (pc.connectionState === "disconnected") {
        this.resetPlaybackEvidence();
        this.status("네트워크 재연결 중");
        this.disconnectTimer ??= window.setTimeout(
          () => {
            if (pc.connectionState === "disconnected") this.close("네트워크 연결이 끊겼습니다.");
            this.disconnectTimer = undefined;
          },
          30000,
        );
      } else if (
        pc.connectionState === "connected" &&
        this.control.readyState === "open"
      ) {
        if (this.disconnectTimer !== undefined) this.resetPlaybackEvidence();
        if (this.motion.readyState === "closed") this.retryMotion();
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = undefined;
        this.status("연결됨");
      }
    };
    if (trickle) this.status("인증 및 연결 설정 확인 중");
    const [description, config] = await Promise.all([
      pc.createOffer(),
      trickle ? cloud("ice-config", { device: code }) : undefined,
    ]);
    if (this.closed) return;
    if (config) pc.setConfiguration({ iceServers: config.iceServers });
    await pc.setLocalDescription(description);
    if (!trickle && pc.iceGatheringState !== "complete")
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timeout);
          pc.onicegatheringstatechange = null;
          resolve();
        };
        const timeout = window.setTimeout(finish, 4000);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") finish();
        };
      });
    if (this.closed) return;
    if (!trickle && !pc.localDescription?.sdp.includes("a=candidate:"))
      throw Error("연결에 사용할 로컬 네트워크 주소가 없습니다.");
    const offer = {
      version: 1,
      trickle,
      SDP: trickle ? description : pc.localDescription,
      quality: { ...settings(this.options, this.video), playoutDelayMs: this.options.playoutDelayMs },
    };
    this.av1Offered = /^a=rtpmap:\d+\s+AV1\/90000(?:\s|$)/im.test(offer.SDP?.sdp ?? "");
    const protectOffer = (view: boolean) => {
      if (peerKey) return secureOffer(peerKey, "local", view, offer.SDP!.sdp!, offer.quality, trickle);
      if (!onlineApp) throw Error("직접 연결에 호스트 초대 코드가 필요합니다.");
      return { SDP: offer.SDP!, answer: (desc: RTCSessionDescriptionInit) => {
        if (desc.type !== "answer") throw Error("호스트 응답 형식이 올바르지 않습니다.");
        return desc;
      } };
    };
    let negotiation = await protectOffer(false);
    const wireOffer = () => ({ version: 1, trickle, SDP: negotiation.SDP, ...(!peerKey && {quality: offer.quality}) });
    if (this.closed) return;
    if (onlineApp) {
      try {
        this.remote = (await cloud("offer", { device: code, offer: wireOffer() })).session;
      } catch (error) {
        if (this.closed || !(error instanceof DeviceBusy)) throw error;
        const choice = await chooseConflict(error);
        if (this.closed || choice === "cancel") throw error;
        const action = choice === "replace" ? { replace: error.replaceSession } : { mode: choice };
        negotiation = await protectOffer(choice === "view");
        if (this.closed) return;
        this.remote = (await cloud("offer", { device: code, offer: wireOffer(), ...action })).session;
        this.sharedCursor = choice === "join";
        if (this.sharedCursor) this.sharedCursorChanged?.();
        if (choice === "view") {
          this.viewOnly = true;
          onViewOnly();
        }
      }
      if (this.closed) {
        await cloud("close", { session: this.remote });
        return;
      }
      this.status("호스트 응답 대기 중");
      this.connectionTimer = window.setTimeout(() => this.close("호스트가 응답하지 않았습니다. Windows 호스트의 실행 상태와 연결 승인 창을 확인하세요."), 60000);
      let sent = 0;
      let lastSignal = performance.now();
      let retryDelay = 0;
      let polling = false;
      const received = new Set<string>();
      const signalTimeLeft = () => lastSignal + (connected ? 20000 : 10000) - performance.now();
      const schedule = (delay: number) => {
        clearTimeout(this.timer);
        this.timer = window.setTimeout(poll, delay);
      };
      notifyCandidate = () => {
        if (!this.closed && !polling && retryDelay === 0) schedule(0);
      };
      const poll = async () => {
        if (this.closed || polling) return;
        polling = true;
        try {
          const timeLeft = signalTimeLeft();
          if (retryDelay && timeLeft <= 0) {
            this.close("연결 서버가 응답하지 않습니다.");
            return;
          }
          const candidates = localCandidates.slice(sent);
          const msg = await cloud("state", {
            session: this.remote,
            candidates,
          }, retryDelay ? Math.max(1, Math.min(8000, Math.ceil(timeLeft))) : 8000);
          if (this.closed) return;
          if (msg.sharedInput === true && !this.sharedCursor) {
            this.sharedCursor = true;
            this.pendingPointer = undefined;
            this.sharedCursorChanged?.();
          }
          sent += candidates.length;
          lastSignal = performance.now();
          retryDelay = 0;
          if (msg.ended) {
            const message = msg.ended === "viewer-key" ? "호스트가 계정 연결을 확인하지 못했습니다. Windows 호스트를 업데이트하고 등록 계정을 확인하세요."
              : msg.ended === "approval-timeout" ? "Windows에서 45초 안에 연결을 승인하지 않았습니다."
              : msg.ended === "approval-busy" ? "Windows에서 다른 연결의 승인을 기다리고 있습니다. 잠시 후 다시 연결하세요."
              : "Windows에서 연결을 거절했습니다.";
            this.close(message);
            return;
          }
          if (!answered && msg.answer) {
            await pc.setRemoteDescription(await negotiation.answer(msg.answer));
            if (this.closed) return;
            answered = true;
            clearTimeout(this.connectionTimer);
            if (!connected) {
              this.status("호스트 응답 수신 · 네트워크 연결 중");
              this.connectionTimer = window.setTimeout(() => this.close(connectionFailure()), 25000);
            }
          }
          if (answered && Array.isArray(msg.candidates)) {
            for (const c of msg.candidates as RTCIceCandidateInit[]) {
              const key = JSON.stringify([
                c.sdpMid,
                c.sdpMLineIndex,
                c.candidate,
              ]);
              if (received.has(key)) continue;
              received.add(key);
              // Other candidates can still connect the peer if this one is rejected.
              await pc.addIceCandidate(c).catch(() => {});
            }
          }
          if (!this.closed)
            schedule(sent < localCandidates.length ? 0 : connected ? 2500 : answered ? 200 : 300);
        } catch (e) {
          if (this.closed) return;
          const transient = e instanceof TypeError || e instanceof SignalingUnavailable ||
            (e instanceof DOMException && e.name === "TimeoutError");
          const remaining = signalTimeLeft();
          if (transient && remaining > 0) {
            const backoff = retryDelay ? Math.min(retryDelay * 2, 1500) : 150;
            retryDelay = Math.max(backoff, e instanceof SignalingUnavailable ? e.retryAfterMs : 0);
            if (retryDelay < remaining) schedule(retryDelay);
            else this.timer = window.setTimeout(() => this.close("연결 서버가 응답하지 않습니다."), remaining);
            return;
          }
          this.close(answered && !connected && e instanceof CloudSessionEnded ? connectionFailure() :
            !answered && e instanceof CloudSessionEnded ? "호스트에서 연결 요청을 종료했습니다. Windows의 승인 상태를 확인하세요." :
            e instanceof Error ? e.message : "연결 종료");
        } finally {
          polling = false;
        }
      };
      await poll();
      return;
    }
    if (!peerKey) throw Error("직접 연결 초대 코드가 필요합니다.");
    const ws = (this.ws = new WebSocket(
      (location.protocol === "https:" ? "wss://" : "ws://") +
        location.host +
        "/session",
      ["desklink.v1", peerKey.proof],
    ));
    this.connectionTimer = window.setTimeout(() => this.close("호스트가 응답하지 않았습니다."), 60000);
    ws.onopen = () => ws.send(JSON.stringify(wireOffer()));
    ws.onmessage = async (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.error) this.close(msg.error);
        else if (msg.pending) this.status("호스트 승인 대기 · " + msg.pending);
        else if (typeof msg.hostName === "string" && msg.hostName.length <= 253) this.hostName(msg.hostName);
        else if (msg.answer) {
          await pc.setRemoteDescription(await negotiation.answer(msg.answer));
        }
      } catch {
        this.close("세션 협상에 실패했습니다.");
      }
    };
    ws.onclose = () => {
      if (!connected) this.close("호스트와의 연결이 종료되었습니다.");
    };
    ws.onerror = () => {
      if (!connected) this.close("호스트에 연결할 수 없습니다.");
    };
  }
  moveGameMouse(x: number, y: number) {
    this.queueRelativeInput(6, x, y);
  }
  scroll(wheelUnits: number, position?: readonly [number, number]) {
    const point = position && (position[0] | (position[1] << 16));
    if (this.relativeInput.op === 4 && (this.wheelPoint !== point || this.relativeInput.y * wheelUnits < 0))
      this.flushRelativeInput(true);
    this.wheelPoint = point;
    this.queueRelativeInput(4, 0, wheelUnits);
  }
  private queueRelativeInput(op: 4 | 6, x: number, y: number) {
    if (this.closed || this.viewOnly || this.desktopBlocked || this.displayTransition || this.pendingInputRelease ||
        this.control.readyState !== "open" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const motion = this.relativeInput;
    if (op !== motion.op) {
      this.flushRelativeInput(true);
      motion.x = motion.y = 0;
      motion.op = op;
    }
    const now = performance.now();
    if (now >= this.motionExpires) {
      motion.x = motion.y = 0;
      this.motionExpires = Infinity;
    }
    motion.x = Math.max(-32768, Math.min(32768, motion.x + x));
    motion.y = Math.max(-32768, Math.min(32768, motion.y + y));
    // Coalesce a congested wheel only up to one Windows report. Send before
    // changing the anchor, reversing direction or crossing a key/button edge.
    if (op === 4 && this.control.bufferedAmount > wheelBufferBytes && Math.abs(motion.y) < 1200) {
      this.motionExpires = Math.min(this.motionExpires, now + 100);
      return;
    }
    if (op === 6 && this.control.bufferedAmount > this.motionLimit) {
      this.motionExpires = Math.min(this.motionExpires, now + 32);
      return;
    }
    this.flushRelativeInput();
  }
  private flushRelativeInput(beforeControl = false) {
    const motion = this.relativeInput;
    const now = performance.now();
    if (now >= this.motionExpires || this.desktopBlocked || this.pendingInputRelease) {
      motion.x = motion.y = 0;
      this.motionExpires = Infinity;
      return;
    }
    const x = Math.trunc(motion.x), y = Math.trunc(motion.y);
    motion.x -= x;
    motion.y -= y;
    // Keep each report within the Windows input helper's relative movement limit.
    const limit = motion.op === 4 ? 1200 : 2048;
    const count = Math.ceil(Math.max(Math.abs(x), Math.abs(y)) / limit);
    let previousX = 0, previousY = 0;
    for (let i = 1; i <= count && !this.closed; i++) {
      if (motion.op === 6 && this.control.bufferedAmount > this.motionLimit) {
        if (!beforeControl) {
          // Retain only fresh, unsent deltas. A button or key is an ordering
          // boundary and must never be followed by an older camera movement.
          motion.x += x - previousX;
          motion.y += y - previousY;
          this.motionExpires = Math.min(this.motionExpires, now + 32);
          return;
        }
        motion.x = motion.y = 0;
        break;
      }
      const nextX = Math.round(x * i / count), nextY = Math.round(y * i / count);
      const anchored = motion.op === 4 && this.wheelPoint !== undefined;
      this.send(motion.op, anchored ? this.wheelPoint : nextX - previousX, nextY - previousY, Number(anchored));
      previousX = nextX;
      previousY = nextY;
    }
    this.motionExpires = Infinity;
  }
  send(op: number, x = 0, y = 0, flags = 0) {
    if (this.viewOnly || (this.displayTransition && op !== 5)) return;
    const separateTouch = op === 8 && (flags & touchKeepsMousePosition) !== 0;
    if (separateTouch && !this.independentTouch) flags &= ~touchKeepsMousePosition;
    if (op === 5) {
      this.relativeButtons = 0;
      this.pendingTouchMoves.clear();
      this.relativeInput = { op: 6, x: 0, y: 0 };
      this.motionExpires = Infinity;
    } else if (!separateTouch && op !== 4 && op !== 6 && (op !== 1 || this.relativeInput.op === 4) &&
        this.motionExpires !== Infinity) {
      this.flushRelativeInput(true);
    }
    const dc = op === 1 ? this.motion : this.control;
    if (op === 1 || op === 2 || op === 5 || op === 6 || op === 13 ||
        (op === 8 && !(flags & touchKeepsMousePosition)) ||
        (op === 4 && flags === 1)) this.pendingPointer = undefined;
    if (this.desktopBlocked) return;
    if (this.pendingInputRelease) return;
    if (dc.readyState !== "open") {
      if (op === 1 && dc.readyState === "connecting" && this.motionFailures > 0)
        this.pendingPointer = { x, y };
      return;
    }
    if (op === 8) {
      const slot = (flags & ~touchKeepsMousePosition) >> 2;
      if ((flags & 3) === 1 && dc.bufferedAmount > dc.bufferedAmountLowThreshold) {
        this.pendingTouchMoves.set(slot, { x, y, flags });
        return;
      }
      this.pendingTouchMoves.delete(slot);
    }
    if (op === 1 && dc.bufferedAmount > dc.bufferedAmountLowThreshold) {
      this.pendingPointer = { x, y };
      return;
    }
    // Direct relative reports also leave room for buttons, keys and release.
    if (op === 6 && dc.bufferedAmount > this.motionLimit) return;
    if (dc.bufferedAmount > 65536) {
      if (op !== 1) {
        this.pendingInputRelease = true;
        this.inputWarning("입력 채널이 밀렸습니다. 대기가 줄면 눌린 입력을 해제합니다.");
      }
      return;
    }
    const b = new DataView(new ArrayBuffer(16));
    b.setUint8(0, 1);
    b.setUint8(1, op);
    b.setUint8(2, flags);
    b.setUint32(4, ++this.seq, true);
    b.setInt32(8, x, true);
    b.setInt32(12, y, true);
    dc.send(b.buffer);
    if (op === 7) {
      const bit = 1 << (flags >> 1);
      this.relativeButtons = flags & 1 ? this.relativeButtons | bit : this.relativeButtons & ~bit;
    }
    return true;
  }
  private async measure() {
    const report = await this.pc.getStats();
    if (this.closed) return;
    const m: Metrics = {};
    if (this.hostRate && performance.now() - this.hostRate.receivedAt <= 3000)
      m.hostMbps = this.hostRate.mbps;
    let relayProtocol: string | undefined;
    let networkSample: typeof this.networkSample;
    report.forEach((r) => {
      if (r.type === "transport" && r.selectedCandidatePairId) {
        if (r.dtlsState === "connected") {
          m.dtlsCipher = r.dtlsCipher;
          m.srtpCipher = r.srtpCipher;
        }
        const pair = report.get(r.selectedCandidatePairId);
        if (pair) {
          if (typeof pair.bytesReceived === "number" && typeof pair.timestamp === "number")
            networkSample = { id: pair.id, time: pair.timestamp, bytes: pair.bytesReceived };
          const local = report.get(pair.localCandidateId);
          const remote = report.get(pair.remoteCandidateId);
          if (local?.candidateType === "relay" && ["udp", "tcp", "tls", "dtls"].includes(local.relayProtocol))
            relayProtocol = local.relayProtocol;
          if (local?.candidateType && remote?.candidateType)
            m.route = [local, remote].some(c => c.candidateType === "relay") ?
              this.hostRelayRoute ?? "중계 연결" : "직접 연결";
        }
        if (pair?.currentRoundTripTime != null)
          m.rtt = 1000 * pair.currentRoundTripTime;
      }
    });
    const previousNetwork = this.networkSample;
    if (networkSample && previousNetwork && networkSample.id === previousNetwork.id &&
        networkSample.time > previousNetwork.time && networkSample.bytes >= previousNetwork.bytes)
      m.networkMbps = (networkSample.bytes - previousNetwork.bytes) * 0.008 / (networkSample.time - previousNetwork.time);
    this.networkSample = networkSample;
    report.forEach((r) => {
      if (r.type === "inbound-rtp" && r.kind === "video") {
        if (r.codecId) m.codec = report.get(r.codecId)?.mimeType?.split("/")[1];
        if (this.av1Requested && m.codec && m.codec.toLowerCase() !== "av1")
          m.av1Fallback = this.av1Offered ? "answer" : "offer";
        const presented = presentedFrameCount(this.video);
        m.width = r.frameWidth;
        m.height = r.frameHeight;
        m.dropped = r.framesDropped;
        if (r.jitter != null) m.jitter = 1000 * r.jitter;
        if (r.framesDecoded > 0 && r.totalDecodeTime != null)
          m.decode = (1000 * r.totalDecodeTime) / r.framesDecoded;
        if (r.jitterBufferEmittedCount > 0 && r.jitterBufferDelay != null)
          m.buffer = (1000 * r.jitterBufferDelay) / r.jitterBufferEmittedCount;
        const lost = Math.max(0, r.packetsLost);
        if (lost + r.packetsReceived > 0)
          m.loss = (100 * lost) / (lost + r.packetsReceived);
        if (this.prev && r.ssrc === this.prev.ssrc && r.timestamp > this.prev.time && r.bytesReceived >= this.prev.bytes) {
          const dt = r.timestamp - this.prev.time;
          m.mbps = ((r.bytesReceived - this.prev.bytes) * 0.008) / dt;
          const decoded = Number.isSafeInteger(r.framesDecoded) && Number.isSafeInteger(this.prev.frames) &&
            r.framesDecoded >= this.prev.frames ? r.framesDecoded - this.prev.frames : undefined;
          if (decoded !== undefined) m.fps = decoded * 1000 / dt;
          if (decoded !== undefined && decoded > 0 && typeof r.totalDecodeTime === "number" && this.prev.decodeTime !== undefined)
            m.recentDecode = Math.max(0, 1000 * (r.totalDecodeTime - this.prev.decodeTime) / decoded);
          if (typeof r.framesReceived === "number" && this.prev.receivedFrames !== undefined)
            m.receivedFPS = Math.max(0, r.framesReceived - this.prev.receivedFrames) * 1000 / dt;
          if (presented !== undefined && this.prev.presentedFrames !== undefined && presented >= this.prev.presentedFrames)
            m.presentedFPS = (presented - this.prev.presentedFrames) * 1000 / dt;
          if (decoded !== undefined) this.checkPlayback(decoded, m.presentedFPS);
          const dropped = Math.max(0, lost - this.prev.lost);
          const delivered = Math.max(0, r.packetsReceived - this.prev.packets);
          const emitted = r.jitterBufferEmittedCount - this.prev.emitted;
          if (emitted > 0)
            m.recentBuffer = Math.max(0, 1000 * (r.jitterBufferDelay - this.prev.bufferDelay) / emitted);
          if (delivered + dropped > 0) m.recentLoss = 100 * dropped / (delivered + dropped);
          if (this.videoDiagnostics && this.tuning.readyState === "open" && this.tuning.bufferedAmount < 2048 &&
              dt >= 100 && dt <= 10000) {
            const round = (value?: number) => value === undefined ? undefined : Math.max(0, Math.round(value));
            const delta = (value: unknown, previous?: number) =>
              typeof value === "number" && Number.isSafeInteger(value) && previous !== undefined && value >= previous ?
                value - previous : undefined;
            const bufferAverage = (current?: number, previous?: number) =>
              emitted > 0 && current !== undefined && previous !== undefined ?
                round(1000 * (current - previous) / emitted) : undefined;
            const delays = this.presentationDelays.sort((a, b) => a - b);
            this.presentationDelays = [];
            const videoStats = {
              intervalMs: Math.round(dt),
              received: round(m.receivedFPS === undefined ? undefined : m.receivedFPS * dt / 1000),
              decoded: round(decoded),
              presented: round(m.presentedFPS === undefined ? undefined : m.presentedFPS * dt / 1000),
              lost: dropped,
              packets: delivered,
              packetsLostTotal: Number.isSafeInteger(r.packetsLost) ? r.packetsLost : undefined,
              retransmittedPacketsReceived: typeof r.retransmittedPacketsReceived === "number" &&
                this.prev.retransmittedPackets !== undefined ?
                round(r.retransmittedPacketsReceived - this.prev.retransmittedPackets) : undefined,
              rttMs: round(m.rtt),
              bufferMs: round(m.recentBuffer),
              bufferTargetMs: bufferAverage(r.jitterBufferTargetDelay, this.prev.bufferTarget),
              bufferMinimumMs: bufferAverage(r.jitterBufferMinimumDelay, this.prev.bufferMinimum),
              relayProtocol,
              decodeMs: round(m.recentDecode),
              presentationP95Ms: round(delays[Math.ceil(delays.length * 0.95) - 1]),
              presentationSamples: delays.length || undefined,
              width: round(r.frameWidth),
              height: round(r.frameHeight),
              droppedFrames: r.framesDropped === undefined || this.prev.droppedFrames === undefined ?
                undefined : round(r.framesDropped - this.prev.droppedFrames),
              freezes: r.freezeCount === undefined || this.prev.freezes === undefined ?
                undefined : round(r.freezeCount - this.prev.freezes),
              hidden: document.hidden,
            };
            const gapDetails = this.displayGapMs === undefined ? {} : {
              displayGapMs: round(this.displayGapMs), displayGaps: this.displayGaps,
            };
            this.displayGapMs = undefined;
            this.displayGaps = 0;
            const extended = this.extendedVideoDiagnostics ? {
              packetsDiscarded: delta(r.packetsDiscarded, this.prev.discardedPackets),
              packetAgeMs: typeof r.lastPacketReceivedTimestamp === "number" &&
                r.lastPacketReceivedTimestamp > 0 && r.timestamp - r.lastPacketReceivedTimestamp <= 10000 ?
                round(r.timestamp - r.lastPacketReceivedTimestamp) : undefined,
              jitterMs: round(m.jitter),
              nacks: delta(r.nackCount, this.prev.nackCount),
              plis: delta(r.pliCount, this.prev.pliCount),
              keyframesDecoded: delta(r.keyFramesDecoded, this.prev.keyframesDecoded),
              bufferFrames: Number.isSafeInteger(emitted) && emitted >= 0 ? emitted : undefined,
            } : {};
            const sample = JSON.stringify({ videoStats: { ...videoStats, ...gapDetails, ...extended } });
            this.tuning.send(sample.length <= (this.extendedVideoDiagnostics ? 1024 : 512) ? sample : JSON.stringify({ videoStats }));
          }
          const now = performance.now();
          // An idle desktop can send no frames for a long time. Treat a trickle
          // of decoded frames as a stall only during substantial video traffic.
          const observing = !document.hidden && !this.desktopBlocked && this.pc.connectionState === "connected" &&
            decoded !== undefined;
          const stuck = decoded === 0 || (this.options.fps >= 10 && m.fps !== undefined && m.fps <= 2 && m.mbps >= 8);
          if (this.refreshAttempts) {
            const resumed = observing && !stuck && (m.presentedFPS === undefined || m.presentedFPS > 0);
            this.resumedSamples = resumed ? this.resumedSamples + 1 : 0;
            if (this.resumedSamples >= 3) {
              this.refreshAttempts = 0;
              this.resumedSamples = 0;
            }
          }
          if (observing && r.bytesReceived > this.prev.bytes && stuck) {
            this.stalledSince ??= now;
            if (now - this.stalledSince >= 1000 && this.recoverVideo()) {
              this.stalledSince = undefined;
            }
          } else {
            this.stalledSince = undefined;
          }
        }
        this.prev = {
          bytes: r.bytesReceived,
          time: r.timestamp,
          frames: r.framesDecoded,
          droppedFrames: r.framesDropped,
          freezes: r.freezeCount,
          decodeTime: r.totalDecodeTime,
          receivedFrames: r.framesReceived,
          presentedFrames: presented,
          lost,
          packets: r.packetsReceived,
          retransmittedPackets: r.retransmittedPacketsReceived,
          discardedPackets: r.packetsDiscarded,
          nackCount: r.nackCount,
          pliCount: r.pliCount,
          keyframesDecoded: r.keyFramesDecoded,
          emitted: r.jitterBufferEmittedCount,
          bufferDelay: r.jitterBufferDelay,
          bufferTarget: r.jitterBufferTargetDelay,
          bufferMinimum: r.jitterBufferMinimumDelay,
          ssrc: r.ssrc,
        };
      }
    });
    m.target = this.options.mbps;
    if (!this.closed) this.stats(m);
  }
  close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.finishDeviceTest();
    if (this.control.readyState === "open") {
      try { this.control.send("end-session"); } catch { /* Transport is already closing. */ }
    }
    this.pendingTouchMoves.clear();
    if (this.remote)
      void cloud("close", { session: this.remote }).catch(() => {});
    clearInterval(this.timer);
    clearInterval(this.statsTimer);
    clearTimeout(this.motionRetry);
    clearTimeout(this.connectionTimer);
    clearTimeout(this.disconnectTimer);
    clearTimeout(this.touchAckTimer);
    this.ws?.close();
    this.pc.close();
    this.pending.forEach((req) => {
      clearTimeout(req.timer);
      req.fail(Error("연결 종료"));
    });
    this.pending.clear();
    this.stopSound();
    if (this.audioContext) void this.audioContext.close().catch(() => {});
    this.audioTrack = undefined;
    this.video.removeEventListener("pause", this.resumeVideo);
    document.removeEventListener("visibilitychange", this.resetPlaybackEvidence);
    this.video.srcObject = null;
    this.end(reason);
  }
}

export type ViewerSession = Pick<Session,
  "start" | "close" | "configure" | "tool" | "sound" | "send" | "moveGameMouse" | "scroll" |
  "recoverVideo" | "videoPresented"> & { readonly sharedCursor?: boolean; readonly keepsTouchAlive?: boolean;
    readonly securePrompt?: boolean; setRelativePointer?(relative: boolean): void };
