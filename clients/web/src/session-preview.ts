import { DeviceBusy } from "./cloud";
import type { Metrics, ViewerSession } from "./session";

const width = 1280;
const fps = 24;
let startingUntil = 0;
const previewReadings = [[24, 8.4, 12], [23.8, 8.9, 12.4], [24.1, 9.1, 11.8], [24.3, 8.7, 10.7]];
const monitors = [
  { id: "preview-primary", number: 1, primary: true, virtual: true },
  { id: "preview-secondary", number: 2, primary: false, virtual: true },
];

export class PreviewSession implements ViewerSession {
  private closed = false;
  private frames = 0;
  private metricsTimer = 0;
  private stream?: MediaStream;
  private resizeObserver?: ResizeObserver;
  private selected = monitors[0].id;
  private outputs = monitors.slice(0, 1);
  private finishWaiting?: () => void;
  private powerTimer?: number;

  constructor(private video: HTMLVideoElement, private status: (message: string) => void,
    private end: (reason: string) => void, private stats: (metrics: Metrics) => void,
    _soundFailed: () => void, private switchState: (action: string, enabled: boolean) => void,
    private touchStatus: (message: string) => void) {}

  private wait(message: string, ms: number) {
    this.status(message);
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.finishWaiting = undefined;
        resolve();
      };
      const timer = window.setTimeout(finish, ms);
      this.finishWaiting = finish;
    });
  }

  async start(...args: Parameters<ViewerSession["start"]>) {
    const [scenario, , chooseConflict, onViewOnly] = args;
    const restarting = startingUntil > 0;
    if (restarting && performance.now() < startingUntil) throw Error("테스트 PC가 시작 중입니다.");
    startingUntil = 0;
    if (scenario === "preview") {
      await this.wait("테스트 PC 연결 중", 550);
    } else {
      await this.wait("인증 및 연결 설정 확인 중", 850);
      if (this.closed) return;
      if (!restarting && (scenario === "conflict" || scenario === "conflict-view")) {
        const busy = new DeviceBusy("preview-existing", true, scenario === "conflict");
        const choice = await chooseConflict(busy);
        if (this.closed) return;
        if (choice === "cancel") throw busy;
        if (choice === "view") onViewOnly();
      }
      await this.wait("호스트 응답 대기 중", 1250);
      if (this.closed) return;
      if (scenario === "failure") {
        this.close("호스트가 응답하지 않았습니다.");
        return;
      }
      if (scenario === "approval") {
        await this.wait("호스트 승인 대기 · PC에서 연결을 허용하세요.", 4400);
        if (this.closed) return;
      }
      await this.wait("호스트 응답 수신 · 네트워크 연결 중", 1250);
      if (this.closed) return;
      await this.wait("연결됨", 950);
    }
    if (this.closed) return;

    const canvas = document.createElement("canvas");
    const stage = this.video.closest(".stage");
    const context = canvas.getContext("2d");
    if (!stage || !context || !canvas.captureStream) throw new Error("테스트 영상을 생성할 수 없습니다.");
    const paint = () => {
      const selected = this.selected === monitors[0].id;
      const gradient = context.createLinearGradient(0, canvas.height, canvas.width, 0);
      gradient.addColorStop(0, "#112c47");
      gradient.addColorStop(1, selected ? "#376969" : "#60598b");
      context.fillStyle = gradient;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.strokeStyle = "#ffffff21";
      context.beginPath();
      for (let x = 0; x < canvas.width; x += 40) { context.moveTo(x, 0); context.lineTo(x, canvas.height); }
      for (let y = 0; y < canvas.height; y += 40) { context.moveTo(0, y); context.lineTo(canvas.width, y); }
      context.stroke();
      context.fillStyle = "#eff8f6";
      context.font = "600 42px system-ui, sans-serif";
      context.fillText("모의 원격 화면", 64, 112);
      context.font = "22px system-ui, sans-serif";
      context.fillText(`테스트 PC · 모니터 ${selected ? 1 : 2}`, 66, 156);
      context.fillStyle = "#a9f2da";
      context.beginPath();
      context.arc(68 + (performance.now() / 8) % 252, 197, 4, 0, Math.PI * 2);
      context.fill();
    };
    let reading = 0;
    const measure = () => {
      const [decoded, mbps, rtt] = previewReadings[reading];
      this.stats({width: canvas.width, height: canvas.height, fps: decoded, receivedFPS: fps, presentedFPS: fps,
        mbps, hostMbps: mbps + 0.5, networkMbps: mbps + 0.2, codec: "H264", rtt, route: "모의 연결"});
    };
    const resize = () => {
      const {clientWidth, clientHeight} = stage;
      if (!clientWidth || !clientHeight) return;
      const scale = width / Math.max(clientWidth, clientHeight);
      const frameWidth = Math.round(clientWidth * scale);
      const frameHeight = Math.round(clientHeight * scale);
      if (canvas.width === frameWidth && canvas.height === frameHeight) return;
      canvas.width = frameWidth;
      canvas.height = frameHeight;
      paint();
      measure();
    };
    resize();
    this.resizeObserver = new ResizeObserver(resize);
    this.resizeObserver.observe(stage);
    this.stream = canvas.captureStream(fps);
    this.video.srcObject = this.stream;
    this.frames = window.setInterval(paint, 1000 / fps);
    this.metricsTimer = window.setInterval(() => { reading = (reading + 1) % previewReadings.length; measure(); }, 1000);
    this.touchStatus("");
    this.status("연결됨");
    const toolsReady = args[5];
    toolsReady();
  }

  close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.finishWaiting?.();
    clearTimeout(this.powerTimer);
    clearInterval(this.frames);
    clearInterval(this.metricsTimer);
    this.resizeObserver?.disconnect();
    this.stream?.getTracks().forEach(track => track.stop());
    this.video.srcObject = null;
    this.end(reason);
  }

  private hostSettings = { startup: true, theme: "system", relayEnabled: false };
  async tool(action: string, enabled = false, text = "") {
    if (action === "permissions") return JSON.stringify({ clipboard: false, hostChanges: true, hostSettings: true });
    if (action === "host-settings") {
      const [key, value] = text.split(":");
      if (key === "theme") this.hostSettings[key] = value;
      if (key === "startup") this.hostSettings.startup = value === "on";
      if (key === "host-relay") this.hostSettings.relayEnabled = value !== "off";
      return JSON.stringify({ ...this.hostSettings, relay: { state: "available", message: "중계 연결 가능" } });
    }
    if (action === "select-output" && this.outputs.some(monitor => monitor.id === text)) this.selected = text;
    if (action === "add-output") {
      this.outputs = monitors;
      this.selected = monitors[1].id;
    }
    if (action === "virtual-count" && (text === "1" || text === "2")) {
      this.outputs = monitors.slice(0, Number(text));
      if (!this.outputs.some(monitor => monitor.id === this.selected)) this.selected = monitors[0].id;
    }
    if (action === "outputs" || action === "select-output" || action === "virtual-count" || action === "add-output")
      return JSON.stringify({ outputs: this.outputs, selected: this.selected, driver: true, capacity: monitors.length, autoFit: true });
    if (action === "privacy" || action === "mute") this.switchState(action, enabled);
    return "";
  }

  sound() { return true; }
  recoverVideo() { return false; }
  configure() { return true; }
  send(op: number, command?: number): true {
    if (op === 11 && (command === 1 || command === 2)) {
      this.powerTimer = window.setTimeout(() => {
        if (command === 1) startingUntil = performance.now() + 9000;
        this.close("테스트 PC와의 연결이 종료되었습니다.");
      }, 1000);
    }
    return true;
  }
  moveGameMouse() {}
  scroll() {}
  videoPresented() {}
}
