/// <reference types="vite/client" />
import React, { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { GlassControlButton } from "./glass-control-button";
import { createRoot } from "react-dom/client";
import { Session, presentedFrameCount, touchKeepsMousePosition, type ConnectionChoice, type Metrics, type ViewerSession } from "./session";
import { languageHoldMs, scans } from "./keys";
import { iPadApp, iPadViewer, loadQualityOptions, onlineApp, saveQualityOptions, settings, type Options } from "./cloud";
import { QualityPanel, ResolutionSetting } from "./panels";
import { DockControlAccent, DockDetails, DockSection, RollingMetric, ScrubField, Segments, SlidingToggle, prepareSessionControls } from "./dock-ui";
import { InputPanel, inputDefaults, type InputOptions } from "./input-settings";
import { DisplayPanel } from "./display-panel";
import { clientVersionLabel } from "./version";
import GlassSlideToConfirm from "./components/liquid-glass/glass-slide-to-confirm";

function nativeControl(action: "mouse" | "session", value: string) {
  const control = (window as Window & {
    webkit?: { messageHandlers?: { desklinkControl?: { postMessage: (message: object) => void } } };
  }).webkit?.messageHandlers?.desklinkControl;
  if (control) control.postMessage({ action, value });
  else location.assign(`desklink-app://${action}?value=${value}`);
  return Boolean(control);
}
import { Dashboard, type DashboardAccount } from "./dashboard";
import { FloatingControl } from "./floating-control";
import { closedKeyboard, KeyboardLauncher, VirtualKeyboard, type KeyboardPanelState, type KeyboardPlacement, type VirtualStroke } from "./virtual-keyboard";
import { Lens, prepareSessionGlass } from "./glass";
import { Icon, Logo, useTheme } from "./design";
import { Manager } from "./host-dashboard";
import { HostSettings } from "./host-settings";
import { useClipboardSync } from "./clipboard";
import { directKey } from "./peer-security";
import { sessionTabs, useAnchoredPanelMotion, useDrawerPages } from "./session-drawer";
import { SessionNotices } from "./session-notices";
import { ConnectionConfirmation, ConnectionExit, ConnectionFailure, ConnectionGraphic, ConnectionWindow, type ConnectionHandoff, type ConnectionExitKind } from "./connection-window";
import "./material.css";
import "virtual:desklink-glass.css";
import "./studio.css";
import "./session-studio.css";
import "./controls.css";

type SessionConstructor = new (...args: ConstructorParameters<typeof Session>) => ViewerSession;
type DirectContact = {
  slot: number; x: number; y: number; pen: boolean; keepMousePosition: boolean; indicator?: HTMLSpanElement;
};
const wheelUnitsPerPixel = 1.2; // About 100 CSS pixels per 120-unit Windows wheel notch.
const mouseButtonBits = [1, 4, 2];
const powerCountdownMs = 3500;
const powerResponseMs = 25000;
const bootRetryMs = 4000;
const bootVideoTimeoutMs = 30_000;
const bootStatus = "Windows 부팅 및 Desklink 시작 대기 중";
const bootSteps = [bootStatus];
const dockAccent = "#a9c3d3";
const headerOptics = { light: 0, cursorLight: false };
const powerActions = {
  shutdown: { code: 2, verb: "종료", icon: "power" },
  restart: { code: 1, verb: "다시 시작", icon: "refresh" },
} as const;
type ConnectionTarget = { target: string; name: string };
type ExitTransition = { kind: ConnectionExitKind; phase: "starting" | "waiting" | "ended"; reboot?: ConnectionTarget };

function mouseFromTouch(event: MouseEvent) {
  return (event as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } })
    .sourceCapabilities?.firesTouchEvents === true;
}

function App({preview, connectionPreview = false, previewAccount}: {
  preview?: SessionConstructor; connectionPreview?: boolean; previewAccount?: DashboardAccount;
}) {
  const [closingTools, setClosingTools] = useState(false);
  const [connectionFailure, setConnectionFailure] = useState<ConnectionTarget & { reason: string }>();
  const [exit, setExit] = useState<ExitTransition>();
  const [bootTarget, setBootTarget] = useState<ConnectionTarget>();
  const powerRequest = useRef<{ session: ViewerSession; kind: keyof typeof powerActions; showingBoot: boolean }>(null);
  const rebootedSession = useRef<ViewerSession>(null);
  const pageLeaving = useRef(false);
  const [previewScenario, setPreviewScenario] = useState(() =>
    connectionPreview && new URLSearchParams(location.search).get("scenario") === "conflict-view" ? "conflict-view" : "success");
  const [, setTheme] = useTheme();
  const [displayMode, setDisplayMode] = useState<"device" | "host" | "custom">("device");
  const customDisplay = useRef<{ zoom: number; resolution: string } | undefined>(undefined);
  const closeMenu = useRef<HTMLButtonElement>(null);
  const [savedInput, setInput] = useState<InputOptions>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("desklink.input") || "{}");
      return {
        mode: saved?.mode === "pad" ? "game" : saved?.mode ?? inputDefaults.mode,
        reverse: saved?.reverse ?? inputDefaults.reverse,
        sensitivity: Number.isFinite(saved?.sensitivity) ? Math.min(3, Math.max(.5, Math.round(saved.sensitivity * 20) / 20)) : inputDefaults.sensitivity,
        layout: saved?.layout ?? inputDefaults.layout,
      };
    } catch {
      return inputDefaults;
    }
  });
  const [viewOnly, setViewOnly] = useState(false);
  const input = viewOnly ? { ...savedInput, mode: "view" as const } : savedInput;
  const [peer, setPeer] = useState(""),
    [drawer, setDrawer] = useState(false),
    [visualState, setVisualState] = useState("영상 대기");
  const [touchStatus,setTouchStatus]=useState("터치 지원 확인 중");
  const [keyboardNotice, setKeyboardNotice] = useState("");
  const [imeKorean, setIMEKorean] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [desktopBlocked, setDesktopBlocked] = useState(false);
  const [localDesktopRequired, setLocalDesktopRequired] = useState(false);
  const keyboardNoticeTimer = useRef(0);
  const lastIMEKey = useRef<{ source: string; time: number } | undefined>(undefined);
  const pad = useRef({
    points: new Map<number, { x: number; y: number }>(),
    started: 0, distance: 0, pinch: 0, centerY: 0, centerX: 0, gesture: "" as "" | "scroll" | "pinch",
    frame: 0, scrollDirection: 0, lastTap: 0, multi: false, dragPending: false, dragging: false,
  });
  const [rotated, rotate] = useState(false),
    [audible, setAudible] = useState(false);

  const [zoom, setZoom] = useState(1);
  const [firstVideo, setFirstVideo] = useState(false);
  const nativeSession = useRef(false);
  const [notice, setNotice] = useState("");
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [powerAction, setPowerAction] = useState<keyof typeof powerActions>();
  const [powerCountdown, setPowerCountdown] = useState<{deadline: number; elapsed: number}>();
  const pendingPower = useRef<{ session: ViewerSession; finish: (sent: boolean) => void } | null>(null);
  const powerGesture = useRef<{id: number; releasedAt?: number; canceled?: boolean} | null>(null);
  const powerTrigger = useRef<HTMLButtonElement>(null);
  const cancelPower = useRef<HTMLButtonElement>(null);
  const [lockEnd, setLockEnd] = useState(false);
  const [privacy, setPrivacy] = useState(false),
    [hostMute, setHostMute] = useState(false);
  const [access, setAccess] = useState<{ clipboard: boolean; hostChanges: boolean; hostSettings: boolean }>();
  const contacts = useRef(new Map<number, DirectContact>());
  const touchIndicators = useRef<HTMLDivElement>(null);
  const mouseButtons = useRef(0);
  const wheelFallback = useRef({timer:0, units:0, fromUIKit:false, lastNative:-Infinity, lastRaw:-Infinity});
  const indirectInput = useRef(false);
  const surfaceMousePoint = useRef<{ x: number; y: number } | undefined>(undefined);
  const lastRawMouseMove = useRef(-Infinity);
  const lastAutoMouse = useRef<{ x: number; y: number } | undefined>(undefined);
  const retainedCursor = useRef<HTMLSpanElement>(null);
  const [showRetainedCursor, setShowRetainedCursor] = useState(false);
  const [sharedCursor, setSharedCursor] = useState(false);
  const sharedPointer = useRef<{ x: number; y: number } | undefined>(undefined);
  const nativeMouse = !preview && (iPadApp || navigator.userAgent.includes("DesklinkAndroid/1.1"));
  const browserKeyboard = (navigator as Navigator & {
    keyboard?: { lock(keys: string[]): Promise<void>; unlock(): void };
  }).keyboard;
  type MouseCaptureRequest = { active: boolean; timer: number; retry?: number; x: number; y: number; reason?: string;
    surfacePointer?: { x: number; y: number }; geometry?: { bounds: DOMRect; settings: DOMRect; keyboard?: DOMRect; time: number } };
  const mouseCapture = useRef<MouseCaptureRequest | null>(null);
  const autoMouseFailed = useRef(false);
  const floatingButton = useRef<HTMLButtonElement>(null);
  const indirectLauncherPress = useRef<{ button: HTMLButtonElement; x: number; y: number; clicked: boolean; timer?: number; fallbackAt?: number }>(null);
  const pressedDrawerBackdrop = useRef(false);
  const keyboardButton = useRef<HTMLButtonElement>(null);
  const [choosingKeyboard, setChoosingKeyboard] = useState(false);
  const [keyboardPanel, setKeyboardPanel] = useState<KeyboardPanelState>(closedKeyboard);
  const drawerPanel = useAnchoredPanelMotion(drawer, closingTools, floatingButton, setClosingTools);
  const pages = useDrawerPages(drawer);
  const toolPage = pages.page;
  const escapeKeyUp = useRef<number | undefined>(undefined);
  const lastWebEscape = useRef(-Infinity);
  const nativeLanguagePress = useRef<{ target: ViewerSession; started: number; timer: number; held: boolean } | null>(null);
  const lastNativeLanguage = useRef(-Infinity);
  const webCapsState = useRef<boolean | undefined>(undefined);
  const lastCapsTap = useRef<{ source: "native" | "web"; time: number } | undefined>(undefined);
  const [mouseCaptured, setMouseCaptured] = useState(false);
  const [mouseNotice, setMouseNotice] = useState("");
  const pressedKeys = useRef(new Set<string>());
  const lastFrame = useRef(0),
    lastInteraction = useRef(0),
    lastRecovery = useRef(0);
  const frameDisplayDelay = useRef<number | undefined>(undefined);
  const frameDelaySamples = useRef<number[]>([]);
  const [options, setOptions] = useState<Options>(loadQualityOptions);
  const [remoteHostVersion, setRemoteHostVersion] = useState("");
  const autoPointer = input.mode === "auto";
  const directTouch = input.mode === "direct";
  const locksMouse = input.mode === "game";
  const localAutoCursor = autoPointer && !sharedCursor;
  // The local desktop pointer can follow input even if the next video frame is late.
  const captureCursor = directTouch || localAutoCursor ? false : undefined;
  const captureOptions = captureCursor === undefined ? options : { ...options, hideCursor: !captureCursor };
  const [code, setCode] = useState(""),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("연결 대기");
  // Keep measuring for stall detection even when no statistics are on screen.
  const latestMetrics = useRef<Metrics>({});
  const [, setMetrics] = useState<Metrics>({});
  const metrics = latestMetrics.current;
  const metricsVisible = useRef(false);
  useLayoutEffect(() => {
    metricsVisible.current = drawer || showDiagnostics;
  }, [drawer, showDiagnostics]);
  const [conflict, setConflict] = useState<{ canView: boolean; canJoin: boolean }>();
  const [connectionSteps, setConnectionSteps] = useState<string[]>([]);
  const [connectionHandoff, setConnectionHandoff] = useState<ConnectionHandoff>();
  const [connectionWindowVisible, setConnectionWindowVisible] = useState(false);
  const connectionRelay = useRef<HTMLSpanElement>(null);
  const reconnecting = message === "네트워크 재연결 중";
  const connectionReady = busy && firstVideo && message === "연결됨" && !desktopBlocked;
  const showConnection = busy && !exit && (Boolean(conflict) || (!desktopBlocked && !drawer && !connectionReady));
  const remoteSurfaceActive = busy && !showConnection && !exit;
  const stageVisible = busy || Boolean(exit || bootTarget || connectionFailure);
  const waitingForRestart = exit?.phase === "waiting";
  const previewQuality = useRef(import.meta.env.DEV && !!preview &&
    location.pathname === "/session-preview" && location.search === "?panel=quality");
  useEffect(() => {
    if (previewQuality.current) void connect("preview", "테스트 PC");
  }, []);
  useEffect(() => {
    if (!previewQuality.current || !connectionReady || connectionWindowVisible) return;
    previewQuality.current = false;
    openSessionSettings();
  }, [connectionReady, connectionWindowVisible]);

  useLayoutEffect(() => {
    const relay = connectionRelay.current;
    setConnectionWindowVisible(showConnection);
    if (!relay || showConnection || !connectionReady) {
      setConnectionHandoff(undefined);
      return;
    }
    const animate = matchMedia("(prefers-reduced-motion: no-preference)").matches;
    const origin = animate ? relay.getBoundingClientRect() : undefined;
    setConnectionHandoff({ phase: "confirming", origin });
    const confirmation = animate ? window.setTimeout(() => setConnectionHandoff({ phase: "leaving", origin }), 500) : undefined;
    const completion = window.setTimeout(() => setConnectionHandoff(undefined), animate ? 780 : 330);
    return () => {
      window.clearTimeout(confirmation);
      window.clearTimeout(completion);
    };
  }, [showConnection, connectionReady]);
  function recordConnectionStep(step: string) {
    setConnectionSteps(steps => {
      const last = steps.at(-1);
      if (step === last) return steps;
      if (step === "네트워크 재연결 중") return [step];
      if (step.startsWith("호스트 승인 대기 · ") && last?.startsWith("호스트 승인 대기 · ")) {
        return [...steps.slice(0, -1), step];
      }
      return [...steps, step];
    });
  }
  const chooseConnection = useRef<(choice: ConnectionChoice) => void>(null);
  function resolveConflict(choice: ConnectionChoice) {
    chooseConnection.current?.(choice);
    chooseConnection.current = null;
    setConflict(undefined);
  }
  function cancelConnection() {
    const cancelRestart = powerRequest.current?.kind === "restart";
    if (cancelRestart) {
      powerRequest.current = null;
      setExit(undefined);
    }
    setBootTarget(undefined);
    resolveConflict("cancel");
    session.current?.close(cancelRestart || reconnecting && !bootTarget ? "연결 종료" : "연결 요청 취소");
  }
  const retryBoot = useEffectEvent(() => {
    if (bootTarget && !pageLeaving.current) void connect(bootTarget.target, bootTarget.name, true);
  });
  useEffect(() => {
    if (!bootTarget || busy) return;
    const timer = window.setTimeout(() => retryBoot(), bootRetryMs);
    return () => window.clearTimeout(timer);
  }, [bootTarget, busy]);
  useEffect(() => {
    if (!exit || exit.phase === "waiting" || (exit.phase === "starting" && exit.kind !== "restart")) return;
    const timer = window.setTimeout(() => {
      if (exit.phase === "starting") {
        const request = powerRequest.current;
        if (request?.kind !== "restart") return;
        request.showingBoot = true;
        setExit({ kind: "restart", phase: "waiting" });
      } else {
        setExit(undefined);
        if (exit.reboot) {
          setConnectionSteps(bootSteps);
          setBootTarget(exit.reboot);
        }
      }
    }, matchMedia("(prefers-reduced-motion: reduce)").matches ? 300 : 720);
    return () => window.clearTimeout(timer);
  }, [exit]);
  const video = useRef<HTMLVideoElement>(null),
    stage = useRef<HTMLElement>(null),
    session = useRef<ViewerSession | null>(null);
  useEffect(() => { session.current?.setRelativePointer?.(locksMouse); }, [locksMouse]);
  useLayoutEffect(() => {
    if (!bootTarget || !connectionReady || !session.current) return;
    rebootedSession.current = session.current;
    setBootTarget(undefined);
  }, [bootTarget, connectionReady]);
  useEffect(() => {
    const attempt = session.current;
    if (!bootTarget || !attempt || message !== "연결됨" || firstVideo || desktopBlocked) return;
    const timer = window.setTimeout(() => {
      if (session.current === attempt) attempt.close("첫 화면을 받지 못했습니다.");
    }, bootVideoTimeoutMs);
    return () => window.clearTimeout(timer);
  }, [bootTarget, message, firstVideo, desktopBlocked]);
  const keyboardAllowed = busy && !exit && firstVideo && message === "연결됨" && !desktopBlocked && input.mode !== "view";
  useEffect(() => {
    if (keyboardAllowed) return;
    setChoosingKeyboard(false);
    setKeyboardPanel(closedKeyboard);
  }, [keyboardAllowed]);
  const clipboardAvailable = busy && !exit && message === "연결됨" && input.mode !== "view" && access?.clipboard === true;
  const clipboard = useClipboardSync(session.current, clipboardAvailable);
  const release = () => {
    clearTimeout(wheelFallback.current.timer);
    wheelFallback.current = {timer:0, units:0, fromUIKit:false, lastNative:-Infinity, lastRaw:-Infinity};
    surfaceMousePoint.current = undefined;
    lastRawMouseMove.current = -Infinity;
    clearTimeout(nativeLanguagePress.current?.timer);
    nativeLanguagePress.current = null;
    clearTimeout(escapeKeyUp.current);
    escapeKeyUp.current = undefined;
    mouseButtons.current = 0;
    sharedPointer.current = undefined;
    lastAutoMouse.current = undefined;
    setShowRetainedCursor(false);
    cancelAnimationFrame(pad.current.frame);
    pad.current.frame = 0;
    pad.current.points.clear();
    pad.current.dragPending = false;
    pad.current.dragging = false;
    pad.current.lastTap = 0;
    contacts.current.clear();
    touchIndicators.current?.replaceChildren();
    pressedKeys.current.clear();
    session.current?.send(5);
  };
  function clearMouseCapture() {
    const request = mouseCapture.current;
    mouseCapture.current = null;
    floatingButton.current?.removeAttribute("data-locked-hover");
    keyboardButton.current?.removeAttribute("data-locked-hover");
    clearTimeout(request?.timer);
    clearTimeout(request?.retry);
    if (nativeMouse && request) nativeControl("mouse", "unlock");
    if (document.pointerLockElement && document.pointerLockElement === video.current)
      document.exitPointerLock();
    setMouseCaptured(false);
    setMouseNotice("");
  }
  function stopMouseCapture() {
    clearMouseCapture();
    release();
  }
  function changeInput(value: InputOptions) {
    if (viewOnly) return;
    stopMouseCapture();
    autoMouseFailed.current = false;
    setInput(value);
    localStorage.setItem("desklink.input", JSON.stringify(value));
  }
  function dismissMenu() {
    cancelPowerPrompt();
    powerTrigger.current = null;
    setClosingTools(true);
    setDrawer(false);
    video.current?.focus({ preventScroll: true });
    if (locksMouse && video.current && !desktopBlocked) lockMouse(video.current);
  }
  function cancelPowerPrompt() {
    const pending = pendingPower.current;
    pendingPower.current = null;
    powerGesture.current = null;
    pending?.finish(false);
    setPowerCountdown(undefined);
    setPowerAction(undefined);
  }
  function openSessionSettings() {
    if (powerRequest.current) return;
    stopMouseCapture();
    release();
    setChoosingKeyboard(false);
    setKeyboardPanel(panel => panel.open ? { ...panel, open: false } : panel);
    setClosingTools(false);
    pressedDrawerBackdrop.current = false;
    setDrawer(true);
  }
  function toggleVirtualKeyboard() {
    if (!keyboardAllowed || drawer) return;
    if (!choosingKeyboard) stopMouseCapture();
    setChoosingKeyboard(!choosingKeyboard);
  }
  function showVirtualKeyboard(placement: KeyboardPlacement) {
    setKeyboardPanel({ placement, open: true });
    setChoosingKeyboard(false);
    keyboardButton.current?.focus({preventScroll: true});
  }
  function hideVirtualKeyboard() {
    setKeyboardPanel(panel => ({ ...panel, open: false }));
    keyboardButton.current?.focus({preventScroll: true});
  }
  useEffect(() => {
    const viewport = window.visualViewport, screen = stage.current;
    if (!busy || !viewport || !screen) return;
    function positionControls() {
      if (!viewport || !screen) return;
      const top = viewport.scale === 1 ? viewport.offsetTop : 0;
      const bottom = viewport.scale === 1 ? Math.max(0, screen.clientHeight - viewport.height - top) : 0;
      screen.style.setProperty("--visible-top", top + "px");
      screen.style.setProperty("--visible-bottom", bottom + "px");
    }
    viewport.addEventListener("resize", positionControls);
    viewport.addEventListener("scroll", positionControls);
    const observer = new ResizeObserver(positionControls);
    observer.observe(screen);
    positionControls();
    return () => {
      observer.disconnect();
      viewport.removeEventListener("resize", positionControls);
      viewport.removeEventListener("scroll", positionControls);
      screen.style.removeProperty("--visible-top");
      screen.style.removeProperty("--visible-bottom");
    };
  }, [busy]);
  function readPermissions(candidate: ViewerSession) {
    void candidate.tool("permissions").then(raw => {
      if (session.current !== candidate) return;
      const value = JSON.parse(raw);
      if (typeof value.clipboard === "boolean" && typeof value.hostChanges === "boolean")
        setAccess({ clipboard: value.clipboard, hostChanges: value.hostChanges, hostSettings: value.hostSettings === true });
      if (typeof value.hostVersion === "string" && /^\d+\.\d+\.\d+$/.test(value.hostVersion))
        setRemoteHostVersion(value.hostVersion);
    }).catch(() => { /* Legacy hosts do not report permissions. */ });
  }
  useEffect(() => {
    if (drawer) closeMenu.current?.focus({ preventScroll: true });
  }, [drawer]);
  useEffect(() => {
    if (powerAction) cancelPower.current?.focus({preventScroll: true});
    else if (drawer && powerTrigger.current) {
      powerTrigger.current.focus({preventScroll: true});
      powerTrigger.current = null;
    }
  }, [drawer, powerAction]);
  useEffect(() => {
    const handleBack = (event: Event) => {
      if (!drawer) return;
      event.preventDefault();
      if (powerAction) cancelPowerPrompt();
      else dismissMenu();
    };
    window.addEventListener("desklink:back", handleBack);
    return () => window.removeEventListener("desklink:back", handleBack);
  }, [drawer, powerAction]);
  useEffect(() => {
    const showing = busy && firstVideo;
    if (!preview && nativeSession.current !== showing && (iPadApp || navigator.userAgent.includes("DesklinkAndroid/"))) {
      nativeSession.current = showing;
      nativeControl("session", showing ? "open" : "closed");
    }
  }, [busy, firstVideo]);
  useEffect(() => {
    if (!busy) return;
    prepareSessionControls();
    if (typeof window.requestIdleCallback === "function") {
      const idle = window.requestIdleCallback(prepareSessionGlass, {timeout: 300});
      return () => window.cancelIdleCallback(idle);
    }
    const timer = window.setTimeout(prepareSessionGlass, 0);
    return () => window.clearTimeout(timer);
  }, [busy]);
  useEffect(() => {
    const v = video.current;
    if (!busy || !v) return;
    function resize() {
      if (!v) return;
      const fit = Math.min(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight);
      const scale = displayMode === "host" && Number.isFinite(fit) && fit > 0
        ? 1 / (fit * devicePixelRatio)
        : displayMode === "custom" ? zoom : 1;
      v.style.setProperty("--view-scale", String(scale));
    }
    const observe = new ResizeObserver(resize);
    observe.observe(v);
    v.addEventListener("resize", resize);
    resize();
    return () => { observe.disconnect(); v.removeEventListener("resize", resize); };
  }, [busy, displayMode, zoom, rotated]);
  useEffect(() => {
    const v = video.current;
    if (!busy || !v) return;
    let id = 0,
      seen = false,
      previous = 0;
    const hold = window.setInterval(() => {
      if (session.current?.keepsTouchAlive) return;
      const first = contacts.current.values().next().value;
      if (first && !first.pen) sendFinger(first, 1);
    }, 50);
    let delaySampleIndex = 0;
    const clearDelays = () => {
      frameDisplayDelay.current = undefined;
      frameDelaySamples.current.length = 0;
      delaySampleIndex = 0;
    };
    clearDelays();
    document.addEventListener("visibilitychange", clearDelays);
    v.addEventListener("emptied", clearDelays);
    const frame: VideoFrameRequestCallback = (now, metadata) => {
      seen = true;
      if (now - lastFrame.current > 2000 && frameDelaySamples.current.length) clearDelays();
      lastFrame.current = performance.now();
      let displayDelay: number | undefined;
      if (metadata.receiveTime !== undefined && metadata.expectedDisplayTime >= metadata.receiveTime) {
        const delay = metadata.expectedDisplayTime - metadata.receiveTime;
        displayDelay = delay;
        frameDisplayDelay.current = (frameDisplayDelay.current ?? delay) * 0.9 + delay * 0.1;
        frameDelaySamples.current[delaySampleIndex] = delay;
        delaySampleIndex = (delaySampleIndex + 1) % 120;
      }
      session.current?.videoPresented(displayDelay, metadata.rtpTimestamp, metadata);
      id = v.requestVideoFrameCallback(frame);
    };
    if (v.requestVideoFrameCallback) id = v.requestVideoFrameCallback(frame);
    const tick = setInterval(() => {
      if (document.hidden) return;
      if (!v.requestVideoFrameCallback && v.readyState >= 2) {
        // A MediaStream's playback clock may advance while its picture is frozen.
        const progress = presentedFrameCount(v) ?? v.currentTime;
        if (progress > previous) {
          lastFrame.current = performance.now();
          session.current?.videoPresented();
          seen = true;
        }
        previous = progress;
      }
      const now = performance.now(),
        gap = now - lastFrame.current;
      setVisualState(
        !seen ? "첫 화면 대기" : gap > 2000 ? "새 프레임 대기" : "영상 수신 중",
      );
      if (
        lastInteraction.current > lastFrame.current &&
        gap > 2500 &&
        now - lastRecovery.current > 15000
      ) {
        if (session.current?.recoverVideo()) {
          lastRecovery.current = now;
          lastInteraction.current = 0;
        }
      }
    }, 500);
    return () => {
      clearInterval(tick);
      clearInterval(hold);
      document.removeEventListener("visibilitychange", clearDelays);
      v.removeEventListener("emptied", clearDelays);
      if (id) v.cancelVideoFrameCallback(id);
    };
  }, [busy]);
  useEffect(() => {
    const hide = () => {
      if (document.hidden) stopMouseCapture();
    };
    const leave = () => {
      pageLeaving.current = true;
      setBootTarget(undefined);
      setExit(undefined);
      session.current?.close("연결 종료");
    };
    const resume = () => { pageLeaving.current = false; };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", resume);
    window.addEventListener("blur", stopMouseCapture);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("blur", stopMouseCapture);
      document.removeEventListener("visibilitychange", hide);
      stopMouseCapture();
      leave();
    };
  }, []);
  useEffect(() => {
    let timer = 0;
    const tune = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => session.current?.configure(captureOptions), 450);
    };
    saveQualityOptions(options);
    tune();
    if (options.resolution === "auto") window.addEventListener("resize", tune);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", tune);
    };
  }, [options, rotated, captureCursor]);
  async function connect(target: string, name = "Windows 호스트", afterRestart = false) {
    if (!video.current || session.current) return;
    autoMouseFailed.current = false;
    indirectInput.current = false;
    setConnectionFailure(undefined);
    setMessage("연결 준비 중");
    setConnectionSteps(afterRestart ? [bootStatus, "연결 준비 중"] : ["연결 준비 중"]);
    latestMetrics.current = {};
    setMetrics(latestMetrics.current);
    setBusy(true);
    setViewOnly(false);
    setSharedCursor(false);
    pages.select("display");
    setClosingTools(false);
    setDrawer(false);
    setAudible(true);
    rotate(false);
    setDisplayMode(options.resolution === "native" ? "host" : "device");
    customDisplay.current = undefined;
    setZoom(1);
    setFirstVideo(false);
    setNotice("");
    setAccess(undefined);
    setRemoteHostVersion("");
    setLockEnd(false);
    setPrivacy(false);
    setHostMute(false);
    setPeer(name);
    setTouchStatus("터치 지원 확인 중");
    clearTimeout(keyboardNoticeTimer.current);
    setKeyboardNotice("");
    setIMEKorean(false);
    setCapsLock(false);
    lastIMEKey.current = undefined;
    lastCapsTap.current = undefined;
    lastNativeLanguage.current = -Infinity;
    webCapsState.current = undefined;
    setDesktopBlocked(false);
    setLocalDesktopRequired(false);
    setVisualState("첫 화면 대기");
    lastFrame.current = performance.now();
    lastInteraction.current = 0;
    lastRecovery.current = -15000;
    const Transport = preview ?? Session;
    let candidate: ViewerSession | null = null;
    let connectedOnce = false;
    let hostName = name;
    const endConnection = (reason: string) => {
      if (session.current !== candidate) return;
      const request = powerRequest.current;
      powerRequest.current = null;
      resolveConflict("cancel");
      stopMouseCapture();
      session.current = null;
      cancelPowerPrompt();
      powerTrigger.current = null;
      setClosingTools(false);
      setDrawer(false);
      setBusy(false);
      setFirstVideo(false);
      setDesktopBlocked(false);
      setLocalDesktopRequired(false);
      setMessage(reason);
      const destination = { target, name: hostName };
      if (pageLeaving.current) return;
      if (request && request.session === candidate) {
        if (request.kind === "restart" && request.showingBoot) {
          setExit(undefined);
          setConnectionSteps(bootSteps);
          setBootTarget(destination);
        } else {
          setExit({ kind: request.kind, phase: "ended", reboot: request.kind === "restart" ? destination : undefined });
        }
        return;
      }
      const canceled = reason === "연결 종료" || reason === "연결 요청 취소";
      if (afterRestart && (!candidate || rebootedSession.current !== candidate) && !canceled) {
        setConnectionSteps(bootSteps);
        setBootTarget(destination);
        return;
      }
      setBootTarget(undefined);
      if (connectedOnce) setExit({ kind: "disconnect", phase: "ended" });
      if (!canceled) setConnectionFailure({ ...destination, reason });
    };
    try {
      candidate = new Transport(
        video.current,
        (status) => {
          if (status === "연결됨") connectedOnce = true;
          if (status !== "연결됨" && mouseCapture.current) stopMouseCapture();
          setMessage(status);
          recordConnectionStep(status === "연결됨" ? "첫 화면을 기다리는 중" : status);
        },
        endConnection,
        next => {
          latestMetrics.current = next;
          if (metricsVisible.current) setMetrics(next);
        },
        () => {
          setAudible(false);
          setNotice("호스트 오디오를 재생할 수 없습니다.");
        },
        (action, enabled) => {
          if (action === "privacy") setPrivacy(enabled);
          if (action === "mute") setHostMute(enabled);
        },
        setTouchStatus,
        resolvedName => { hostName = resolvedName; setPeer(resolvedName); },
        receiveIMEStatus,
        setMouseNotice,
        (blocked, localRequired) => {
          setDesktopBlocked(blocked);
          setLocalDesktopRequired(localRequired);
          // Keep pointer lock through a verified prompt. Clear pressed inputs,
          // but don't require a second browser gesture to regain game control.
          if (localRequired) stopMouseCapture();
          else if (blocked) release();
        },
        () => setSharedCursor(true),
      );
      session.current = candidate;
      candidate.setRelativePointer?.(locksMouse);
      setCode("");
      const key = onlineApp || preview ? undefined : await directKey(target);
      if (session.current !== candidate) return;
      await candidate.start(target, captureOptions, ({ canView, canJoin }) => new Promise(resolve => {
        chooseConnection.current = resolve;
        setConflict({ canView, canJoin });
        recordConnectionStep("다른 기기가 이 PC에 연결 중입니다.");
      }), () => {
        stopMouseCapture();
        setViewOnly(true);
      }, key, () => { if (candidate && session.current === candidate) readPermissions(candidate); });
    } catch (err) {
      if (session.current !== candidate) return;
      const reason = err instanceof Error ? err.message : "연결 실패";
      if (candidate) candidate.close(reason);
      else endConnection(reason);
    }
  }
  function coords(v: HTMLVideoElement, clientX: number, clientY: number, clamp: boolean) {
    const r = v.getBoundingClientRect();
    if (!v.videoWidth || !r.width || !r.height) return;
    const width = rotated ? r.height : r.width,
      height = rotated ? r.width : r.height;
    const dx = rotated ? clientY - r.top : clientX - r.left;
    const dy = rotated ? r.right - clientX : clientY - r.top;
    const scale = Math.min(width / v.videoWidth, height / v.videoHeight);
    const w = v.videoWidth * scale,
      h = v.videoHeight * scale;
    const axis = (n: number) => Math.round(Math.max(0, Math.min(n, 1)) * 65535);
    const x = (dx - (width - w) / 2) / w;
    const y = (dy - (height - h) / 2) / h;
    if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1))
      return;
    return [axis(x), axis(y)] as const;
  }
  function sendPadButton(flags: number) {
    session.current?.send(7, 0, 0, flags);
  }
  function updateTwoFingerGesture() {
    const t = pad.current;
    cancelAnimationFrame(t.frame);
    t.frame = 0;
    if (t.points.size !== 2) return;
    const [a, b] = [...t.points.values()];
    const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
    const span = Math.hypot(a.x - b.x, a.y - b.y);
    const travel = Math.hypot(x - t.centerX, y - t.centerY);
    const spread = Math.abs(span - t.pinch);
    if (!t.gesture) {
      if (travel >= 3 && travel >= spread / 2) t.gesture = "scroll";
      else if (spread >= 7 && spread / 2 > travel) t.gesture = "pinch";
      else return;
    }
    if (t.gesture === "scroll") {
      const dy = y - t.centerY, direction = Math.sign(dy);
      // Ignore a one-pixel wobble without delaying a deliberate reversal.
      if (!direction || (t.scrollDirection && direction !== t.scrollDirection && Math.abs(dy) <= 1)) return;
      t.scrollDirection = direction;
      session.current?.scroll(dy * (input.reverse ? 1 : -1) * wheelUnitsPerPixel);
    } else if (span > 0 && t.pinch > 0 && span !== t.pinch) {
      const ratio = span / t.pinch;
      setDisplayMode("custom");
      setZoom(value => Math.min(4, Math.max(1, value * ratio)));
    }
    t.centerX = x;
    t.centerY = y;
    t.pinch = span;
  }
  function padContact(id: number, x: number, y: number, action: "move" | "down" | "up") {
    const t = pad.current, position = { x, y };
    if (action === "down") {
      if (t.points.size >= 2) return;
      t.points.set(id, position);
      if (t.points.size === 1) {
        t.started = performance.now();
        t.distance = t.pinch = 0;
        t.multi = false;
        t.gesture = "";
        t.dragPending = t.lastTap > 0 && t.started - t.lastTap < 320;
        t.lastTap = 0;
      } else {
        if (t.dragging) sendPadButton(0);
        t.dragging = t.dragPending = false;
        t.multi = true;
        const [a, b] = [...t.points.values()];
        t.pinch = Math.hypot(a.x - b.x, a.y - b.y);
        t.centerX = (a.x + b.x) / 2;
        t.centerY = (a.y + b.y) / 2;
        t.gesture = "";
        t.scrollDirection = 0;
      }
      return;
    }
    const previous = t.points.get(id);
    if (!previous) return;
    if (action === "up") {
      if (t.points.size === 2) {
        updateTwoFingerGesture();
        if (t.gesture === "pinch") setZoom(value => Math.round(value * 20) / 20);
      }
      t.points.delete(id);
      if (t.points.size) return;
      if (t.dragging) {
        sendPadButton(0);
        t.dragging = false;
      } else if (!t.gesture && t.distance < 9 && performance.now() - t.started < 460) {
        const button = t.multi ? 4 : 0;
        sendPadButton(button + 1);
        sendPadButton(button);
        if (!t.multi && !t.dragPending) t.lastTap = performance.now();
      }
      t.dragPending = false;
      return;
    }
    const dx = position.x - previous.x, dy = position.y - previous.y;
    t.points.set(id, position);
    t.distance += Math.hypot(dx, dy);
    if (t.points.size === 2) {
      if (!t.frame) t.frame = requestAnimationFrame(updateTwoFingerGesture);
    } else if (!t.multi && t.distance >= 6) {
      if (t.dragPending) {
        t.dragPending = false;
        t.dragging = true;
        sendPadButton(1);
      }
      moveGameMouse(dx * input.sensitivity, dy * input.sensitivity);
    }
  }
  // Keep touch identifiers and coordinates stable even if pointer lock changes mid-gesture.
  function gameScreenTouch() {
    return locksMouse && navigator.maxTouchPoints > 0 && "TouchEvent" in window;
  }
  function autoScreenTouch() {
    return autoPointer && navigator.maxTouchPoints > 0 && "TouchEvent" in window;
  }
  function sendFinger(contact: DirectContact, phase: 0 | 1 | 2) {
    const flags = contact.slot * 4 + phase;
    session.current?.send(8, contact.x, contact.y,
      contact.keepMousePosition ? flags | touchKeepsMousePosition : flags);
  }
  function directContact(v: HTMLVideoElement, id: number, clientX: number, clientY: number,
    action: "move" | "down" | "up", pressure?: number) {
    const active = contacts.current;
    let contact = active.get(id);
    const xy = coords(v, clientX, clientY, !!contact);
    if (!xy) return false;
    if (action === "down") {
      if (contact || active.size >= 10) return false;
      const used = new Set(Array.from(active.values(), value => value.slot));
      let slot = 0;
      while (used.has(slot)) slot++;
      const pen = pressure !== undefined;
      const indicator = !pen && touchIndicators.current ? document.createElement("span") : undefined;
      if (indicator) touchIndicators.current?.append(indicator);
      contact = { slot, x: xy[0], y: xy[1], pen, keepMousePosition: autoPointer, indicator };
      active.set(id, contact);
      const point = lastAutoMouse.current, screen = stage.current, cursor = retainedCursor.current;
      if (localAutoCursor && point && screen && cursor) {
        const bounds = screen.getBoundingClientRect();
        cursor.style.translate = `${point.x - bounds.left}px ${point.y - bounds.top}px`;
        setShowRetainedCursor(true);
      }
      v.focus({ preventScroll: true });
    }
    if (!contact) return false;
    [contact.x, contact.y] = xy;
    if (contact.indicator && stage.current) {
      const bounds = stage.current.getBoundingClientRect();
      contact.indicator.style.translate = `${clientX - bounds.left}px ${clientY - bounds.top}px`;
    }
    const phase = action === "down" ? 0 : action === "move" ? 1 : 2;
    if (contact.pen) session.current?.send(13, ...xy, Math.round((pressure ?? 0) * 63) * 4 + phase);
    else sendFinger(contact, phase);
    if (action === "up") {
      active.delete(id);
      const indicator = contact.indicator;
      if (indicator)
        void indicator.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: "forwards" })
          .finished.then(() => indicator.remove(), () => indicator.remove());
    }
    return true;
  }
  function cancelDirectContact(id: number) {
    const contact = contacts.current.get(id);
    if (!contact) return;
    if (session.current?.securePrompt) {
      release();
      return;
    }
    contacts.current.delete(id);
    contact.indicator?.remove();
    if (contact.pen) session.current?.send(13, contact.x, contact.y, 2);
    else sendFinger(contact, 2);
  }
  function pointer(
    e: React.PointerEvent<HTMLVideoElement>,
    action: "move" | "down" | "up",
  ) {
    if (drawer || desktopBlocked || input.mode === "view") return;
    if ((autoPointer || locksMouse) && e.pointerType !== "mouse" && e.pointerType !== "touch" && e.pointerType !== "pen") return;
    if (e.pointerType === "mouse") {
      if ((autoPointer || locksMouse) && mouseFromTouch(e.nativeEvent)) return;
      if (autoPointer && indirectInput.current) return;
      if (autoPointer && action === "move" && e.timeStamp <= lastRawMouseMove.current &&
          (e.buttons & 7) === mouseButtons.current) return;
      const point = mouseCapture.current?.surfacePointer;
      if (point && mouseCapture.current?.active) {
        const dx = e.clientX - point.x, dy = e.clientY - point.y;
        point.x = e.clientX;
        point.y = e.clientY;
        if (action === "move") capturedMouseInput(dx, dy);
        return;
      }
      if (mouseCapture.current?.active || document.pointerLockElement === e.currentTarget) {
        if (nativeMouse) e.preventDefault();
        return;
      }
      if (mouseCapture.current) return;
    }
    if (locksMouse && e.pointerType === "mouse") {
      e.preventDefault();
      const v = e.currentTarget;
      if (action === "down") {
        lastInteraction.current = performance.now();
        v.focus();
        lockMouse(v, e);
      }
      return;
    }
    if (action === "down") lastInteraction.current = performance.now();
    if (locksMouse && e.pointerType !== "mouse") {
      e.preventDefault();
      if (e.pointerType === "touch" && gameScreenTouch()) return;
      if (action === "down") {
        e.currentTarget.focus();
        if (!document.pointerLockElement) e.currentTarget.setPointerCapture(e.pointerId);
      }
      padContact(e.pointerId, e.clientX, e.clientY, action);
      return;
    }
    const v = e.currentTarget;
    if (directTouch || (autoPointer && e.pointerType !== "mouse")) {
      e.preventDefault();
      if (e.pointerType === "touch" && autoScreenTouch()) return;
      if (action === "down" && e.button !== 0) return;
      const pressure = e.pointerType === "pen" ? e.pressure : undefined;
      if (directContact(v, e.pointerId, e.clientX, e.clientY, action, pressure) && action === "down" && !document.pointerLockElement)
        v.setPointerCapture(e.pointerId);
      return;
    }
    const point = iPadViewer && action !== "move" && e.clientX === 0 && e.clientY === 0
      ? surfaceMousePoint.current : undefined;
    const x = point?.x ?? e.clientX, y = point?.y ?? e.clientY;
    if (action === "down") {
      v.focus({ preventScroll: true });
      if (!iPadViewer) v.setPointerCapture(e.pointerId);
    }
    autoMouse(v, x, y, e.buttons, action);
  }
  function autoMouse(v: HTMLVideoElement, x: number, y: number, buttons: number, action: "move" | "down" | "up") {
    const xy = coords(v, x, y, mouseButtons.current !== 0);
    if (!xy) {
      sharedPointer.current = surfaceMousePoint.current = undefined;
      return;
    }
    if (action === "move") surfaceMousePoint.current = {x, y};
    lastInteraction.current = performance.now();
    if (session.current?.sharedCursor) {
      const previous = sharedPointer.current;
      sharedPointer.current = {x, y};
      if (previous && (action === "move" || indirectInput.current)) moveGameMouse(x - previous.x, y - previous.y);
      updateMouseButtons(buttons);
      return;
    }
    lastAutoMouse.current = {x, y};
    if (showRetainedCursor) setShowRetainedCursor(false);
    if (action === "move" && (buttons & 7) === mouseButtons.current)
      session.current?.send(1, ...xy);
    else updateMouseButtons(buttons, xy);
  }
  const rawAutoMouse = useEffectEvent((event: PointerEvent) => {
    const v = video.current;
    if (!v || event.target !== v || !localAutoCursor || iPadViewer || !event.isTrusted ||
        drawer || desktopBlocked || message !== "연결됨" ||
        event.pointerType !== "mouse" || mouseFromTouch(event)) return;
    lastRawMouseMove.current = event.timeStamp;
    autoMouse(v, event.clientX, event.clientY, mouseButtons.current, "move");
  });
  function cancelPointer(e: React.PointerEvent<HTMLVideoElement>) {
    if (e.pointerType === "touch" && gameScreenTouch()) return;
    if (session.current?.securePrompt && (contacts.current.has(e.pointerId) ||
        (e.pointerType === "mouse" && mouseButtons.current !== 0))) {
      release();
      return;
    }
    if (!autoPointer) {
      release();
      return;
    }
    if (e.pointerType === "mouse") {
      if (!mouseCapture.current && !indirectInput.current) updateMouseButtons(0);
    } else cancelDirectContact(e.pointerId);
  }
  function updateMouseButtons(buttons: number, position?: readonly [number, number]) {
    buttons &= 7;
    const changed = buttons ^ mouseButtons.current;
    if (!changed) return;
    for (const [button, bit] of [[0, 1], [1, 4], [2, 2]]) {
      if (!(changed & bit)) continue;
      const flags = button * 2 + Number(!!(buttons & bit));
      if (position) session.current?.send(2, ...position, flags);
      else sendPadButton(flags);
    }
    mouseButtons.current = buttons;
  }
  function showKeyboardNotice(status: string, duration = 1050) {
    clearTimeout(keyboardNoticeTimer.current);
    setKeyboardNotice(status);
    keyboardNoticeTimer.current = window.setTimeout(() => setKeyboardNotice(""), duration);
  }
  function showIME(status: string) {
    if (status === "한글 입력" || status === "영문 입력") setIMEKorean(status === "한글 입력");
    const error = status === "Windows가 한/영 키를 받지 못했습니다." ||
      status === "Windows에서 한국어 입력기를 선택할 수 없습니다.";
    showKeyboardNotice(status, error ? 4000 : 1050);
  }
  function receiveIMEStatus(status: string) {
    if (status === "한/영 전환") setIMEKorean(current => !current);
    showIME(status);
  }
  function toggleIME(source?: "native" | "web") {
    if (drawer || desktopBlocked || input.mode === "view" || !session.current || message !== "연결됨") return;
    const now = performance.now(), last = lastIMEKey.current;
    if (source) {
      if (last && last.source !== source && now - last.time < 120) return;
      lastIMEKey.current = { source, time: now };
    }
    lastInteraction.current = now;
    showIME(session.current.send(14) === true ? "한/영 전환" : "한/영 전환을 전송할 수 없습니다.");
  }
  function tapCapsLock(source?: "native" | "web") {
    const target = session.current;
    if (drawer || desktopBlocked || input.mode === "view" || !target || message !== "연결됨") return;
    const now = performance.now(), last = lastCapsTap.current;
    if (source && last && last.source !== source && now - last.time < 120) return;
    if (target.send(3, scans.CapsLock, 0, 1) === true) {
      target.send(3, scans.CapsLock);
      if (source) lastCapsTap.current = { source, time: now };
      showCapsLockChange();
      lastInteraction.current = now;
    }
  }
  function showCapsLockChange() {
    setCapsLock(current => !current);
    showKeyboardNotice("caps-lock");
  }
  const nativeIME = useEffectEvent((event: Event) => {
    const legacyCapsFallback = (event as CustomEvent).detail === true;
    if (!nativeLanguagePress.current && (!legacyCapsFallback || performance.now() - lastNativeLanguage.current >= 120)) {
      toggleIME("native");
    }
  });
  const nativeLanguageKey = useEffectEvent((event: Event) => {
    const action = (event as CustomEvent).detail;
    if (action !== "hangul" && action !== "caps-lock") return;
    event.preventDefault();
    lastNativeLanguage.current = performance.now();
    if (action === "hangul") toggleIME("native");
    else tapCapsLock("native");
  });
  const nativeCapsLock = useEffectEvent((event: Event) => {
    const edge = (event as CustomEvent).detail;
    if (edge !== "down" && edge !== "up" && edge !== "cancel") return;
    event.preventDefault();
    const now = performance.now();
    lastNativeLanguage.current = now;
    const press = nativeLanguagePress.current;
    if (edge === "down") {
      const target = session.current;
      if (press || !target || drawer || desktopBlocked || input.mode === "view" || message !== "연결됨") return;
      const pending = { target, started: now, held: false, timer: window.setTimeout(() => {
        if (nativeLanguagePress.current !== pending || session.current !== target) return;
        pending.held = true;
        tapCapsLock("native");
      }, languageHoldMs) };
      nativeLanguagePress.current = pending;
      return;
    }
    if (!press) return;
    clearTimeout(press.timer);
    nativeLanguagePress.current = null;
    if (edge === "cancel" || press.held || press.target !== session.current) return;
    if (now - press.started >= languageHoldMs) tapCapsLock("native");
    else toggleIME("native");
  });
  useEffect(() => {
    const handle = (event: Event) => nativeIME(event);
    const caps = (event: Event) => nativeCapsLock(event);
    const language = (event: Event) => nativeLanguageKey(event);
    if (iPadApp) {
      window.addEventListener("desklink:hangul", handle);
      window.addEventListener("desklink:caps-lock-key", caps);
      window.addEventListener("desklink:language-key", language);
    }
    return () => {
      window.removeEventListener("desklink:hangul", handle);
      window.removeEventListener("desklink:caps-lock-key", caps);
      window.removeEventListener("desklink:language-key", language);
      clearTimeout(keyboardNoticeTimer.current);
    };
  }, []);
  function lockMouse(v: HTMLVideoElement, click?: {clientX: number; clientY: number}) {
    if (mouseCapture.current || !locksMouse || choosingKeyboard || keyboardPanel.open || message !== "연결됨" || !firstVideo) return;
    if (!nativeMouse && !v.requestPointerLock) {
      // iPad Safari can supply pointer coordinates even without system pointer lock.
      if (click) {
        mouseCapture.current = { active: true, timer: 0, x: click.clientX, y: click.clientY,
          surfacePointer: { x: click.clientX, y: click.clientY } };
        setMouseCaptured(true);
        setMouseNotice("화면 안에서 마우스로 시점 이동 · F8로 설정");
      } else setMouseNotice("원격 화면을 클릭하면 화면 안에서 마우스로 시점을 움직일 수 있습니다.");
      return;
    }
    const failed = () => {
      if (mouseCapture.current !== request) return;
      stopMouseCapture();
      autoMouseFailed.current = true;
      setMouseNotice(iPadApp ? (request.reason === "inactive" ? "Desklink를 전면에 열고 마우스 고정을 다시 선택하세요." :
        request.reason === "mouse" ? "iPadOS가 잠금에 사용할 마우스 입력을 보고하지 않았습니다. 마우스를 다시 연결해 주세요." :
        request.reason === "scene" ? "iPadOS가 마우스 잠금을 허용하지 않았습니다. Desklink가 iPad 화면 전체를 사용 중인지 확인하세요." :
        "iPad 앱에서 잠금 응답이 오지 않았습니다. 원격 화면을 클릭해 다시 시도하세요.") :
        nativeMouse ? "마우스를 연결하고 앱 화면을 선택한 뒤 다시 시도하세요." :
        "브라우저에서 마우스 고정을 허용해 주세요.");
    };
    const rect = stage.current?.getBoundingClientRect();
    const request: MouseCaptureRequest = {
      active: false, timer: window.setTimeout(failed, 2500),
      x: rect ? rect.left + rect.width / 2 : innerWidth / 2,
      y: rect ? rect.top + rect.height / 2 : innerHeight / 2,
    };
    mouseCapture.current = request;
    if (nativeMouse) {
      nativeControl("mouse", "lock");
      if (iPadApp) request.retry = window.setTimeout(() => {
        if (mouseCapture.current !== request || request.active) return;
        nativeControl("session", "open");
        request.retry = window.setTimeout(() => {
          if (mouseCapture.current === request && !request.active) nativeControl("mouse", "lock");
        }, 150);
      }, 800);
      return;
    }
    // The request must begin in the click handler to use the browser's user activation.
    void (async () => {
      try {
        await v.requestPointerLock({ unadjustedMovement: true });
      } catch (error) {
        if (mouseCapture.current !== request) return;
        if (!(error instanceof TypeError || (error instanceof DOMException && error.name === "NotSupportedError"))) {
          failed();
          return;
        }
        try { await v.requestPointerLock(); } catch { failed(); return; }
      }
      // The browser reserves Escape for unlocking the pointer unless Keyboard Lock is active in fullscreen.
      const screen = stage.current;
      if (mouseCapture.current === request && typeof browserKeyboard?.lock === "function" &&
          typeof browserKeyboard.unlock === "function" &&
          screen && document.fullscreenEnabled && !document.fullscreenElement) {
        void screen.requestFullscreen().catch(() => {});
      }
    })();
  }
  useEffect(() => {
    const keyboard = browserKeyboard;
    if (nativeMouse || input.mode === "view" || !keyboard?.lock || !keyboard.unlock) return;
    let requested = false;
    const unlock = () => {
      if (requested) keyboard.unlock();
      requested = false;
    };
    const sync = () => {
      if (document.fullscreenElement && document.fullscreenElement === stage.current) {
        requested = true;
        // The browser still controls its emergency exit gesture.
        void keyboard.lock(["Escape"]).catch(() => {});
      } else unlock();
    };
    document.addEventListener("fullscreenchange", sync);
    sync();
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      unlock();
    };
  }, [browserKeyboard, nativeMouse, input.mode]);
  function confirmMouseCapture() {
    const request = mouseCapture.current;
    if (!request || request.active) return;
    clearTimeout(request.timer);
    clearTimeout(request.retry);
    request.active = true;
    autoMouseFailed.current = false;
    setMouseCaptured(true);
    setMouseNotice("마우스 고정됨");
  }
  const lockSessionMouse = useEffectEvent(() => {
    if (!video.current || document.hidden || drawer || choosingKeyboard || keyboardPanel.open || desktopBlocked || !locksMouse || autoMouseFailed.current) return;
    if (mouseCapture.current) return;
    if (!nativeMouse && !navigator.userActivation?.isActive) {
      if (matchMedia("(any-pointer: fine)").matches)
        setMouseNotice("원격 화면을 클릭하면 마우스가 고정됩니다.");
      return;
    }
    video.current.focus({ preventScroll: true });
    lockMouse(video.current);
  });
  useEffect(() => {
    if (!busy || !firstVideo || drawer || desktopBlocked || !locksMouse || message !== "연결됨") return;
    const timer = window.setTimeout(() => lockSessionMouse(), 0);
    return () => clearTimeout(timer);
  }, [busy, drawer, desktopBlocked, firstVideo, input.mode, message]);
  function moveGameMouse(dx: number, dy: number) {
    if (!dx && !dy) return;
    lastInteraction.current = performance.now();
    session.current?.moveGameMouse(rotated ? dy : dx, rotated ? -dx : dy);
  }
  function capturedMouseInput(dx: number, dy: number, buttons?: number) {
    if (desktopBlocked) return false;
    if (buttons !== undefined && (buttons & 6) === 6) {
      openSessionSettings();
      return false;
    }
    const request = mouseCapture.current, button = floatingButton.current, keyboard = keyboardButton.current;
    const screen = stage.current;
    if (request && button && screen) {
      const now = performance.now();
      if (!request.geometry || now - request.geometry.time >= 16 ||
          (buttons !== undefined && buttons !== mouseButtons.current))
        request.geometry = { bounds: screen.getBoundingClientRect(), settings: button.getBoundingClientRect(),
          keyboard: keyboard?.getBoundingClientRect(), time: now };
      const { bounds, settings, keyboard: keyboardHit } = request.geometry;
      request.x = Math.min(bounds.right, Math.max(bounds.left, request.x + dx));
      request.y = Math.min(bounds.bottom, Math.max(bounds.top, request.y + dy));
      const onLeft = screen.dataset.dock === "left";
      const hitAt = (hit?: DOMRect) => Boolean(hit?.height && request.x >= (onLeft ? bounds.left : hit.left) &&
        request.x <= (onLeft ? hit.right : bounds.right) && request.y >= hit.top && request.y < hit.bottom);
      const settingsHovered = hitAt(settings), keyboardHovered = hitAt(keyboardHit);
      if (button.hasAttribute("data-locked-hover") !== settingsHovered) button.toggleAttribute("data-locked-hover", settingsHovered);
      if (keyboard && keyboard.hasAttribute("data-locked-hover") !== keyboardHovered) keyboard.toggleAttribute("data-locked-hover", keyboardHovered);
      if ((settingsHovered || keyboardHovered) && buttons === 1 && mouseButtons.current === 0) {
        if (settingsHovered) openSessionSettings();
        else toggleVirtualKeyboard();
        return false;
      }
    }
    moveGameMouse(dx, dy);
    if (buttons !== undefined) updateMouseButtons(buttons);
    return true;
  }
  const browserLockChanged = useEffectEvent(() => {
    if (!document.pointerLockElement || document.pointerLockElement !== video.current) {
      if (mouseCapture.current?.active) stopMouseCapture();
    } else if (mouseCapture.current) confirmMouseCapture();
    else document.exitPointerLock();
  });
  const browserMouse = useEffectEvent((event: MouseEvent) => {
    const v = video.current;
    const capture = mouseCapture.current;
    if (!capture?.active || !v || (!capture.surfacePointer && document.pointerLockElement !== v)) return;
    if ("pointerType" in event && event.pointerType !== "mouse") return;
    if (mouseFromTouch(event)) return;
    if (event.type === "mousemove" || event.type === "pointerrawupdate") {
      if (!capture.surfacePointer) capturedMouseInput(event.movementX, event.movementY);
      return;
    }
    if (capture.surfacePointer && event.target !== v) return;
    const bit = mouseButtonBits[event.button];
    if (!bit) return;
    const buttons = event.type === "mousedown" ? mouseButtons.current | bit : mouseButtons.current & ~bit;
    event.preventDefault();
    lastInteraction.current = performance.now();
    capturedMouseInput(0, 0, buttons);
  });
  const nativeLockChanged = useEffectEvent((event: Event) => {
    if ((event as CustomEvent<boolean>).detail === true) {
      if (mouseCapture.current) confirmMouseCapture();
      else nativeControl("mouse", "unlock");
    } else if (mouseCapture.current?.active) stopMouseCapture();
  });
  const nativeMouseInput = useEffectEvent((event: Event) => {
    if (!mouseCapture.current) return;
    const data = (event as CustomEvent<number[]>).detail;
    // An empty report used to follow a native lock-lost notification. It can
    // arrive after the next lock request has already begun.
    if (!data || !mouseCapture.current.active) return;
    const [dx, dy, buttons, wheel, buttonEdge] = data;
    if (buttonEdge === 2) {
      // Native pointer cancellation or device replacement is not a click.
      release();
      return;
    }
    if (!capturedMouseInput(dx, dy, buttonEdge === 0 ? undefined : buttons)) return;
    if (wheel && Number.isFinite(wheel)) {
      const fallback = wheelFallback.current;
      clearTimeout(fallback.timer);
      fallback.timer = fallback.units = 0;
      fallback.fromUIKit = false;
      fallback.lastNative = fallback.lastRaw = performance.now();
      session.current?.scroll(input.reverse ? -wheel : wheel);
    }
  });
  function nativeViewportPoint(x: number, y: number) {
    const viewport = window.visualViewport;
    return [(viewport?.offsetLeft ?? 0) + x * (viewport?.width ?? innerWidth),
      (viewport?.offsetTop ?? 0) + y * (viewport?.height ?? innerHeight)] as const;
  }
  const nativeAbsoluteMouse = useEffectEvent((event: Event) => {
    const v = video.current;
    const [x, y, phase, buttons] = (event as CustomEvent<number[]>).detail ?? [];
    if (!v || !indirectInput.current ||
        !Number.isFinite(x) || !Number.isFinite(y)) return;
    const [clientX, clientY] = nativeViewportPoint(x, y);
    const press = indirectLauncherPress.current;
    const hit = !mouseButtons.current ? document.elementFromPoint(clientX, clientY) : null;
    const launcher = phase === 1 || phase === 2 ? hit?.closest<HTMLButtonElement>("button") : null;
    if (phase === 1) {
      clearTimeout(press?.timer);
      indirectLauncherPress.current = !mouseButtons.current && buttons === 1 && launcher &&
        (launcher === floatingButton.current || launcher === keyboardButton.current)
        ? { button: launcher, x: clientX, y: clientY, clicked: false } : null;
      if (indirectLauncherPress.current) return;
    } else if (press && !press.fallbackAt && press.timer === undefined) {
      const moved = Math.hypot(clientX - press.x, clientY - press.y) > 6;
      if (phase === 2 && !moved && !press.clicked && launcher === press.button) {
        // Some WKWebView trackpad presses produce a UIKit report but no DOM click.
        press.timer = window.setTimeout(() => {
          if (!press.button.isConnected || !press.button.getClientRects().length || press.clicked) return;
          press.fallbackAt = performance.now();
          press.button.click();
        }, 75);
      } else if (moved || phase >= 2) indirectLauncherPress.current = null;
      return;
    }
    if (drawer || desktopBlocked || input.mode === "view" || message !== "연결됨") return;
    if (phase === 3 || phase === 4) {
      surfaceMousePoint.current = sharedPointer.current = undefined;
      if (phase === 3 && autoPointer) {
        if (session.current?.securePrompt && mouseButtons.current) release();
        else updateMouseButtons(0);
      }
      return;
    }
    if (!mouseButtons.current && hit !== v) {
      surfaceMousePoint.current = sharedPointer.current = undefined;
      return;
    }
    surfaceMousePoint.current = {x:clientX, y:clientY};
    if (!autoPointer) return;
    if (phase === 1) {
      v.focus({preventScroll:true});
      autoMouse(v, clientX, clientY, buttons, "down");
    } else if (phase === 2) {
      if (mouseButtons.current) autoMouse(v, clientX, clientY, 0, "up");
    } else if (phase === 0) autoMouse(v, clientX, clientY, mouseButtons.current, "move");
  });
  const iPadCompatibilityMouse = useEffectEvent((event: MouseEvent) => {
    const v = video.current;
    if (!v || !autoPointer || indirectInput.current || drawer || desktopBlocked || mouseFromTouch(event)) return;
    const down = event.type === "mousedown", bit = mouseButtonBits[event.button];
    const held = mouseButtons.current;
    const buttons = down ? held | bit : held & ~bit;
    if (!bit || held === buttons || (event.target !== v && (down || !held))) return;
    if (down) v.focus({preventScroll:true});
    autoMouse(v, event.clientX, event.clientY, buttons, down ? "down" : "up");
  });
  function forwardWheel(delta: number, point?: readonly [number, number]) {
    lastInteraction.current = performance.now();
    session.current?.scroll((input.reverse ? -1 : 1) * delta, point);
  }
  function queueWheelFallback(delta: number, fromUIKit: boolean, point?: readonly [number, number]) {
    const pending = wheelFallback.current, capture = mouseCapture.current;
    if (fromUIKit && !pending.fromUIKit) {
      clearTimeout(pending.timer);
      pending.timer = pending.units = 0;
    }
    pending.fromUIKit = fromUIKit;
    pending.units += delta;
    if (!pending.timer) pending.timer = window.setTimeout(() => {
      const units = pending.units;
      pending.timer = pending.units = 0;
      pending.fromUIKit = false;
      if (mouseCapture.current === capture) forwardWheel(units, point);
    }, 32);
  }
  const nativeIndirectScroll = useEffectEvent((event: Event) => {
    const v = video.current;
    const [x, y, delta] = (event as CustomEvent<number[]>).detail ?? [];
    if (!v || !indirectInput.current || drawer || desktopBlocked || input.mode === "view" ||
        message !== "연결됨" || !Number.isFinite(delta) || !delta) return;
    const captured = locksMouse && mouseCapture.current?.active;
    const [clientX, clientY] = nativeViewportPoint(x, y);
    const location = x !== 0 || y !== 0 ? {x:clientX, y:clientY} : surfaceMousePoint.current;
    if (!captured && (location ? document.elementFromPoint(location.x, location.y) !== v : document.activeElement !== v)) return;
    const pending = wheelFallback.current;
    if (captured && performance.now() - pending.lastRaw < 32) return;
    pending.lastNative = performance.now();
    if (captured) {
      queueWheelFallback(delta * wheelUnitsPerPixel, true);
      return;
    }
    clearTimeout(pending.timer);
    pending.timer = pending.units = 0;
    pending.fromUIKit = false;
    const positioned = directTouch || (autoPointer && !session.current?.sharedCursor);
    const point = positioned && location ? coords(v, location.x, location.y, false) : undefined;
    forwardWheel(delta * wheelUnitsPerPixel, point);
  });
  const remoteWheel = useEffectEvent((event: WheelEvent) => {
    const v = video.current;
    if (drawer || desktopBlocked || input.mode === "view" || !v) return;
    const capture = mouseCapture.current;
    const captured = locksMouse && capture?.active && !capture.surfacePointer;
    const hasLocation = !iPadViewer || event.clientX !== 0 || event.clientY !== 0;
    const hit = hasLocation ? document.elementFromPoint(event.clientX, event.clientY) : null;
    const retargeted = event.target === document || event.target === document.body || event.target === document.documentElement;
    if (event.target !== v && !captured &&
        !(iPadViewer && retargeted && (hit === v || (!hit && (surfaceMousePoint.current || document.activeElement === v))))) return;
    event.preventDefault();
    if (locksMouse && !capture?.active && !iPadViewer) return;
    // A traditional wheel notch is three lines.
    const units = event.deltaMode === 1 ? 40 : (event.deltaMode === 2 ? v.clientHeight : 1) * wheelUnitsPerPixel;
    const delta = -event.deltaY * units;
    if (!delta || !Number.isFinite(delta)) return;
    const positioned = directTouch || (autoPointer && !session.current?.sharedCursor);
    const lastPoint = surfaceMousePoint.current;
    const point = positioned ? (hasLocation ? coords(v, event.clientX, event.clientY, false) : undefined) ??
      (iPadViewer && lastPoint ? coords(v, lastPoint.x, lastPoint.y, false) : undefined) : undefined;
    if (positioned && !point && !iPadViewer) return;
    if (indirectInput.current || (locksMouse && nativeMouse)) {
      // Some WebViews report scrolling only as a DOM wheel event during capture.
      // Give the native report a short window to consume its DOM counterpart.
      const fallback = wheelFallback.current;
      if (performance.now() - fallback.lastNative < 32) return;
      queueWheelFallback(delta, false, point);
      return;
    }
    forwardWheel(delta, point);
  });
  const screenTouch = useEffectEvent((event: TouchEvent) => {
    const v = video.current;
    const direct = autoScreenTouch();
    if (drawer || desktopBlocked || !v || (!direct && !gameScreenTouch())) return;
    event.preventDefault();
    const canceled = event.type === "touchcancel";
    if (canceled && !direct) {
      release();
      return;
    }
    const action = event.type === "touchstart" ? "down" : event.type === "touchend" ? "up" : "move";
    lastInteraction.current = performance.now();
    for (const touch of Array.from(event.changedTouches)) {
      if (direct && (touch as Touch & { touchType?: string }).touchType === "stylus") continue;
      const id = -1 - touch.identifier;
      if (canceled) cancelDirectContact(id);
      else if (direct) directContact(v, id, touch.clientX, touch.clientY, action);
      else padContact(id, touch.clientX, touch.clientY, action);
    }
  });
  useEffect(() => {
    const v = video.current;
    if (!v || !busy) return;
    const handle = (event: WheelEvent) => remoteWheel(event);
    const rawMouse = (event: Event) => rawAutoMouse(event as PointerEvent);
    const pointer = (event: Event) => nativeAbsoluteMouse(event);
    const scroll = (event: Event) => nativeIndirectScroll(event);
    const compatibilityMouse = (event: MouseEvent) => iPadCompatibilityMouse(event);
    const ready = (event: Event) => { indirectInput.current = (event as CustomEvent).detail === true; };
    const handleTouch = (event: TouchEvent) => screenTouch(event);
    const launcherClick = (event: MouseEvent) => {
      const press = indirectLauncherPress.current;
      if (!press || !event.isTrusted || event.detail === 0 ||
          ("pointerType" in event && event.pointerType === "touch") ||
          !(event.target instanceof Node) || !press.button.contains(event.target)) return;
      clearTimeout(press.timer);
      press.clicked = true;
      if (press.fallbackAt !== undefined && performance.now() - press.fallbackAt < 300) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const touchEvents = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
    document.addEventListener("wheel", handle, { passive: false, capture: true });
    if ("onpointerrawupdate" in window) v.addEventListener("pointerrawupdate", rawMouse);
    if (iPadApp) {
      document.addEventListener("click", launcherClick, true);
      window.addEventListener("desklink:indirect-ready", ready);
      window.addEventListener("desklink:indirect-pointer", pointer);
      window.addEventListener("desklink:indirect-scroll", scroll);
    }
    if (iPadViewer) {
      document.addEventListener("mousedown", compatibilityMouse);
      document.addEventListener("mouseup", compatibilityMouse);
    }
    for (const name of touchEvents) v.addEventListener(name, handleTouch, { passive: false });
    return () => {
      document.removeEventListener("click", launcherClick, true);
      clearTimeout(indirectLauncherPress.current?.timer);
      indirectLauncherPress.current = null;
      document.removeEventListener("wheel", handle, true);
      v.removeEventListener("pointerrawupdate", rawMouse);
      window.removeEventListener("desklink:indirect-ready", ready);
      window.removeEventListener("desklink:indirect-pointer", pointer);
      window.removeEventListener("desklink:indirect-scroll", scroll);
      document.removeEventListener("mousedown", compatibilityMouse);
      document.removeEventListener("mouseup", compatibilityMouse);
      for (const name of touchEvents) v.removeEventListener(name, handleTouch);
    };
  }, [busy]);
  const capturedKeyboard = useEffectEvent((event: KeyboardEvent) => {
    if (!mouseCapture.current?.active) return;
    if (event.code === "F8") {
      event.preventDefault();
      event.stopPropagation();
      if (event.type === "keydown" && !event.repeat) openSessionSettings();
      return;
    }
    keyboard(event, event.type === "keydown");
    event.stopPropagation();
  });
  function capturedEscapeEdge(down: boolean) {
    if (!mouseCapture.current?.active || drawer || message !== "연결됨" || input.mode === "view") return;
    const keys = pressedKeys.current;
    if (keys.has("Escape") === down) return;
    if (down) keys.add("Escape");
    else keys.delete("Escape");
    lastInteraction.current = performance.now();
    session.current?.send(3, scans.Escape, 0, Number(down));
  }
  function tapEscape() {
    const target = session.current;
    if (!target) return;
    lastInteraction.current = performance.now();
    clearTimeout(escapeKeyUp.current);
    if (escapeKeyUp.current !== undefined) target.send(3, scans.Escape);
    target.send(3, scans.Escape, 0, 1);
    // Leave time for the remote app to read the key state before releasing it.
    escapeKeyUp.current = window.setTimeout(() => {
      escapeKeyUp.current = undefined;
      target.send(3, scans.Escape);
    }, 50);
  }
  const nativeEscape = useEffectEvent(() => {
    if (mouseCapture.current?.active && !drawer && !desktopBlocked && message === "연결됨" &&
        input.mode !== "view" && !pressedKeys.current.has("Escape") && performance.now() - lastWebEscape.current > 120)
      tapEscape();
  });
  const nativeEscapeEdge = useEffectEvent((event: Event) => {
    const down = (event as CustomEvent).detail;
    if (typeof down !== "boolean") return;
    event.preventDefault(); // Let the native bridge know this viewer understands key edges.
    capturedEscapeEdge(down);
  });
  useEffect(() => {
    const handle = (event: KeyboardEvent) => capturedKeyboard(event);
    const escape = () => nativeEscape();
    const edge = (event: Event) => nativeEscapeEdge(event);
    if (nativeMouse) window.addEventListener("desklink:escape", escape);
    if (nativeMouse) window.addEventListener("desklink:escape-key", edge);
    document.addEventListener("keydown", handle, true);
    document.addEventListener("keyup", handle, true);
    return () => {
      document.removeEventListener("keydown", handle, true);
      document.removeEventListener("keyup", handle, true);
      window.removeEventListener("desklink:escape", escape);
      window.removeEventListener("desklink:escape-key", edge);
    };
  }, [nativeMouse]);
  useEffect(() => {
    if (nativeMouse) {
      const lockChanged = (event: Event) => nativeLockChanged(event);
      const handle = (event: Event) => nativeMouseInput(event);
      const lockStatus = (event: Event) => {
        const request = mouseCapture.current;
        if (request && !request.active) request.reason = (event as CustomEvent<string>).detail;
      };
      const ignoreLocalClick = (event: MouseEvent) => {
        if (!mouseCapture.current?.active || !("pointerType" in event) || event.pointerType !== "mouse") return;
        event.preventDefault();
        event.stopPropagation();
      };
      window.addEventListener("desklink:mouse-lock", lockChanged);
      window.addEventListener("desklink:mouse-status", lockStatus);
      window.addEventListener("desklink:mouse", handle);
      document.addEventListener("click", ignoreLocalClick, true);
      document.addEventListener("auxclick", ignoreLocalClick, true);
      return () => {
        window.removeEventListener("desklink:mouse-lock", lockChanged);
        window.removeEventListener("desklink:mouse-status", lockStatus);
        window.removeEventListener("desklink:mouse", handle);
        document.removeEventListener("click", ignoreLocalClick, true);
        document.removeEventListener("auxclick", ignoreLocalClick, true);
      };
    }
    const lockChanged = () => browserLockChanged();
    const handle = (event: MouseEvent) => browserMouse(event);
    document.addEventListener("pointerlockchange", lockChanged);
    const movement = "onpointerrawupdate" in window ? "pointerrawupdate" : "mousemove";
    document.addEventListener(movement, handle as EventListener);
    document.addEventListener("mousedown", handle, true);
    document.addEventListener("mouseup", handle, true);
    return () => {
      document.removeEventListener("pointerlockchange", lockChanged);
      document.removeEventListener(movement, handle as EventListener);
      document.removeEventListener("mousedown", handle, true);
      document.removeEventListener("mouseup", handle, true);
    };
  }, [nativeMouse]);
  useEffect(() => {
    if (!mouseNotice) return;
    const timer = window.setTimeout(() => setMouseNotice(""), 4000);
    return () => clearTimeout(timer);
  }, [mouseNotice]);
  function keyboard(e: React.KeyboardEvent | KeyboardEvent, down: boolean) {
    const code = e.key === "Escape" ? "Escape" : e.code;
    if (mouseCapture.current?.active && code === "Escape") {
      e.preventDefault();
      lastWebEscape.current = performance.now();
      if (!e.repeat) capturedEscapeEdge(down);
      return;
    }
    if (drawer || powerRequest.current || input.mode === "view") return;
    const iPad = iPadApp || navigator.platform === "iPad" ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const nativeLanguage = iPadApp && (navigator.userAgent.includes("DesklinkKeys/1") ||
      nativeLanguagePress.current !== null || performance.now() - lastNativeLanguage.current < 120);
    if (iPad && (e.code === "CapsLock" || e.key === "CapsLock")) {
      e.preventDefault();
      if (!e.repeat && !nativeLanguage) {
        const locked = e.getModifierState("CapsLock");
        const changed = webCapsState.current !== locked;
        webCapsState.current = locked;
        // Safari may report only keydown when enabling Caps Lock and only keyup when disabling it.
        if (down || changed) tapCapsLock("web");
      }
      return;
    }
    if (e.code === "Lang1" || e.key === "HangulMode") {
      e.preventDefault();
      if (down && !e.repeat && !nativeLanguage) toggleIME("web");
      return;
    }
    // A shortcut stays a scan-code press even if its modifier is released first.
    const keys = pressedKeys.current;
    if (
      !mouseCapture.current?.active &&
      input.layout === "local" &&
      !keys.has(code) &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      Array.from(e.key).length === 1
    ) {
      e.preventDefault();
      if (down)
        for (let i = 0; i < e.key.length; i++)
          session.current?.send(9, e.key.charCodeAt(i));
      return;
    }
    const scan = scans[code];
    if (!scan) return;
    e.preventDefault();
    if (down) {
      if (e.repeat || keys.has(code)) return;
      keys.add(code);
    } else if (!keys.delete(code)) return;
    lastInteraction.current = performance.now();
    const sent = session.current?.send(3, scan, 0, Number(down));
    if (sent && down && code === "CapsLock") showCapsLockChange();
  }
  function sendVirtualKey({code, modifiers}: VirtualStroke) {
    const target = session.current;
    if (!target || !keyboardAllowed || !keyboardPanel.open || drawer) return;
    if (code === "Lang1") {
      toggleIME();
      return;
    }
    const scan = scans[code];
    if (!scan || pressedKeys.current.has(code)) return;
    if (code === "CapsLock") {
      tapCapsLock();
      return;
    }
    lastInteraction.current = performance.now();
    const held: number[] = [];
    try {
      for (const modifier of modifiers) {
        if (pressedKeys.current.has(modifier)) continue;
        if (target.send(3, scans[modifier], 0, 1) !== true) return;
        held.push(scans[modifier]);
      }
      if (target.send(3, scan, 0, 1) === true) held.push(scan);
    } finally {
      for (const key of held.reverse()) target.send(3, key);
    }
  }
  const value = (n: number | undefined, d = 0) =>
    n == null ? "—" : n.toFixed(d);
  const connected = message === "연결됨";
  const powerDisabled = input.mode === "view" || !connected || desktopBlocked || access?.hostChanges === false;
  const power = powerAction && powerActions[powerAction];
  const completePower = useEffectEvent(() => {
    const pending = pendingPower.current;
    if (!pending) return;
    pendingPower.current = null;
    const kind = powerAction;
    let sent = false;
    try {
      if (power && !powerDisabled && pending.session === session.current)
        sent = pending.session.send(11, power.code) === true;
    } catch { /* The control channel can close between the check and send. */ }
    pending.finish(sent);
    cancelPowerPrompt();
    if (sent && kind) {
      powerRequest.current = { session: pending.session, kind, showingBoot: false };
      stopMouseCapture();
      powerTrigger.current = null;
      setClosingTools(false);
      setDrawer(false);
      setExit({ kind, phase: "starting" });
    } else setNotice("전원 요청을 전송할 수 없습니다.");
  });
  useEffect(() => {
    if (!powerCountdown) return;
    const timer = window.setTimeout(() => completePower(), Math.max(0, powerCountdown.deadline - performance.now()));
    return () => window.clearTimeout(timer);
  }, [powerCountdown]);
  useEffect(() => {
    if (exit?.kind !== "shutdown" || exit.phase !== "starting") return;
    const timer = window.setTimeout(() => {
      if (!powerRequest.current) return;
      powerRequest.current = null;
      setExit(undefined);
      setDrawer(true);
      setNotice("PC가 전원 요청에 응답하지 않았습니다.");
    }, powerResponseMs);
    return () => window.clearTimeout(timer);
  }, [exit]);
  function runPowerCountdown(startedAt: number) {
    setPowerCountdown({deadline: startedAt + powerCountdownMs, elapsed: performance.now() - startedAt});
  }
  function startPowerCountdown() {
    const target = session.current;
    const gesture = powerGesture.current;
    if (!target || powerDisabled || pendingPower.current || gesture?.canceled) throw Error("전원 요청을 전송할 수 없습니다.");
    if (!gesture || gesture.releasedAt !== undefined)
      runPowerCountdown(gesture?.releasedAt ?? performance.now());
    return new Promise<void>((resolve, reject) => {
      pendingPower.current = {session: target, finish: sent => {
        if (sent) resolve();
        else reject(Error("전원 요청이 취소되었습니다."));
      }};
    });
  }
  function finishPowerGesture(event: React.PointerEvent, canceled: boolean) {
    const gesture = powerGesture.current;
    if (!gesture || gesture.id !== event.pointerId || gesture.releasedAt !== undefined || gesture.canceled) return;
    if (canceled) {
      gesture.canceled = true;
      pendingPower.current?.finish(false);
      pendingPower.current = null;
      return;
    }
    gesture.releasedAt = performance.now();
    if (pendingPower.current) runPowerCountdown(gesture.releasedAt);
  }
  const settingsSession = access?.hostSettings && connected && drawer && input.mode !== "view" && !desktopBlocked
    ? session.current : null;
  const sortedFrameDelays = showDiagnostics || (drawer && toolPage === "network")
    ? frameDelaySamples.current.slice().sort((a, b) => a - b)
    : [];
  const frameDelay95 = sortedFrameDelays[Math.ceil(sortedFrameDelays.length * 0.95) - 1];
  const inputSettings = <InputPanel value={input} change={changeInput}
    cursorLabel={localAutoCursor ? "커서 표시" : "원격 커서 표시"}
    cursorVisible={!directTouch && !options.hideCursor} cursorLocked={directTouch}
    changeCursor={visible => setOptions(current => ({...current, hideCursor: !visible}))}/>;
  return (
    <>
      {import.meta.env.DEV && preview && !previewAccount ? !stageVisible && <main className="stage">
        {connectionPreview ? <div className="connectionOverlay">
          <article className="connectionWindow">
            <ConnectionGraphic mode="idle"/>
            <div className="connectionDetails">
              <h1>테스트 PC</h1>
              <p className="connectionDetail">시나리오를 선택하고 연결을 테스트하세요.</p>
            </div>
            <div className="connectionActions">
              <select aria-label="연결 시나리오" value={previewScenario} onChange={event => setPreviewScenario(event.target.value)}>
                <option value="success">일반 연결</option>
                <option value="approval">호스트 승인 대기</option>
                <option value="conflict">기존 연결 감지</option>
                <option value="conflict-view">기존 연결 감지 · 보기만 허용</option>
                <option value="failure">호스트 응답 없음</option>
              </select>
              <GlassControlButton type="button" className="deskButton primary"
                onClick={() => void connect(previewScenario, "테스트 PC")}>테스트 연결</GlassControlButton>
            </div>
          </article>
        </div> :
        <article className="connectStatus sessionProgress">
          <span className="connectGlyph"><Icon name="computer" size={26}/></span>
          <h1>테스트 PC</h1>
          <p>모의 원격 화면과 세션 제어판을 테스트합니다.</p>
          <GlassControlButton type="button" className="deskButton primary" onClick={() => void connect("preview", "테스트 PC")}>테스트 연결</GlassControlButton>
        </article>}
      </main> : <Dashboard connect={connect} hidden={stageVisible}
        previewAccount={previewAccount}
        direct={<article>
          <Logo size={44}/><h1>호스트 직접 연결</h1>
          <form onSubmit={event => { event.preventDefault(); void connect(code.trim()); }}>
            <label htmlFor="invite">호스트 초대 코드</label>
            <input id="invite" type="password" autoComplete="off" required value={code}
              onChange={event => setCode(event.target.value)} />
            <GlassControlButton type="submit" className="deskButton primary" disabled={!code.trim()}>연결 요청</GlassControlButton>
          </form>
        </article>} />}
        <section
          ref={stage}
          className={"stage" + (rotated ? " rotated" : "") + (directTouch ? " directTouch" : "") + (mouseCaptured ? " mouseCaptured" : "") +
            (localAutoCursor && (options.hideCursor || showRetainedCursor) ? " hideNativeCursor" : "")}
          data-session-active={remoteSurfaceActive}
          data-keyboard-controls={keyboardAllowed}
          data-keyboard-docked={keyboardAllowed && keyboardPanel.open && keyboardPanel.placement === "docked"}
          hidden={!stageVisible}
          onContextMenu={event => {
            if (remoteSurfaceActive && !(event.target instanceof HTMLTextAreaElement)) event.preventDefault();
          }}
          onKeyDown={(e) => {
            if (drawer && e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onKeyUp={(e) => {
            if (drawer && e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (powerAction) cancelPowerPrompt();
              else dismissMenu();
            }
          }}
        >
          {/* Keep decoded frames on the video compositor, including during overlay redraws. */}
          <div className="sessionVideoSurface" data-glass-skip="" inert={!remoteSurfaceActive}>
          <video
            ref={video}
            autoPlay
            playsInline
            muted
            onLoadedData={() => setFirstVideo(true)}
            onPlaying={() => setFirstVideo(true)}
            tabIndex={drawer || desktopBlocked ? -1 : 0}
            aria-label="원격 데스크톱"
            draggable={false}
            onPointerMove={(e) => pointer(e, "move")}
            onPointerDown={(e) => pointer(e, "down")}
            onPointerUp={(e) => pointer(e, "up")}
            onPointerLeave={e => {
              if (e.pointerType !== "mouse") return;
              sharedPointer.current = undefined;
              lastRawMouseMove.current = -Infinity;
              if (!indirectInput.current) surfaceMousePoint.current = undefined;
              if (mouseCapture.current?.surfacePointer) stopMouseCapture();
              else if (autoPointer && !indirectInput.current && !mouseCapture.current?.active &&
                       !document.pointerLockElement) updateMouseButtons(0);
            }}
            onPointerCancel={cancelPointer}
            onLostPointerCapture={(e) => {
              if (autoPointer) cancelPointer(e);
              else if (contacts.current.has(e.pointerId) || pad.current.points.has(e.pointerId)) release();
            }}
            onBlur={() => {
              if (!mouseCapture.current) release();
            }}
            onKeyDown={(e) => keyboard(e, true)}
            onKeyUp={(e) => keyboard(e, false)}
          />
          </div>
          {(directTouch || autoPointer) && <div ref={touchIndicators} className="touchIndicators" aria-hidden="true" />}
          {localAutoCursor && <span ref={retainedCursor} className="localCursor" aria-hidden="true"
            hidden={!showRetainedCursor || options.hideCursor || drawer || desktopBlocked}>
            <svg viewBox="0 0 16 20" width="16" height="20">
              <path d="M1 1v15l4-4 3 6 2-1-3-6h6z" stroke="currentColor" strokeLinejoin="round"/>
            </svg>
          </span>}
          {localDesktopRequired && <div className="desktopWait" role="status">
            <strong>호스트 PC에서 확인이 필요합니다</strong>
            <span>Windows 권한 요청에 응답하거나 잠금을 해제하면 원격 화면으로 돌아갑니다.</span>
          </div>}
          {busy && !desktopBlocked && <SessionNotices korean={imeKorean} capsLock={capsLock} keyboard={keyboardNotice} mouse={mouseNotice}
            disableOptics={!firstVideo || rotated}/>}
          {busy && firstVideo && showDiagnostics && <aside className="sessionDiagnostics" aria-label="실시간 연결 진단">
            <dl>
              <div><dt>지연</dt>
                <dd>왕복 {value(metrics.rtt)} ms · 지터 {value(metrics.jitter, 1)} ms</dd>
                <dd>버퍼 {value(metrics.recentBuffer, 1)} ms · 표시 {value(frameDisplayDelay.current, 1)} ms · P95 {value(frameDelay95, 1)} ms</dd>
              </div>
              <div><dt>패킷 손실률</dt>
                <dd>최근 {value(metrics.recentLoss, 2)}% · 누적 {value(metrics.loss, 2)}%</dd>
              </div>
              <div><dt>네트워크 전송 속도</dt>
                <dd>송출 {value(metrics.hostMbps, 1)} · 수신 {value(metrics.networkMbps, 1)} Mbps</dd>
              </div>
              <div><dt>프레임</dt>
                <dd>수신 {value(metrics.receivedFPS)} · 디코딩 {value(metrics.fps)} · 표시 {value(metrics.presentedFPS)} FPS</dd>
                <dd>프레임당 디코딩 {value(metrics.recentDecode, 1)} ms · 드롭 {value(metrics.dropped)}</dd>
              </div>
            </dl>
          </aside>}
          {drawer && (
            <div
              className="menuBackdrop"
              aria-hidden="true"
              onPointerDown={event => {
                event.stopPropagation();
                pressedDrawerBackdrop.current = event.isPrimary && event.button === 0;
              }}
              onPointerCancel={() => { pressedDrawerBackdrop.current = false; }}
              onClick={event => {
                event.stopPropagation();
                if (!pressedDrawerBackdrop.current) return;
                pressedDrawerBackdrop.current = false;
                if (powerAction) cancelPowerPrompt();
                else dismissMenu();
              }}
              onContextMenu={event => event.preventDefault()}
            />
          )}
          {(waitingForRestart || !exit && (connectionWindowVisible || bootTarget && !busy)) && <ConnectionWindow host={peer || "Windows 호스트"}
            steps={waitingForRestart ? bootSteps : connectionSteps} relay={connectionRelay}
            rebooting={waitingForRestart || Boolean(bootTarget)} reconnecting={reconnecting && !waitingForRestart && !bootTarget}
            conflict={conflict} choose={resolveConflict} cancel={cancelConnection}/>}
          {exit && !waitingForRestart && <ConnectionExit kind={exit.kind} ended={exit.phase === "ended"}/>}
          {!exit && connectionFailure && <ConnectionFailure host={connectionFailure.name} reason={connectionFailure.reason}
            close={() => setConnectionFailure(undefined)}
            retry={() => void connect(connectionFailure.target, connectionFailure.name)}/>}
          {!exit && connectionHandoff && <ConnectionConfirmation handoff={connectionHandoff}/>}
          {busy && !exit && firstVideo && <FloatingControl stage={stage} control={floatingButton} expanded={drawer} optical={!rotated && !desktopBlocked}
            toggle={() => {
              if (drawer) dismissMenu();
              else openSessionSettings();
            }} />}
          {keyboardAllowed && <KeyboardLauncher trigger={keyboardButton} optical={!rotated}
            hidden={drawer} choosing={choosingKeyboard} state={keyboardPanel}
            onToggle={toggleVirtualKeyboard} onChoose={showVirtualKeyboard} onDismiss={() => setChoosingKeyboard(false)}/>}
          {busy && !exit && firstVideo && <VirtualKeyboard stage={stage} trigger={keyboardButton} korean={imeKorean} capsLock={capsLock}
            state={keyboardAllowed ? keyboardPanel : { ...keyboardPanel, open: false }}
            onKey={sendVirtualKey} onClose={hideVirtualKeyboard}/>}
          {(drawer || closingTools) && <DockControlAccent.Provider value={dockAccent}>
          <aside id="session-tools" ref={drawerPanel} className="sessionDrawer dockDrawer" aria-label="세션 설정" inert={!drawer}
            style={{"--dock-accent":dockAccent} as React.CSSProperties}>
            <svg className="dockThumbFilter" aria-hidden="true" width="0" height="0">
              <defs>
                <filter id="desklink-slider-graphite" colorInterpolationFilters="sRGB">
                  {/* The kit draws the white thumb and the rail on one canvas. Tint only the bright thumb. */}
                  <feColorMatrix type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  1 0 0 0 0"/>
                  <feComponentTransfer>
                    <feFuncA type="linear" slope="12" intercept="-9.5"/>
                  </feComponentTransfer>
                  <feComposite operator="in" in2="SourceGraphic" result="thumb"/>
                  <feFlood floodColor="#424950"/>
                  <feComposite operator="in" in2="thumb"/>
                  <feComposite operator="over" in2="SourceGraphic"/>
                </filter>
              </defs>
            </svg>
            <header className="drawerTitle" data-panel-content="" data-glass-host="" data-power={Boolean(power)}>
              <Lens backdrop=".stage" disabled={!firstVideo || rotated || desktopBlocked} optics={headerOptics}/>
              <div className="dockHeaderIntro" inert={Boolean(power)}>
                <div className="dockIdentity"><Icon name="computer" size={20}/><h2>{peer || "원격 제어"}</h2>
                  {connected && <span className="dockConnected" aria-hidden="true"/>}
                </div>
                <div className="dockStatus">
                  {connected ? <>
                    <div className="dockLiveMetrics" role="group" aria-label="실시간 수신 통계">
                      <RollingMetric value={metrics.fps} unit="FPS" label="수신 프레임"/>
                      <RollingMetric value={metrics.mbps} unit="Mbps" label="수신 속도"/>
                      <span className="dockMetric" title="코덱">{metrics.codec?.toUpperCase() || "—"}</span>
                      <RollingMetric value={metrics.rtt} unit="ms" label="왕복 지연 시간"/>
                    </div>
                    {viewOnly && <span className="dockViewOnly">보기 전용</span>}
                  </> : <span>{message}</span>}
                </div>
              </div>
              <div className="dockHeaderActions" inert={Boolean(power)}>
                <div className="dockMediaActions">
                  <GlassControlButton type="button" className="deskIcon dockTheme" aria-label="화면 테마 전환" title="화면 테마 전환"
                    onClick={() => setTheme(getComputedStyle(document.documentElement).colorScheme === "dark" ? "light" : "dark")}>
                    <Icon name="moon" size={17}/><Icon name="sun" size={17}/>
                  </GlassControlButton>
                  {document.fullscreenEnabled && <GlassControlButton type="button" className="deskIcon" aria-label="전체 화면" title="전체 화면"
                    onClick={() => {
                      const request = document.fullscreenElement ? document.exitFullscreen() : stage.current?.requestFullscreen();
                      void request?.catch(() => setNotice("전체 화면을 전환할 수 없습니다."));
                    }}><Icon name="expand" size={17}/></GlassControlButton>}
                  <GlassControlButton type="button" className="deskIcon" aria-label="화면 회전" aria-pressed={rotated}
                    title={rotated ? "화면 회전 해제" : "화면 회전"} onClick={() => { release(); rotate(!rotated); }}>
                    <Icon name={rotated ? "restoreScreen" : "rotateScreen"} size={18}/>
                  </GlassControlButton>
                  <GlassControlButton type="button" className="deskIcon" aria-label="원격 오디오" aria-pressed={audible}
                    title={audible ? "원격 오디오 끄기" : "원격 오디오 켜기"} onClick={() => {
                      if (session.current?.sound(!audible)) { setAudible(!audible); setNotice(""); }
                      else setNotice("오디오 채널이 준비되지 않았습니다.");
                    }}><Icon name={audible ? "speaker" : "speakerOff"} size={18}/></GlassControlButton>
                </div>
                <div className="dockConnectionActions">
                  {(Object.keys(powerActions) as Array<keyof typeof powerActions>).map(action => {
                    const {verb, icon} = powerActions[action];
                    const label = `PC ${verb}`;
                    return <GlassControlButton key={action} type="button" className={`deskIcon ${action === "shutdown" ? "dockShutdown" : "dockRestart"}`}
                      aria-label={label} title={label} disabled={powerDisabled} onClick={event => {
                        powerTrigger.current = event.currentTarget;
                        setPowerAction(action);
                      }}><Icon name={icon} size={17}/></GlassControlButton>;
                  })}
                  {session.current && firstVideo && <GlassControlButton type="button" className="deskIcon dockDisconnect" aria-label="연결 종료" title="연결 종료" onClick={() => session.current?.close("연결 종료")}><Icon name="unlink" size={17}/></GlassControlButton>}
                  <GlassControlButton className="deskIcon dockClose" ref={closeMenu} aria-label="닫기" title="닫기" onClick={dismissMenu}><Icon name="close" size={18}/></GlassControlButton>
                </div>
              </div>
              {power && <div className="dockPowerPrompt" role="dialog" aria-labelledby="dock-power-title">
                <h2 id="dock-power-title" title={peer}>PC를 {power.verb}할까요?</h2>
                <GlassControlButton className="deskIcon dockPowerCancel" type="button" ref={cancelPower} aria-label="전원 확인 닫기" title="취소" onClick={cancelPowerPrompt}><Icon name="close" size={18}/></GlassControlButton>
                <div className="dockPowerTrack" onPointerDownCapture={event => {
                  if (event.isPrimary && event.button === 0 && !pendingPower.current)
                    powerGesture.current = {id: event.pointerId};
                }} onPointerUpCapture={event => finishPowerGesture(event, false)}
                  onPointerCancelCapture={event => finishPowerGesture(event, true)}
                  onLostPointerCapture={event => finishPowerGesture(event, true)}
                  onKeyDownCapture={() => {
                    if (!pendingPower.current && (powerGesture.current?.canceled || powerGesture.current?.releasedAt !== undefined))
                      powerGesture.current = null;
                  }}>
                  <GlassSlideToConfirm className="dockPowerSlide" size="sm" hint={false} shimmer={false} threshold={.98} fill={false}
                    icon={<Icon name={power.icon} size={16}/>} pendingLabel={powerCountdown ? "실행 대기 중" : "손을 놓으세요"}
                    successLabel="요청 전송" errorLabel="다시 시도하세요" disabled={powerDisabled}
                    fillClassName={powerAction === "shutdown" ? "dockPowerRed" : "dockPowerGreen"}
                    onConfirm={startPowerCountdown}>{`밀어서 ${power.verb}`}</GlassSlideToConfirm>
                </div>
                {powerCountdown && <div className="dockPowerCountdown" role="progressbar" aria-label="전원 요청 대기">
                  <span style={{animationDuration:`${powerCountdownMs}ms`, animationDelay:`${-powerCountdown.elapsed}ms`}}/>
                </div>}
              </div>}
            </header>
            <div className="toolNav dockNav" data-panel-content=""><Segments label="세션 도구" value={toolPage} options={sessionTabs} change={pages.select}/></div>
            <div className="toolBody dockBody" data-panel-content="" ref={pages.body} onScroll={({currentTarget}) => {
              currentTarget.toggleAttribute("data-scrolled", currentTarget.scrollTop > 1);
            }}><div className="dockPages">
            {pages.shows("display") && <div key="display" {...pages.pageProps("display")}>
            <DockSection title="디스플레이">
              {busy && session.current && <DisplayPanel session={session.current} viewOnly={input.mode === "view"} allowHostChanges={access?.hostChanges !== false}
                active={drawer && toolPage === "display" && connected} releaseInput={release}
                displayFit={() => {
                  const {width, height, fps} = settings({...options, resolution:"auto"}, video.current ?? undefined);
                  return {width, height, fps};
                }}/>}
              <Segments label="화면 설정" value={displayMode} options={[["device","화면 맞춤","client"],["host","실제 크기","computer"],["custom","직접 설정","settings"]]} change={mode => {
                release();
                if (displayMode === "custom" || !customDisplay.current) customDisplay.current = {zoom, resolution:options.resolution};
                setDisplayMode(mode);
                const saved = customDisplay.current;
                setZoom(mode === "custom" ? saved.zoom : 1);
                setOptions({...options, resolution:mode === "custom" ? saved.resolution : mode === "host" ? "native" : "auto"});
              }}/>
              <div className="dockCustom" data-open={displayMode === "custom"} inert={displayMode !== "custom"}><div><div>
                <ResolutionSetting value={options.resolution} change={resolution => setOptions({...options,resolution})}/>
                <ScrubField label="확대" unit="%" value={Math.round(zoom * 20) * 5} min={100} max={400} step={5} change={percent => { release(); setZoom(percent/100); }}/>
              </div></div></div>
            </DockSection>
            <DockSection title="전송 품질">
              <QualityPanel value={options} onChange={setOptions} showResolution={false}/>
            </DockSection>
            </div>}
            {pages.shows("control") && <div key="control" {...pages.pageProps("control")}>
              <DockSection title="포인터 및 기본 입력">{inputSettings}
                {(directTouch || autoPointer) && touchStatus && <small className="touchStatus">{touchStatus}</small>}
              </DockSection>
              <DockSection title="클립보드">
              <SlidingToggle label="텍스트 클립보드 동기화" checked={clipboard.enabled} disabled={!clipboardAvailable && !clipboard.enabled} change={clipboard.toggle}/>
              {clipboardAvailable && <DockDetails title="클립보드 전송">
                <textarea
                  aria-label="클립보드 텍스트"
                  placeholder="Windows로 보낼 텍스트를 붙여넣으세요."
                  value={clipboard.text}
                  onChange={(e) => clipboard.setText(e.target.value)}
                />
                <div className="shortcutRow dockClipboardActions">
                  <GlassControlButton type="button" aria-label="Windows에서 가져오기" title="Windows에서 가져오기"
                    disabled={clipboard.working} onClick={() => void clipboard.transfer("from-host")}>
                    <Icon name="windows"/><Icon name="arrowRight" size={16}/><Icon name="client"/>
                  </GlassControlButton>
                  {clipboard.canReadDevice && <GlassControlButton type="button" aria-label="이 기기 클립보드 보내기" title="이 기기 클립보드 보내기"
                    disabled={clipboard.working} onClick={() => void clipboard.transfer("device-to-host")}>
                    <Icon name="windows"/><Icon name="arrowLeft" size={16}/><Icon name="client"/>
                  </GlassControlButton>}
                  <GlassControlButton type="button" aria-label="Windows로 보내기" title="입력한 텍스트를 Windows로 보내기"
                    disabled={clipboard.working || !clipboard.text} onClick={() => void clipboard.transfer("to-host")}>
                    <Icon name="windows"/><Icon name="arrowLeft" size={16}/><Icon name="logs"/>
                  </GlassControlButton>
                </div>
              </DockDetails>}
              {clipboard.status && <small role="status">{clipboard.status}</small>}
              </DockSection></div>}
              {pages.shows("network") && <div key="network" {...pages.pageProps("network")}>
                <DockSection title="연결 상태" status={<small>{metrics.route || "경로 확인 중"}</small>}>
                  <div className="dockMetrics" aria-label="현재 연결 통계">
                    <div><small>지연 시간</small><strong>{value(metrics.rtt)} ms</strong></div>
                    <div><small>FPS</small><strong>{value(metrics.fps)} FPS</strong></div>
                    <div><small>수신 해상도</small><strong>{metrics.width ? metrics.width + " × " + metrics.height : "측정 중"}</strong></div>
                    <div><small>송출</small><strong>{value(metrics.hostMbps, 1)} Mbps</strong></div>
                    <div><small>수신</small><strong>{value(metrics.networkMbps, 1)} Mbps</strong></div>
                    <div><small>코덱</small><strong>{metrics.codec || "측정 중"}</strong></div>
                  </div>
                </DockSection>
                <DockSection title="보안">
                    {([["privacy","화면 가리기",privacy],["mute","스피커 음소거",hostMute]] as const).map(([action,label,enabled]) =>
                      <SlidingToggle key={action} label={label} checked={enabled}
                        disabled={input.mode === "view" || message !== "연결됨" || (action === "privacy" && access?.hostChanges === false)}
                        change={next => { void session.current?.tool(action,next).catch(error => setNotice(error.message)); }}/>)}
                    {privacy && <small>Ctrl + Alt + Shift + F12로 화면을 복원할 수 있습니다.</small>}
              <SlidingToggle label="연결 종료 시 PC 잠금" checked={lockEnd}
                  disabled={input.mode === "view" || message !== "연결됨" || access?.hostChanges === false}
                  change={next => { setLockEnd(next); session.current?.send(10, next ? 1 : 0); }}/>
                  {(access?.clipboard === false || access?.hostChanges === false) && <small>일부 기능은 PC의 계정 메뉴에서 허용해야 합니다.</small>}
                </DockSection>
                {settingsSession && toolPage === "network" && <HostSettings session={settingsSession}/>}
                <DockDetails title="상세 연결 진단">
              <p>{clientVersionLabel} · Windows {remoteHostVersion || "버전 확인 불가"}</p>
              <p>{visualState}</p>
              {metrics.srtpCipher && <p>미디어 암호화 · {metrics.srtpCipher}</p>}
              {metrics.dtlsCipher && <p>입력·클립보드 암호화 · {metrics.dtlsCipher}</p>}
              <div className="controls">
                <span>{metrics.route || "경로 확인 중"}</span>
                {metrics.codec && <span>{metrics.codec.toUpperCase()}</span>}
                <span>
                  {metrics.width
                    ? metrics.width + " × " + metrics.height
                    : "영상 대기"}
                </span>
                <span>{value(metrics.fps)} FPS</span>
                <span>RTT {value(metrics.rtt)} ms</span>
              </div>
              {metrics.av1Fallback && <p>{metrics.av1Fallback === "offer" ?
                "이 기기의 WebRTC에서 AV1을 제안하지 않았습니다." : "AV1 협상이 성립하지 않았습니다."}</p>}
              <p>
                수신 {value(metrics.receivedFPS)} FPS · 디코딩 {value(metrics.fps)} FPS · 표시 {value(metrics.presentedFPS)} FPS
              </p>
              <p>송출 {value(metrics.hostMbps, 1)} Mbps · 수신 {value(metrics.networkMbps, 1)} Mbps</p>
              <p>수신 영상 {value(metrics.mbps, 1)} Mbps · 전송 요청 {value(metrics.target)} Mbps</p>
              <p>
                최근 패킷 손실률 {value(metrics.recentLoss, 2)}% · 최근 버퍼 대기 {value(metrics.recentBuffer, 1)} ms · 최근 프레임당 디코딩 {value(metrics.recentDecode, 1)} ms
              </p>
              <p>
                지터 {value(metrics.jitter, 1)} ms · 누적 패킷 손실률{" "}
                {value(metrics.loss, 2)}% · 드롭 {value(metrics.dropped)} 프레임
              </p>
              <p>
                평균 디코딩 {value(metrics.decode, 1)} ms · 평균 지터 버퍼 대기{" "}
                {value(metrics.buffer, 1)} ms
              </p>
              {frameDisplayDelay.current !== undefined && (
                <p>영상 수신부터 표시까지 약 {value(frameDisplayDelay.current, 1)} ms · 최근 P95 {value(frameDelay95, 1)} ms</p>
              )}
              <SlidingToggle label="연결 진단 정보 화면에 표시" checked={showDiagnostics} change={setShowDiagnostics}/>
                </DockDetails>
              </div>}
            </div></div>
            {notice && <footer className="drawerFooter" data-panel-content=""><p role="alert">{notice}</p></footer>}
          </aside></DockControlAccent.Provider>}
        </section>
        <p role="status" hidden={!busy || showConnection || Boolean(exit)} className="srOnly">
          {message}
        </p>
    </>
  );
}
const root = createRoot(document.getElementById("root")!);
if (import.meta.env.DEV && location.pathname === "/keyboard-preview") {
  void import("./keyboard-preview").then(({KeyboardPreview}) => root.render(<KeyboardPreview/>));
} else if (import.meta.env.DEV && ["/session-preview", "/connection-preview"].includes(location.pathname)) {
  void import("./session-preview").then(({PreviewSession}) =>
    root.render(<App preview={PreviewSession} connectionPreview={location.pathname === "/connection-preview"}/>));
} else if (import.meta.env.DEV && location.pathname === "/dashboard-preview") {
  void Promise.all([import("./session-preview"), import("./dashboard-preview")]).then(([{PreviewSession}, {previewAccount}]) =>
    root.render(<App preview={PreviewSession} previewAccount={previewAccount}/>));
} else {
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.has("manage") && !onlineApp) {
    sessionStorage.setItem("desklink.manager", params.get("manage")!);
    sessionStorage.setItem("desklink.manager.page", params.get("panel") === "settings" ? "settings" : "home");
    history.replaceState(null, "", location.pathname);
  }
  const manager = !onlineApp && sessionStorage.getItem("desklink.manager");
  root.render(manager
    ? <Manager token={manager} initialPage={sessionStorage.getItem("desklink.manager.page") === "settings" ? "accounts" : "home"}/>
    : <App/>);
}
