import { cloud, iPadApp, iPadViewer, onlineApp, settings, defaults, DeviceBusy, CloudSessionEnded, SignalingUnavailable, type Options } from "./cloud";
export type ConnectionChoice = "view" | "replace" | "cancel";
export type Metrics = {
  fps?: number;
  receivedFPS?: number;
  presentedFPS?: number;
  mbps?: number;
  rtt?: number;
  width?: number;
  height?: number;
  jitter?: number;
  decode?: number;
  recentDecode?: number;
  recoveryFPS?: number;
  buffer?: number;
  dropped?: number;
  loss?: number;
  target?: number;
  route?: string;
  recentLoss?: number;
  recentBuffer?: number;
  codec?: string;
  av1Fallback?: "offer" | "answer";
};
export class Session {
  private pc = new RTCPeerConnection(
    onlineApp ? { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] } : {},
  );
  private tuning = this.pc.createDataChannel("quality", { ordered: true });
  private remote = "";
  private lastGameMove = -Infinity;
  private viewOnly = false;
  private av1Requested = false;
  private av1Offered = false;
  private options = defaults;
  private lastQuality = "";
  private target = defaults.mbps;
  private lastAdapt = 0;
  private badIntervals = 0;
  private stableSince?: number;
  private cutDuringLoss = false;
  private lastCongestion = -Infinity;
  private congestedAt?: number;
  private provenRate?: number;
  private lowBuffer?: number;
  private lowRTT?: number;
  private selectedPair?: string;
  private queueSamples = 0;
  private slowFrameSamples = 0;
  private recoveryFPS?: number;
  private encoderStableSince?: number;
  private stalledSince?: number;
  private lastRefresh = -Infinity;
  recoverVideo() {
    if (performance.now() - this.lastRefresh < 15000) return false;
    return this.configure(this.options, true);
  }
  configure(value: Options, force = false) {
    if (!value.adaptive || value.fps !== this.options.fps) {
      this.recoveryFPS = undefined;
      this.slowFrameSamples = 0;
      this.encoderStableSince = undefined;
    }
    if (
      value.mbps !== this.options.mbps ||
      value.adaptive !== this.options.adaptive
    ) {
      this.target = value.adaptive
        ? Math.min(value.mbps, this.options.adaptive ? this.target : defaults.mbps)
        : value.mbps;
      this.badIntervals = 0;
      this.stableSince = undefined;
      this.cutDuringLoss = false;
      this.lastAdapt = performance.now();
      this.provenRate = undefined;
    }
    this.options = value;
    const quality = { ...settings(value, this.video), mbps: this.target, fps: this.recoveryFPS ?? value.fps };
    const encoded = JSON.stringify(quality);
    if (
      this.tuning.readyState === "open" &&
      (force || encoded !== this.lastQuality)
    ) {
      this.tuning.send(JSON.stringify({ ...quality, refresh: force }));
      this.lastRefresh = performance.now();
      this.lastQuality = encoded;
      return true;
    }
    return false;
  }
  private ws?: WebSocket;
  private control = this.pc.createDataChannel("control", { ordered: true });
  private motion = this.pc.createDataChannel("motion", {
    ordered: false,
    maxRetransmits: 0,
  });
  private pendingPointer?: { x: number; y: number };
  private gameMotion = { x: 0, y: 0, timer: 0 };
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
  tool(action: string, enabled = false, text = ""): Promise<string> {
    if (this.tools.readyState !== "open")
      return Promise.reject(Error("이 기능은 업데이트된 호스트가 필요합니다."));
    const id = ++this.requestID;
    return new Promise((done, fail) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        fail(Error("호스트 응답 시간이 초과되었습니다."));
      }, action==="virtual-count" ? 22000 : action==="select-output" ? 12000 : 7000);
      this.pending.set(id, { done, fail, timer });
      try {
        this.tools.send(JSON.stringify({ id, action, enabled, text }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        fail(error instanceof Error ? error : Error("호스트에 요청을 보내지 못했습니다."));
      }
    });
  }
  private player = new Audio();
  private audible = false;
  sound(enabled: boolean) {
    if (this.soundChannel.readyState !== "open") return false;
    this.audible = enabled;
    this.player.muted = !enabled;
    if (enabled) void this.player.play().catch(() => {});
    this.soundChannel.send(enabled ? "on" : "off");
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
    decodeTime?: number;
    receivedFrames?: number;
    presentedFrames?: number;
    lost: number;
    packets: number;
    emitted: number;
    bufferDelay: number;
    ssrc: number;
  };
  constructor(
    private video: HTMLVideoElement,
    private status: (s: string) => void,
    private end: (s: string) => void,
    private stats: (m: Metrics) => void,
    private soundFailed: () => void,
    private switchState: (action: string, enabled: boolean) => void,
    private touchStatus:(status:string)=>void,
    private hostName: (name: string) => void,
    private imeStatus: (status: string) => void,
    private inputWarning: (status: string) => void,
  ) {
    this.motion.bufferedAmountLowThreshold = 64;
    this.motion.onbufferedamountlow = () => {
      const latest = this.pendingPointer;
      this.pendingPointer = undefined;
      if (latest) this.send(1, latest.x, latest.y);
    };
  }
  async start(code: string, options: Options, chooseConflict: (busy: DeviceBusy) => Promise<ConnectionChoice>,
              onViewOnly: () => void) {
    this.options = options;
    this.av1Requested = options.preferAV1;
    this.target = options.adaptive ? Math.min(defaults.mbps, options.mbps) : options.mbps;
    this.lastAdapt = performance.now();
    this.tuning.onopen = () => this.configure(this.options);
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
    this.player.autoplay = true;
    this.player.srcObject = new MediaStream();
    this.soundChannel.onmessage = () => {
      this.audible = false;
      this.player.muted = true;
      this.soundFailed();
    };
    const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs;
    if (!codecs?.some((c) => c.mimeType.toLowerCase() === "video/h264"))
      throw Error("H.264 디코딩을 지원하는 브라우저가 필요합니다.");
    // Preserve retransmission formats and keep H.264 available to older hosts.
    if (tr.setCodecPreferences) {
      const av1 = options.preferAV1 ? codecs.filter(c => c.mimeType.toLowerCase() === "video/av1" &&
        !/(^|;)\s*profile=(?!0(?:\s*(?:;|$)))/i.test(c.sdpFmtpLine ?? "")) : [];
      const hevc = iPadViewer && options.preferHEVC ? codecs.filter(c => c.mimeType.toLowerCase() === "video/h265") : [];
      const fallback = codecs.filter(c => ["video/h264", "video/rtx", "video/red", "video/ulpfec"].includes(c.mimeType.toLowerCase()));
      try { tr.setCodecPreferences([...av1, ...hevc, ...fallback]); }
      catch (error) {
        if (!av1.length && !hevc.length) throw error;
        try { tr.setCodecPreferences([...hevc, ...fallback]); }
        catch { tr.setCodecPreferences(fallback); }
      }
    }
    pc.ontrack = (e) => {
      if (e.track.kind === "audio") {
        (this.player.srcObject as MediaStream).addTrack(e.track);
        this.player.muted = !this.audible;
        if (this.audible)
          void this.player.play().catch(() => {
            if (!this.closed && this.audible) {
              this.sound(false);
              this.soundFailed();
            }
          });
        return;
      }
      if ("jitterBufferTarget" in e.receiver) {
        try { e.receiver.jitterBufferTarget = 0; } catch { /* Keep the browser's automatic target. */ }
      }
      this.video.srcObject = new MediaStream([e.track]);
      this.video.play().catch(() => this.close("영상 재생에 실패했습니다."));
    };
    this.control.onopen = () => {
      connected = true;
      clearTimeout(this.connectionTimer);
      this.status("연결됨");
      this.statsTimer = window.setInterval(async () => {
        if (this.measuring || this.closed) return;
        this.measuring = true;
        try { await this.measure(); } catch { /* Statistics may be unavailable during ICE recovery. */ }
        finally { this.measuring = false; }
      }, 1000);
      this.touchAckTimer=window.setTimeout(()=>this.touchStatus("터치 확인을 지원하지 않는 호스트입니다. 최신 Windows 호스트를 실행하세요."),3500);
    };
    this.control.onmessage=({data})=>{
      if (data === "ime-korean") this.imeStatus("한글 입력");
      else if (data === "ime-english") this.imeStatus("영문 입력");
      else if (data === "ime-toggled") this.imeStatus("한/영 전환");
      else if (data === "ime-error") this.imeStatus("Windows가 한/영 키를 받지 못했습니다.");
      else if (data === "input-elevation-required") this.inputWarning("Windows가 관리자 권한 창의 원격 입력을 차단했습니다. PC에서 다른 창으로 전환하면 입력을 다시 사용할 수 있습니다.");
      else if(data==="display-ready" || data==="display-invalid" || data==="mouse-error"){
        this.touchStatus(data==="display-ready" ? "Windows 입력 대상 확인됨" :
          data==="display-invalid" ? "Windows 화면이 바뀌어 입력 대상을 다시 찾는 중입니다." : "Windows가 마우스 입력을 거부했습니다.");
      } else if(data==="pen-injected" || data==="pen-error"){
        clearTimeout(this.touchAckTimer);
        this.touchStatus(data==="pen-injected"?"Windows 네이티브 펜 수신 확인":"Windows가 펜 입력을 거부했습니다.");
      } else if(data==="touch-ready" || data==="touch-injected" || data==="touch-error"){
        clearTimeout(this.touchAckTimer);
        this.touchStatus(data==="touch-injected"?"Windows 네이티브 터치 수신 확인":data==="touch-ready"?"Windows 터치 준비됨":"Windows가 터치 입력을 거부했습니다.");
      }
    };
    pc.onconnectionstatechange = () => {
      clearTimeout(this.disconnectTimer);
      if (pc.connectionState === "failed") {
        this.close(answered && !connected ? connectionFailure() :
          "PC까지 연결 가능한 네트워크 경로를 찾지 못했습니다. 다른 네트워크에서 다시 시도하세요.");
      } else if (pc.connectionState === "disconnected") {
        this.status("네트워크 재연결 중");
        this.disconnectTimer = window.setTimeout(
          () => this.close("네트워크 연결이 끊겼습니다."),
          20000,
        );
      } else if (
        pc.connectionState === "connected" &&
        this.control.readyState === "open"
      ) {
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
      code,
      SDP: trickle ? description : pc.localDescription,
      quality: { ...settings(this.options, this.video), mbps: this.target },
    };
    this.av1Offered = /^a=rtpmap:\d+\s+AV1\/90000(?:\s|$)/im.test(offer.SDP?.sdp ?? "");
    this.lastQuality = JSON.stringify(offer.quality);
    if (onlineApp) {
      try {
        this.remote = (await cloud("offer", { device: code, offer })).session;
      } catch (error) {
        if (this.closed || !(error instanceof DeviceBusy)) throw error;
        const choice = await chooseConflict(error);
        if (this.closed || choice === "cancel") throw error;
        const action = choice === "view" ? { mode: "view" } : { replace: error.replaceSession };
        this.remote = (await cloud("offer", { device: code, offer, ...action })).session;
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
      let sent = 0;
      let lastSignal = performance.now();
      let retryDelay = 0;
      let polling = false;
      const received = new Set<string>();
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
          const candidates = localCandidates.slice(sent);
          const msg = await cloud("state", {
            session: this.remote,
            candidates,
          });
          sent += candidates.length;
          lastSignal = performance.now();
          retryDelay = 0;
          if (this.closed) return;
          if (!answered && msg.answer) {
            await pc.setRemoteDescription(msg.answer);
            if (this.closed) return;
            answered = true;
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
          if (transient && performance.now() - lastSignal < (connected ? 20000 : 10000)) {
            retryDelay = retryDelay ? Math.min(retryDelay * 2, 1500) : 150;
            schedule(retryDelay);
            return;
          }
          this.close(answered && !connected && e instanceof CloudSessionEnded ? connectionFailure() :
            e instanceof Error ? e.message : "연결 종료");
        } finally {
          polling = false;
        }
      };
      await poll();
      return;
    }
    const ws = (this.ws = new WebSocket(
      (location.protocol === "https:" ? "wss://" : "ws://") +
        location.host +
        "/session",
    ));
    ws.onopen = () => ws.send(JSON.stringify(offer));
    ws.onmessage = async (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.error) this.close(msg.error);
        else if (msg.pending) this.status("호스트 승인 대기 · " + msg.pending);
        else if (typeof msg.hostName === "string" && msg.hostName.length <= 253) this.hostName(msg.hostName);
        else if (msg.answer) {
          await pc.setRemoteDescription(msg.answer);
        }
      } catch {
        this.close("세션 협상에 실패했습니다.");
      }
    };
    ws.onclose = () => this.close("호스트와의 연결이 종료되었습니다.");
    ws.onerror = () => this.close("호스트에 연결할 수 없습니다.");
  }
  moveGameMouse(x: number, y: number) {
    if (this.viewOnly || this.control.readyState !== "open" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const motion = this.gameMotion;
    motion.x = Math.max(-32768, Math.min(32768, motion.x + x));
    motion.y = Math.max(-32768, Math.min(32768, motion.y + y));
    if (motion.timer) return;
    const wait = 4 - (performance.now() - this.lastGameMove);
    if (wait <= 0) this.flushGameMouse();
    else motion.timer = window.setTimeout(() => this.flushGameMouse(), wait);
  }
  private flushGameMouse() {
    const motion = this.gameMotion;
    clearTimeout(motion.timer);
    motion.timer = 0;
    const x = Math.trunc(motion.x), y = Math.trunc(motion.y);
    motion.x -= x;
    motion.y -= y;
    if (x || y) this.lastGameMove = performance.now();
    // Keep each report within the Windows input helper's relative movement limit.
    const count = Math.ceil(Math.max(Math.abs(x), Math.abs(y)) / 2048);
    let previousX = 0, previousY = 0;
    for (let i = 1; i <= count && !this.closed; i++) {
      const nextX = Math.round(x * i / count), nextY = Math.round(y * i / count);
      this.send(6, nextX - previousX, nextY - previousY);
      previousX = nextX;
      previousY = nextY;
    }
  }
  send(op: number, x = 0, y = 0, flags = 0) {
    if (this.viewOnly) return;
    if (op === 5) {
      clearTimeout(this.gameMotion.timer);
      this.gameMotion = { x: 0, y: 0, timer: 0 };
      this.lastGameMove = -Infinity;
    } else if (op !== 1 && op !== 6 && this.gameMotion.timer) {
      this.flushGameMouse();
    }
    const dc = op === 1 ? this.motion : this.control;
    if (op === 1 || op === 2 || op === 5) this.pendingPointer = undefined;
    if (dc.readyState !== "open") return;
    if (op === 1 && dc.bufferedAmount > dc.bufferedAmountLowThreshold) {
      this.pendingPointer = { x, y };
      return;
    }
    if (dc.bufferedAmount > 65536) {
      if (op !== 1) this.close("입력 채널이 지연되어 연결을 종료했습니다.");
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
  }
  private async measure() {
    const report = await this.pc.getStats();
    if (this.closed) return;
    const m: Metrics = {};
    report.forEach((r) => {
      if (r.type === "transport" && r.selectedCandidatePairId) {
        const pair = report.get(r.selectedCandidatePairId);
        if (r.selectedCandidatePairId !== this.selectedPair) {
          this.selectedPair = r.selectedCandidatePairId;
          this.lowRTT = undefined;
          this.lowBuffer = undefined;
          this.congestedAt = undefined;
          this.provenRate = undefined;
          this.queueSamples = 0;
          this.lastCongestion = -Infinity;
        }
        if (pair) {
          const local = report.get(pair.localCandidateId);
          const remote = report.get(pair.remoteCandidateId);
          if (local?.candidateType && remote?.candidateType)
            m.route = [local, remote].some(c => c.candidateType === "relay") ? "중계 연결" : "직접 연결";
        }
        if (pair?.currentRoundTripTime != null)
          m.rtt = 1000 * pair.currentRoundTripTime;
      }
    });
    report.forEach((r) => {
      if (r.type === "inbound-rtp" && r.kind === "video") {
        if (r.codecId) m.codec = report.get(r.codecId)?.mimeType?.split("/")[1];
        if (this.av1Requested && m.codec && m.codec.toLowerCase() !== "av1")
          m.av1Fallback = this.av1Offered ? "answer" : "offer";
        const playback = this.video.getVideoPlaybackQuality?.();
        const presented = playback && playback.totalVideoFrames - playback.droppedVideoFrames;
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
          m.fps = ((r.framesDecoded - this.prev.frames) * 1000) / dt;
          const decoded = r.framesDecoded - this.prev.frames;
          if (decoded > 0 && typeof r.totalDecodeTime === "number" && this.prev.decodeTime !== undefined)
            m.recentDecode = Math.max(0, 1000 * (r.totalDecodeTime - this.prev.decodeTime) / decoded);
          if (typeof r.framesReceived === "number" && this.prev.receivedFrames !== undefined)
            m.receivedFPS = Math.max(0, r.framesReceived - this.prev.receivedFrames) * 1000 / dt;
          if (presented !== undefined && this.prev.presentedFrames !== undefined)
            m.presentedFPS = Math.max(0, presented - this.prev.presentedFrames) * 1000 / dt;
          const dropped = Math.max(0, lost - this.prev.lost);
          const delivered = Math.max(0, r.packetsReceived - this.prev.packets);
          const emitted = r.jitterBufferEmittedCount - this.prev.emitted;
          if (emitted > 0)
            m.recentBuffer = Math.max(0, 1000 * (r.jitterBufferDelay - this.prev.bufferDelay) / emitted);
          if (delivered + dropped > 0) m.recentLoss = 100 * dropped / (delivered + dropped);
          const now = performance.now();
          // An idle desktop can send no frames for a long time. Treat a trickle
          // of decoded frames as a stall only during substantial video traffic.
          const stuck = r.framesDecoded === this.prev.frames ||
            (this.options.fps >= 10 && m.fps <= 2 && m.mbps >= 8);
          if (!document.hidden && r.bytesReceived > this.prev.bytes &&
              stuck && this.pc.connectionState === "connected") {
            this.stalledSince ??= now;
            if (now - this.stalledSince >= 2000 && this.recoverVideo()) {
              this.stalledSince = undefined;
            }
          } else {
            this.stalledSince = undefined;
          }
          if (!document.hidden && delivered + dropped >= 50 && dt <= 2500) {
            const loss = m.recentLoss ?? 0;
            const buffer = m.recentBuffer ?? 0;
            const jitter = m.jitter ?? 0;
            if (m.recentBuffer !== undefined)
              this.lowBuffer = Math.min(this.lowBuffer ?? buffer, buffer);
            const rtt = m.rtt;
            if (rtt !== undefined)
              this.lowRTT = Math.min(this.lowRTT ?? rtt, rtt);
            const bufferRising = buffer >= 120 || (buffer >= 45 && buffer - (this.lowBuffer ?? buffer) >= 30);
            const rttRising = rtt !== undefined && rtt - (this.lowRTT ?? rtt) >= 35 && m.mbps >= this.target * 0.55;
            const previousRecoveryFPS = this.recoveryFPS;
            if (this.options.adaptive && this.options.fps > 30 && m.receivedFPS !== undefined) {
              const fps = this.options.fps;
              const encodingLate = m.receivedFPS < fps * 0.7 && m.mbps >= 0.5 && bufferRising && loss < 3 && !rttRising;
              this.slowFrameSamples = encodingLate ? Math.min(3, this.slowFrameSamples + 1) : 0;
              if (this.recoveryFPS === undefined && this.slowFrameSamples >= 3) {
                this.recoveryFPS = Math.max(30, Math.floor(fps * 0.75));
                this.encoderStableSince = undefined;
              } else if (this.recoveryFPS !== undefined) {
                if (m.receivedFPS >= this.recoveryFPS * 0.9 && buffer < 45 && loss < 1 && !rttRising) {
                  this.encoderStableSince ??= now;
                  if (now - this.encoderStableSince >= 20000) {
                    this.recoveryFPS = undefined;
                  }
                } else this.encoderStableSince = undefined;
              }
            }
            this.queueSamples = bufferRising || rttRising ? Math.min(3, this.queueSamples + 1) : 0;
            const delayQueued = this.queueSamples >= 3;
            const queued = delayQueued || (buffer > 90 && jitter > 20);
            if (this.options.adaptive) {
            const severe = loss >= 5 || (buffer > 150 && queued);
            const heavyLoss = loss >= 8 && (queued || m.mbps >= Math.max(2, Math.min(8, this.target * 0.35)));
            this.badIntervals = loss > 1.5 || queued ? this.badIntervals + 1 : 0;
            if (!stuck && !bufferRising && !rttRising && loss <= 0.5 && buffer < 60 && jitter < 20) this.stableSince ??= now;
            else this.stableSince = undefined;
            const floor = Math.min(3, this.options.mbps);
            const highCeiling = this.options.mbps >= 32;
            const rampInterval = highCeiling ? 8000 : 10000;
            let next = this.target;
            const sinceAdapt = now - this.lastAdapt;
            if (this.stableSince !== undefined && now - this.stableSince >= 4000 && sinceAdapt >= 4000 &&
                !this.recoveryFPS && m.mbps >= this.target * 0.65) this.provenRate = this.target;
            if (heavyLoss || delayQueued) {
              this.lastCongestion = now;
              if (m.mbps >= this.target * 0.55)
                this.congestedAt = Math.min(this.congestedAt ?? this.target, this.target);
            }
            if (heavyLoss && sinceAdapt >= 2000) {
              // Leave headroom below the delivered rate while complex video is losing packets.
              next = Math.max(floor, Math.floor(Math.min(this.target * 0.75, m.mbps * 0.85)));
              this.cutDuringLoss = true;
            } else if (delayQueued && sinceAdapt >= 3500) {
              // Lower the load before the growing queue becomes packet loss.
              if (!this.cutDuringLoss || m.mbps >= this.target * 0.65)
                next = Math.max(floor, Math.floor(this.target * 0.8));
              if (this.provenRate !== undefined && this.provenRate < this.target)
                next = Math.min(next, this.provenRate);
              if (next === this.target && bufferRising && !rttRising) this.recoverVideo();
              this.cutDuringLoss = true;
            } else if ((severe && sinceAdapt >= 2500) || (this.badIntervals >= 2 && sinceAdapt >= 3500)) {
              // On a lightly used link, repeated cuts without queueing do not help persistent loss.
              if (!this.cutDuringLoss || queued || m.mbps >= this.target * 0.7) {
                next = Math.max(floor, Math.floor(this.target * 0.75));
                this.cutDuringLoss = true;
              }
            } else if (this.stableSince !== undefined && now - this.stableSince >= rampInterval &&
                sinceAdapt >= rampInterval && now - this.lastCongestion >= 20000 &&
                (!highCeiling || m.mbps >= this.target * 0.65)) {
              // Avoid restarting capture to raise an unused ceiling on static desktops.
              this.cutDuringLoss = false;
              const canProbe = now - this.lastCongestion >= 90000;
              const safeCeiling = this.congestedAt === undefined || canProbe ? this.options.mbps :
                Math.max(this.target, Math.floor(this.congestedAt * 0.9));
              const rise = this.congestedAt !== undefined ? (canProbe ? 1.05 : 1.1) : highCeiling ? 1.2 : 1.25;
              next = Math.min(this.options.mbps, safeCeiling, Math.ceil(this.target * rise));
            }
            if (next !== this.target) {
              if (next < this.target) this.provenRate = Math.min(this.provenRate ?? next, next);
              this.target = next;
              this.lastAdapt = now;
              this.badIntervals = 0;
              this.configure(this.options);
            } else if (this.recoveryFPS !== previousRecoveryFPS) this.configure(this.options);
            } else if (delayQueued && bufferRising && !rttRising) {
              this.recoverVideo();
            }
          } else {
            this.stableSince = undefined;
            this.queueSamples = 0;
            this.slowFrameSamples = 0;
            this.encoderStableSince = undefined;
          }
        }
        this.prev = {
          bytes: r.bytesReceived,
          time: r.timestamp,
          frames: r.framesDecoded,
          decodeTime: r.totalDecodeTime,
          receivedFrames: r.framesReceived,
          presentedFrames: presented,
          lost,
          packets: r.packetsReceived,
          emitted: r.jitterBufferEmittedCount,
          bufferDelay: r.jitterBufferDelay,
          ssrc: r.ssrc,
        };
      }
    });
    m.target = this.target;
    m.recoveryFPS = this.recoveryFPS;
    if (!this.closed) this.stats(m);
  }
  close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.gameMotion.timer);
    if (this.remote)
      void cloud("close", { session: this.remote }).catch(() => {});
    clearInterval(this.timer);
    clearInterval(this.statsTimer);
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
    this.player.pause();
    this.player.srcObject = null;
    this.video.srcObject = null;
    this.end(reason);
  }
}
