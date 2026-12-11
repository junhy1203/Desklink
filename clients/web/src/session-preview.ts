import type { Metrics, ViewerSession } from "./session";

const width = 1280;
const fps = 24;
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

  constructor(private video: HTMLVideoElement, private status: (message: string) => void,
    private end: (reason: string) => void, private stats: (metrics: Metrics) => void,
    _soundFailed: () => void, private switchState: (action: string, enabled: boolean) => void,
    private touchStatus: (message: string) => void) {}

  async start(...args: Parameters<ViewerSession["start"]>) {
    this.status("테스트 PC 연결 중");
    await new Promise(resolve => window.setTimeout(resolve, 550));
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
    clearInterval(this.frames);
    clearInterval(this.metricsTimer);
    this.resizeObserver?.disconnect();
    this.stream?.getTracks().forEach(track => track.stop());
    this.video.srcObject = null;
    this.end(reason);
  }

  async tool(action: string, enabled = false, text = "") {
    if (action === "permissions") return JSON.stringify({ clipboard: false, hostChanges: true });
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
  send(): true { return true; }
  moveGameMouse() {}
  scroll() {}
  videoPresented() {}
}
