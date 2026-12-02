import React, { useEffect, useEffectEvent, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Session, type ConnectionChoice, type Metrics } from "./session";
import { scans } from "./keys";
import "./style.css";
import { iPadApp, loadQualityOptions, onlineApp, saveQualityOptions, type Options } from "./cloud";
import { QualityPanel } from "./panels";
import { InputPanel, inputDefaults, type InputOptions } from "./input-settings";
import "./workspace.css";
import { GameControls } from "./game-controls";
import { GamepadRelay } from "./gamepad";
import { DisplayPanel } from "./display-panel";
import "./session-menu.css";
import "./console.css";
import "./design.css";
import "./remote.css";
import { clientVersionLabel } from "./version";

function nativeControl(action: "mouse" | "session", value: string) {
  const control = (window as Window & {
    webkit?: { messageHandlers?: { desklinkControl?: { postMessage: (message: object) => void } } };
  }).webkit?.messageHandlers?.desklinkControl;
  if (control) control.postMessage({ action, value });
  else location.assign(`desklink-app://${action}?value=${value}`);
  return Boolean(control);
}
import { Dashboard } from "./dashboard";
import { FloatingControl } from "./floating-control";
import { Icon } from "./design";
import { Manager } from "./host-dashboard";
import { useClipboardSync } from "./clipboard";

function App() {
  const [toolPage, setToolPage] = useState<"control" | "display" | "host" | "network">("control");
  const closeMenu = useRef<HTMLButtonElement>(null);
  const [savedInput, setInput] = useState<InputOptions>(() => {
    try {
      return {
        ...inputDefaults,
        ...JSON.parse(localStorage.getItem("desklink.input") || "{}"),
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
  const [touchStatus,setTouchStatus]=useState("호스트 터치 지원 확인 중");
  const [imeNotice, setIMENotice] = useState("");
  const imeTimer = useRef(0);
  const lastIMEKey = useRef<{ source: string; time: number } | undefined>(undefined);
  const pad = useRef({
    points: new Map<number, { x: number; y: number }>(),
    started: 0, distance: 0, pinch: 0, wheel: 0, lastTap: 0, multi: false, dragging: false,
  });
  const [rotated, rotate] = useState(false),
    [audible, setAudible] = useState(false);
  const [viewSize, setViewSize] = useState<"fit" | "actual" | "zoom">("fit");
  const [zoom, setZoom] = useState(1);
  const [firstVideo, setFirstVideo] = useState(false);
  const nativeSession = useRef(false);
  const [notice, setNotice] = useState(""),
    [game, setGame] = useState(false);
  const [typed, setTyped] = useState(""),
    [typing, setTyping] = useState(false);
  const [lockEnd, setLockEnd] = useState(false);
  const [privacy, setPrivacy] = useState(false),
    [hostMute, setHostMute] = useState(false);
  const [mouseKeys, setMouseKeys] = useState(false);
  const [xbox, setXbox] = useState(false);
  const [access, setAccess] = useState<{ clipboard: boolean; hostChanges: boolean }>();
  const contacts = useRef(
    new Map<number, { slot: number; x: number; y: number; pen: boolean }>(),
  );
  const mouseButtons = useRef(0);
  const nativeMouse = iPadApp || navigator.userAgent.includes("DesklinkAndroid/1.1");
  type MouseCaptureRequest = { active: boolean; timer: number; retry?: number; x: number; y: number; reason?: string; unlockKeyboard?: () => void };
  const mouseCapture = useRef<MouseCaptureRequest | null>(null);
  const autoMouseFailed = useRef(false);
  const fallbackMouse = useRef<{ x: number; y: number } | undefined>(undefined);
  const floatingButton = useRef<HTMLButtonElement>(null);
  const escapeHold = useRef<number | undefined>(undefined);
  const [mouseCaptured, setMouseCaptured] = useState(false);
  const [mouseNotice, setMouseNotice] = useState("");
  const pressedKeys = useRef(new Set<string>());
  const lastFrame = useRef(0),
    lastInteraction = useRef(0),
    lastRecovery = useRef(0);
  const frameDisplayDelay = useRef<number | undefined>(undefined);
  const [options, setOptions] = useState<Options>(loadQualityOptions);
  const [remoteHostVersion, setRemoteHostVersion] = useState("");
  const directTouch = input.mode === "direct";
  const forceHideCursor = directTouch && !mouseCaptured;
  const captureOptions = forceHideCursor ? { ...options, hideCursor: true } : options;
  const [code, setCode] = useState(""),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("연결 대기"),
    [metrics, setMetrics] = useState<Metrics>({});
  const [conflict, setConflict] = useState<{ canView: boolean }>();
  const chooseConnection = useRef<(choice: ConnectionChoice) => void>(null);
  function resolveConflict(choice: ConnectionChoice) {
    chooseConnection.current?.(choice);
    chooseConnection.current = null;
    setConflict(undefined);
  }
  const video = useRef<HTMLVideoElement>(null),
    stage = useRef<HTMLElement>(null),
    session = useRef<Session | null>(null);
  const clipboardAvailable = busy && message === "연결됨" && input.mode !== "view" && access?.clipboard !== false;
  const clipboard = useClipboardSync(session.current, clipboardAvailable);
  const release = () => {
    mouseButtons.current = 0;
    pad.current.points.clear();
    pad.current.dragging = false;
    pad.current.lastTap = 0;
    contacts.current.clear();
    pressedKeys.current.clear();
    session.current?.send(5);
  };
  function stopMouseCapture() {
    const request = mouseCapture.current;
    mouseCapture.current = null;
    fallbackMouse.current = undefined;
    floatingButton.current?.removeAttribute("data-locked-hover");
    clearTimeout(request?.timer);
    clearTimeout(request?.retry);
    clearTimeout(escapeHold.current);
    escapeHold.current = undefined;
    request?.unlockKeyboard?.();
    if (nativeMouse && request) nativeControl("mouse", "unlock");
    if (document.pointerLockElement && document.pointerLockElement === video.current)
      document.exitPointerLock();
    setMouseCaptured(false);
    setMouseNotice("");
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
    setDrawer(false);
    video.current?.focus();
  }
  function openSessionSettings() {
    stopMouseCapture();
    setDrawer(true);
  }
  useEffect(() => {
    const candidate = session.current;
    if (!drawer || message !== "연결됨" || access || !candidate) return;
    void candidate.tool("permissions").then(raw => {
      if (session.current !== candidate) return;
      const value = JSON.parse(raw);
      if (typeof value.clipboard === "boolean" && typeof value.hostChanges === "boolean")
        setAccess({ clipboard: value.clipboard, hostChanges: value.hostChanges });
      if (typeof value.hostVersion === "string" && /^\d+\.\d+\.\d+$/.test(value.hostVersion))
        setRemoteHostVersion(value.hostVersion);
    }).catch(() => { /* Legacy hosts do not report permissions. */ });
  }, [drawer, message, access]);
  useEffect(() => {
    if (drawer) closeMenu.current?.focus();
    const handleBack = (event: Event) => {
      if (!drawer) return;
      event.preventDefault();
      dismissMenu();
    };
    window.addEventListener("desklink:back", handleBack);
    return () => window.removeEventListener("desklink:back", handleBack);
  }, [drawer]);
  useEffect(() => {
    const showing = busy && firstVideo;
    if (nativeSession.current !== showing && (iPadApp || navigator.userAgent.includes("DesklinkAndroid/"))) {
      nativeSession.current = showing;
      nativeControl("session", showing ? "open" : "closed");
    }
  }, [busy, firstVideo]);
  useEffect(() => {
    const v = video.current;
    if (!busy || !v) return;
    function resize() {
      if (!v) return;
      const fit = Math.min(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight);
      const scale = viewSize === "actual" && Number.isFinite(fit) && fit > 0
        ? 1 / (fit * devicePixelRatio) : viewSize === "zoom" ? zoom : 1;
      v.style.setProperty("--view-scale", String(scale));
    }
    const observe = new ResizeObserver(resize);
    observe.observe(v);
    v.addEventListener("resize", resize);
    resize();
    return () => { observe.disconnect(); v.removeEventListener("resize", resize); };
  }, [busy, viewSize, zoom, rotated]);
  function shortcut(...codes: string[]) {
    if (input.mode === "view" || !input.keyboard) return;
    codes.forEach((code) => session.current?.send(3, scans[code], 0, 1));
    codes.reverse().forEach((code) => session.current?.send(3, scans[code]));
    lastInteraction.current = performance.now();
  }
  useEffect(() => {
    const v = video.current;
    if (!busy || !v) return;
    let id = 0,
      seen = false,
      previous = -1;
    const hold = window.setInterval(() => {
      const first = contacts.current.values().next().value;
      if (first && !first.pen) session.current?.send(8, first.x, first.y, first.slot * 4 + 1);
    }, 50);
    frameDisplayDelay.current = undefined;
    const frame: VideoFrameRequestCallback = (_time, metadata) => {
      seen = true;
      lastFrame.current = performance.now();
      if (metadata.receiveTime !== undefined && metadata.expectedDisplayTime >= metadata.receiveTime) {
        const delay = metadata.expectedDisplayTime - metadata.receiveTime;
        frameDisplayDelay.current = (frameDisplayDelay.current ?? delay) * 0.9 + delay * 0.1;
      }
      id = v.requestVideoFrameCallback(frame);
    };
    if (v.requestVideoFrameCallback) id = v.requestVideoFrameCallback(frame);
    const tick = setInterval(() => {
      if (document.hidden) return;
      if (
        !("requestVideoFrameCallback" in HTMLVideoElement.prototype) &&
        v.currentTime !== previous &&
        v.readyState >= 2
      ) {
        previous = v.currentTime;
        lastFrame.current = performance.now();
        seen = true;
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
      if (id) v.cancelVideoFrameCallback(id);
    };
  }, [busy]);
  useEffect(() => {
    const hide = () => {
      if (document.hidden) stopMouseCapture();
    };
    window.addEventListener("blur", stopMouseCapture);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("blur", stopMouseCapture);
      document.removeEventListener("visibilitychange", hide);
      stopMouseCapture();
      session.current?.close("연결 종료");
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
  }, [options, rotated, forceHideCursor]);
  async function connect(target: string, name = "Windows 호스트") {
    if (!video.current || session.current) return;
    autoMouseFailed.current = false;
    setMessage("연결 준비 중");
    setMetrics({});
    setBusy(true);
    setViewOnly(false);
    setToolPage("control");
    setDrawer(false);
    setAudible(false);
    rotate(false);
    setViewSize("fit");
    setZoom(1);
    setFirstVideo(false);
    setNotice("");
    setAccess(undefined);
    setRemoteHostVersion("");
    setGame(false);
    setTyping(false);
    setTyped("");
    setLockEnd(false);
    setPrivacy(false);
    setHostMute(false);
    setMouseKeys(false);
    setXbox(false);
    setPeer(name);
    setTouchStatus("호스트 터치 지원 확인 중");
    clearTimeout(imeTimer.current);
    setIMENotice("");
    setVisualState("첫 화면 대기");
    lastFrame.current = performance.now();
    lastInteraction.current = 0;
    lastRecovery.current = -15000;
    let candidate: Session | null = null;
    try {
      candidate = new Session(
        video.current,
        (status) => {
          if (status !== "연결됨" && mouseCapture.current) stopMouseCapture();
          setMessage(status);
        },
        (m) => {
          resolveConflict("cancel");
          stopMouseCapture();
          session.current = null;
          setDrawer(false);
          setBusy(false);
          setMessage(m);
        },
        setMetrics,
        () => {
          setAudible(false);
          setNotice("호스트 오디오를 재생할 수 없습니다.");
        },
        (action, enabled) => {
          if (action === "privacy") setPrivacy(enabled);
          if (action === "mute") setHostMute(enabled);
          if (action === "gamepad") setXbox(enabled);
        },
        setTouchStatus,
        setPeer,
        showIME,
        setMouseNotice,
      );
      session.current = candidate;
      setCode("");
      await candidate.start(target, captureOptions, ({ canView }) => new Promise(resolve => {
        chooseConnection.current = resolve;
        setConflict({ canView });
      }), () => {
        stopMouseCapture();
        setViewOnly(true);
      });
    } catch (err) {
      if (session.current !== candidate) return;
      const m = err instanceof Error ? err.message : "연결 실패";
      candidate?.close(m);
      setBusy(false);
      setMessage(m);
    }
  }
  function coords(e: React.PointerEvent<HTMLVideoElement>) {
    const v = e.currentTarget,
      r = v.getBoundingClientRect();
    if (!v.videoWidth) return;
    const width = rotated ? r.height : r.width,
      height = rotated ? r.width : r.height;
    const dx = rotated ? e.clientY - r.top : e.clientX - r.left;
    const dy = rotated ? r.right - e.clientX : e.clientY - r.top;
    const scale = Math.min(width / v.videoWidth, height / v.videoHeight);
    const w = v.videoWidth * scale,
      h = v.videoHeight * scale;
    const axis = (n: number) => Math.round(Math.max(0, Math.min(n, 1)) * 65535);
    const x = (dx - (width - w) / 2) / w;
    const y = (dy - (height - h) / 2) / h;
    if ((x < 0 || x > 1 || y < 0 || y > 1) && !v.hasPointerCapture(e.pointerId))
      return;
    return [axis(x), axis(y)] as const;
  }
  function pointer(
    e: React.PointerEvent<HTMLVideoElement>,
    action: "move" | "down" | "up",
  ) {
    if (drawer || input.mode === "view") return;
    if (e.pointerType === "mouse") {
      if (mouseCapture.current?.active || document.pointerLockElement === e.currentTarget) {
        if (nativeMouse) e.preventDefault();
        return;
      }
      if (mouseCapture.current && !nativeMouse) {
        updateMouseButtons(e.buttons);
        return;
      }
    }
    if (input.mode === "pad" && e.pointerType === "mouse") {
      e.preventDefault();
      const v = e.currentTarget;
      const previous = fallbackMouse.current;
      fallbackMouse.current = { x: e.clientX, y: e.clientY };
      if (action === "down") {
        lastInteraction.current = performance.now();
        v.focus();
        if ((!nativeMouse || !autoMouseFailed.current) && (nativeMouse || "requestPointerLock" in v)) lockMouse(v);
        if (nativeMouse || !mouseCapture.current) v.setPointerCapture(e.pointerId);
      }
      if (action === "move") {
        moveGameMouse(
          e.movementX || (nativeMouse && previous ? e.clientX - previous.x : 0),
          e.movementY || (nativeMouse && previous ? e.clientY - previous.y : 0),
        );
      }
      // A chorded second button is delivered as pointermove.
      updateMouseButtons(e.buttons);
      return;
    }
    if (action === "down") lastInteraction.current = performance.now();
    if (input.mode === "pad" && e.pointerType !== "mouse") {
      e.preventDefault();
      const t = pad.current, position = { x: e.clientX, y: e.clientY };
      if (action === "down") {
        if (t.points.size >= 2) return;
        e.currentTarget.focus();
        e.currentTarget.setPointerCapture(e.pointerId);
        t.points.set(e.pointerId, position);
        if (t.points.size === 1) {
          t.started = performance.now();
          t.distance = t.wheel = t.pinch = 0;
          t.multi = false;
          t.dragging = t.lastTap > 0 && t.started - t.lastTap < 320;
          if (t.dragging) session.current?.send(7, 0, 0, 1);
        } else {
          if (t.dragging) session.current?.send(7, 0, 0, 0);
          t.dragging = false;
          t.multi = true;
          const [a, b] = [...t.points.values()];
          t.pinch = Math.hypot(a.x - b.x, a.y - b.y);
        }
        return;
      }
      const previous = t.points.get(e.pointerId);
      if (!previous) return;
      if (action === "up") {
        t.points.delete(e.pointerId);
        if (t.points.size) return;
        if (t.dragging) {
          session.current?.send(7, 0, 0, 0);
          t.lastTap = 0;
        } else if (t.distance < 9 && performance.now() - t.started < 460) {
          const button = t.multi ? 4 : 0;
          session.current?.send(7, 0, 0, button + 1);
          session.current?.send(7, 0, 0, button);
          t.lastTap = t.multi ? 0 : performance.now();
        }
        return;
      }
      const dx = position.x - previous.x, dy = position.y - previous.y;
      t.points.set(e.pointerId, position);
      t.distance += Math.hypot(dx, dy);
      if (t.points.size === 2) {
        const [a, b] = [...t.points.values()];
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        if (Math.abs(distance - t.pinch) >= 7 && t.pinch > 0) {
          const ratio = distance / t.pinch;
          setViewSize("zoom");
          setZoom(value => Math.min(4, Math.max(1, value * ratio)));
          t.pinch = distance;
          t.wheel = 0;
        } else {
          t.wheel += dy / 2;
          if (Math.abs(t.wheel) >= 22) {
            session.current?.send(4, 0, Math.sign(t.wheel) * (input.reverse ? 120 : -120));
            t.wheel = 0;
          }
        }
      } else if (!t.multi && (t.distance >= 6 || t.dragging))
        session.current?.send(
          6,
          Math.round((rotated ? dy : dx) * input.sensitivity),
          Math.round((rotated ? -dx : dy) * input.sensitivity),
        );
      return;
    }
    const xy = coords(e);
    if (input.mode === "direct") {
      if (!xy) return;
      e.preventDefault();
      const active = contacts.current;
      let finger = active.get(e.pointerId);
      if (action === "down") {
        if (finger || active.size >= 10 || e.button!==0) return;
        const used = new Set(Array.from(active.values(), (v) => v.slot));
        let slot = 0;
        while (used.has(slot)) slot++;
        finger = { slot, x: xy[0], y: xy[1], pen: e.pointerType === "pen" };
        active.set(e.pointerId, finger);
        e.currentTarget.focus();
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      if (!finger) return;
      [finger.x, finger.y] = xy;
      session.current?.send(
        finger.pen ? 13 : 8,
        ...xy,
        (finger.pen ? Math.round(e.pressure * 63) : finger.slot) * 4 + (action === "down" ? 0 : action === "move" ? 1 : 2),
      );
      if (action === "up") active.delete(e.pointerId);
      return;
    }
    if (!xy || !e.isPrimary) return;
    if (action === "move") {
      session.current?.send(1, ...xy);
      return;
    }
    if (e.button < 0 || e.button > 2) return;
    e.preventDefault();
    if (action === "down") {
      e.currentTarget.focus();
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    session.current?.send(
      2,
      ...xy,
      (e.button << 1) + Number(action === "down"),
    );
  }
  function updateMouseButtons(buttons: number) {
    const changed = buttons ^ mouseButtons.current;
    for (const [button, bit] of [[0, 1], [1, 4], [2, 2]]) {
      if (changed & bit) session.current?.send(7, 0, 0, button * 2 + Number(!!(buttons & bit)));
    }
    mouseButtons.current = buttons;
  }
  function showIME(status: string) {
    clearTimeout(imeTimer.current);
    setIMENotice(status);
    imeTimer.current = window.setTimeout(() => setIMENotice(""), 1800);
  }
  function toggleIME(source: string) {
    if (drawer || input.mode === "view" || !input.keyboard || !session.current || message !== "연결됨") return;
    const now = performance.now(), last = lastIMEKey.current;
    if (last && last.source !== source && now - last.time < 120) return;
    lastIMEKey.current = { source, time: now };
    lastInteraction.current = now;
    session.current.send(14);
    showIME("한/영 전환");
  }
  const nativeIME = useEffectEvent(() => toggleIME("native"));
  useEffect(() => {
    const handle = () => nativeIME();
    if (iPadApp) window.addEventListener("desklink:hangul", handle);
    return () => {
      window.removeEventListener("desklink:hangul", handle);
      clearTimeout(imeTimer.current);
    };
  }, []);
  function lockMouse(v: HTMLVideoElement) {
    if (mouseCapture.current || input.mode === "view" || message !== "연결됨" || !firstVideo) return;
    if (!nativeMouse && !v.requestPointerLock) {
      setMouseNotice("이 브라우저는 마우스 고정을 지원하지 않습니다. 모바일에서는 Desklink 앱을 사용하세요.");
      return;
    }
    const failed = () => {
      if (mouseCapture.current !== request) return;
      stopMouseCapture();
      autoMouseFailed.current = true;
      setMouseNotice(iPadApp ? (request.reason === "inactive" ? "Desklink를 전면에 열고 마우스 고정을 다시 선택하세요." :
        request.reason === "mouse" ? "iPadOS가 잠금에 사용할 마우스 입력을 보고하지 않았습니다. 마우스를 다시 연결해 주세요." :
        request.reason === "scene" ? "iPadOS가 마우스 잠금을 허용하지 않았습니다. Desklink가 iPad 화면 전체를 사용 중인지 확인하세요." :
        "iPad 앱에서 잠금 응답이 오지 않았습니다. 게임 마우스 고정 버튼으로 다시 시도할 수 있습니다.") :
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
        if (error instanceof TypeError || (error instanceof DOMException && error.name === "NotSupportedError")) {
          try { await v.requestPointerLock(); return; } catch { /* Report the failed lock. */ }
        }
        failed();
      }
    })();
    // Browsers retain their own emergency exit, including when Escape is reserved here.
    const keyboard = (navigator as Navigator & {
      keyboard?: { lock(keys: string[]): Promise<void>; unlock(): void };
    }).keyboard;
    if (typeof keyboard?.lock === "function" && typeof keyboard.unlock === "function" && document.fullscreenElement) {
      request.unlockKeyboard = () => keyboard.unlock();
      void keyboard.lock(["Escape"]).catch(() => { /* Pointer lock alone is still usable. */ });
    }
  }
  function confirmMouseCapture() {
    const request = mouseCapture.current;
    if (!request || request.active) return;
    clearTimeout(request.timer);
    clearTimeout(request.retry);
    request.active = true;
    autoMouseFailed.current = false;
    fallbackMouse.current = undefined;
    setMouseCaptured(true);
    setMouseNotice("마우스 고정됨 · 화면 가장자리의 버튼이 밝아지면 클릭 · F8로 설정 · Esc 5초로 해제");
  }
  const lockIPadCursor = useEffectEvent(() => {
    if (!video.current || document.hidden || drawer || input.mode !== "pad" || autoMouseFailed.current) return;
    video.current.focus({ preventScroll: true });
    lockMouse(video.current);
  });
  useEffect(() => {
    if (!iPadApp || !busy || !firstVideo || drawer || input.mode !== "pad" || message !== "연결됨") return;
    const timer = window.setTimeout(() => lockIPadCursor(), 0);
    return () => clearTimeout(timer);
  }, [busy, drawer, firstVideo, input.mode, message]);
  function moveGameMouse(dx: number, dy: number) {
    if (!dx && !dy) return;
    lastInteraction.current = performance.now();
    session.current?.moveGameMouse(rotated ? dy : dx, rotated ? -dx : dy);
  }
  function capturedMouseInput(dx: number, dy: number, buttons: number) {
    const request = mouseCapture.current, button = floatingButton.current;
    const screen = stage.current;
    if (request && button && screen) {
      const bounds = screen.getBoundingClientRect(), hit = button.getBoundingClientRect();
      request.x = Math.min(bounds.right, Math.max(bounds.left, request.x + dx));
      request.y = Math.min(bounds.bottom, Math.max(bounds.top, request.y + dy));
      const onLeft = screen.dataset.dock === "left";
      const hovered = request.x >= (onLeft ? bounds.left : hit.left) && request.x <= (onLeft ? hit.right : bounds.right) &&
        request.y >= hit.top && request.y <= hit.bottom;
      button.toggleAttribute("data-locked-hover", hovered);
      if (hovered && buttons === 1 && mouseButtons.current === 0) {
        openSessionSettings();
        return false;
      }
    }
    moveGameMouse(dx, dy);
    updateMouseButtons(buttons);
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
    if (!mouseCapture.current?.active || !v || document.pointerLockElement !== v) return;
    if ((event.buttons & 6) === 6) {
      event.preventDefault();
      openSessionSettings();
      return;
    }
    const moving = event.type === "mousemove";
    if (!moving) {
      event.preventDefault();
      lastInteraction.current = performance.now();
    }
    capturedMouseInput(moving ? event.movementX : 0, moving ? event.movementY : 0, event.buttons);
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
    if (!data) { stopMouseCapture(); return; }
    confirmMouseCapture(); // Older Android builds signal capture with their first report.
    const [dx, dy, buttons, wheel] = data;
    if ((buttons & 6) === 6) {
      openSessionSettings();
      return;
    }
    if (!capturedMouseInput(dx, dy, buttons)) return;
    if (wheel) session.current?.send(4, 0, input.reverse ? -wheel : wheel);
  });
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
  useEffect(() => {
    const handle = (event: KeyboardEvent) => capturedKeyboard(event);
    document.addEventListener("keydown", handle, true);
    document.addEventListener("keyup", handle, true);
    return () => {
      document.removeEventListener("keydown", handle, true);
      document.removeEventListener("keyup", handle, true);
    };
  }, []);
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
    document.addEventListener("mousemove", handle);
    document.addEventListener("mousedown", handle, true);
    document.addEventListener("mouseup", handle, true);
    return () => {
      document.removeEventListener("pointerlockchange", lockChanged);
      document.removeEventListener("mousemove", handle);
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
    if (mouseCapture.current && e.code === "Escape") {
      e.preventDefault();
      if (down) {
        if (!e.repeat && escapeHold.current === undefined) {
          escapeHold.current = window.setTimeout(stopMouseCapture, 5000);
        }
      } else {
        clearTimeout(escapeHold.current);
        escapeHold.current = undefined;
      }
      return;
    }
    if (drawer || input.mode === "view" || !input.keyboard) return;
    const iPad = iPadApp || navigator.platform === "iPad" ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if ((iPad && (e.code === "CapsLock" || e.key === "CapsLock")) ||
      e.code === "Lang1" || e.key === "HangulMode") {
      e.preventDefault();
      if (down && !e.repeat) toggleIME("web");
      return;
    }
    if (
      !mouseCapture.current?.active &&
      input.layout === "local" &&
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
    const scan = scans[e.code];
    if (!scan) return;
    e.preventDefault();
    const keys = pressedKeys.current;
    if (down) {
      if (e.repeat || keys.has(e.code)) return;
      keys.add(e.code);
    } else if (!keys.delete(e.code)) return;
    lastInteraction.current = performance.now();
    session.current?.send(3, scan, 0, Number(down));
  }
  const value = (n: number | undefined, d = 0) =>
    n == null ? "—" : n.toFixed(d);
  return (
    <>
      <Dashboard connect={connect} hidden={busy} status={message}
        preferences={<><QualityPanel value={options} onChange={setOptions} forceHideCursor={directTouch} /><InputPanel value={input} change={changeInput} /></>}
        direct={<article>
          <span className="deskDeviceIcon online"><Icon name="computer" size={24} /></span>
          <div><h2>호스트 직접 연결</h2><p>Windows 데스크톱</p></div>
          <form onSubmit={event => { event.preventDefault(); void connect(code.trim()); }}>
            <label htmlFor="invite">호스트 초대 코드</label>
            <input id="invite" type="password" autoComplete="off" required value={code}
              onChange={event => setCode(event.target.value)} />
            <button className="deskButton primary" disabled={!code.trim()}>연결 요청</button>
          </form>
        </article>} />
        <section
          ref={stage}
          className={"stage" + (rotated ? " rotated" : "") + (directTouch ? " directTouch" : "") + (mouseCaptured ? " mouseCaptured" : "")}
          hidden={!busy}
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
              dismissMenu();
            }
          }}
        >
          <video
            ref={video}
            autoPlay
            playsInline
            muted
            onLoadedData={() => setFirstVideo(true)}
            onPlaying={() => setFirstVideo(true)}
            tabIndex={drawer ? -1 : 0}
            aria-label="원격 데스크톱"
            draggable={false}
            onContextMenu={(e) => e.preventDefault()}
            onPointerMove={(e) => pointer(e, "move")}
            onPointerDown={(e) => pointer(e, "down")}
            onPointerUp={(e) => pointer(e, "up")}
            onPointerCancel={release}
            onLostPointerCapture={(e) => {
              if (contacts.current.has(e.pointerId) || pad.current.points.has(e.pointerId)) release();
            }}
            onBlur={() => {
              if (!mouseCapture.current) release();
            }}
            onKeyDown={(e) => keyboard(e, true)}
            onKeyUp={(e) => keyboard(e, false)}
            onWheel={(e) => {
              if (!drawer && input.mode !== "view" && !(nativeMouse && mouseCapture.current?.active)) {
                lastInteraction.current = performance.now();
                session.current?.send(
                  4,
                  0,
                  (input.reverse ? 1 : -1) * Math.sign(e.deltaY) * 120,
                );
              }
            }}
          />
          {mouseNotice && <div className="gameMouseNotice" role="status">{mouseNotice}</div>}
          {imeNotice && <div className="imeNotice" role="status">{imeNotice}</div>}
          {drawer && (
            <div
              className="menuBackdrop"
              aria-hidden="true"
              onPointerDown={event => event.stopPropagation()}
              onClick={event => { event.stopPropagation(); dismissMenu(); }}
              onContextMenu={event => event.preventDefault()}
            />
          )}
          {conflict && busy && (
            <div className="connectStatus" role="dialog" aria-label="기존 연결">
              <b>{peer}</b>
              <span>다른 기기가 이 PC에 연결 중입니다.</span>
              {conflict.canView && <button onClick={() => resolveConflict("view")}>함께 보기</button>}
              <button onClick={() => resolveConflict("replace")}>기존 연결 종료 후 연결</button>
              <button onClick={() => resolveConflict("cancel")}>취소</button>
            </div>
          )}
          {!conflict && (message !== "연결됨" || !firstVideo) && !drawer && busy && (
            <div className="connectStatus">
              <b>{peer}</b>
              <span>{message === "연결됨" ? "영상 수신 대기" : message}</span>
              <button onClick={() => session.current?.close("연결 요청 취소")}>연결 취소</button>
            </div>
          )}
          {busy && firstVideo && <FloatingControl stage={stage} control={floatingButton} expanded={drawer}
            toggle={() => {
              if (drawer) dismissMenu();
              else openSessionSettings();
            }} />}
          {busy && xbox && (
            <GamepadRelay
              paused={drawer || input.mode === "view"}
              send={(state) => session.current?.gamepad(state)}
            />
          )}
          {busy && (
            <GameControls
              open={game && !xbox && input.mode !== "view" && input.keyboard}
              editing={drawer}
              send={(op, x, y, f) => session.current?.send(op, x, y, f)}
              release={release}
            />
          )}
          <aside id="session-tools" className="sessionDrawer" aria-label="세션 설정" hidden={!drawer} inert={!drawer}>
            <div className="drawerTitle">
              <div>
                <h2>{peer}</h2>
                <span className="streamState">{message === "연결됨" && viewOnly ? "보기 전용" : message}</span>
              </div>
              <button className="deskIcon" ref={closeMenu} aria-label="닫기" onClick={dismissMenu}><Icon name="close" size={18} /></button>
            </div>
            <div className="drawerMetrics" aria-label="현재 수신 통계">
              <span>{metrics.width && metrics.height ? metrics.width + " × " + metrics.height : "해상도 측정 중"}</span>
              <span>{value(metrics.fps)} FPS</span><span>{value(metrics.rtt)} ms RTT</span>
              <span>{value(metrics.mbps, 1)} Mbps</span><span>{metrics.route || "경로 확인 중"}</span>
            </div>
            <nav className="toolNav" aria-label="세션 도구">
              {([["control","조작"],["display","디스플레이"],["host","호스트"],["network","연결 품질"]] as const).map(([id,label]) =>
                <button key={id} aria-current={toolPage === id ? "page" : undefined} onClick={() => setToolPage(id)}>{label}</button>
              )}
            </nav>
            <div className="toolBody">
            <section hidden={toolPage !== "control"}>
            {mouseKeys && drawer && input.mode !== "view" && (
            <div className="shortcutRow" aria-label="가상 마우스">
              {["좌", "중", "우"].map((name, i) => (
                <button
                  aria-label={name + "클릭"}
                  key={name}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    session.current?.send(7, 0, 0, i * 2 + 1);
                  }}
                  onLostPointerCapture={() =>
                    session.current?.send(7, 0, 0, i * 2)
                  }
                >
                  {name}
                </button>
              ))}
              {[-1, 1].map((dir) => (
                <button
                  key={dir}
                  aria-label={dir === 1 ? "휠 위" : "휠 아래"}
                  onClick={() => session.current?.send(4, 0, dir * 120)}
                >
                  {dir === 1 ? "↑" : "↓"}
                </button>
              ))}
            </div>
          )}
            <div className="quickActions">
              <button
                aria-pressed={rotated}
                onClick={() => {
                  release();
                  rotate(!rotated);
                }}
              >
                <b aria-hidden="true">↻</b>회전
              </button>
              <button
                aria-pressed={audible}
                onClick={() => {
                  if (session.current?.sound(!audible)) {
                    setAudible(!audible);
                    setNotice("");
                  } else setNotice("오디오 채널이 준비되지 않았습니다.");
                }}
              >
                <b aria-hidden="true">♪</b>소리
              </button>
              {document.fullscreenEnabled && (
                <button
                  onClick={() => {
                    (document.fullscreenElement
                      ? document.exitFullscreen()
                      : stage.current!.requestFullscreen()
                    ).catch(() => setNotice("전체 화면을 열 수 없습니다."));
                  }}
                >
                  <b aria-hidden="true">⛶</b>전체 화면
                </button>
              )}
            </div>
            <div className="segments" aria-label="포인터 모드">
              {(
                [
                  ["direct", "터치"],
                  ["pad", "커서"],
                  ["view", "보기 전용"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  aria-pressed={input.mode === mode}
                  onClick={() => changeInput({ ...input, mode })}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="shortcutRow">
              <button
                disabled={input.mode === "view" || !input.keyboard}
                aria-expanded={typing}
                onClick={() => setTyping(!typing)}
              >
                키보드
              </button>
              <button
                disabled={input.mode === "view" || !input.keyboard}
                onClick={() => shortcut("MetaLeft", "KeyD")}
              >
                바탕 화면
              </button>
              <button
                disabled={input.mode === "view" || !input.keyboard}
                aria-pressed={game}
                onClick={() => {
                  release();
                  setGame(!game);
                }}
              >
                게임 키
              </button>
            </div>
            <div id="game-editor" />
            {typing && input.mode !== "view" && input.keyboard && (
              <form
                className="textSender"
                onSubmit={(e) => {
                  e.preventDefault();
                  for (let i = 0; i < typed.length; i++)
                    session.current?.send(9, typed.charCodeAt(i));
                  setTyped("");
                }}
              >
                <input
                  aria-label="원격 PC에 입력할 텍스트"
                  placeholder="원격 PC에 텍스트 입력"
                  autoFocus
                  maxLength={512}
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                />
                <button disabled={!typed}>입력</button>
              </form>
            )}
            <InputPanel value={input} change={changeInput} />
            {input.mode==="direct" && <small className="touchStatus">{touchStatus}</small>}
            <details className="settings">
              <summary>외부 장치 및 마우스</summary>
              <div className="shortcutRow">
                <button
                  disabled={input.mode === "view" || message !== "연결됨"}
                  aria-pressed={xbox}
                  onClick={() => {
                    void session.current
                      ?.tool("gamepad", !xbox)
                      .catch(() =>
                        setNotice(
                          "호스트의 ViGEmBus 드라이버와 게임패드 런타임을 확인하세요.",
                        ),
                      );
                  }}
                >
                  Xbox 게임패드
                </button>
                <button
                  disabled={input.mode === "view"}
                  aria-pressed={mouseKeys}
                  onClick={() => {
                    release();
                    setMouseKeys(!mouseKeys);
                  }}
                >
                  가상 마우스
                </button>
                <button
                  disabled={message !== "연결됨" || input.mode === "view"}
                  onClick={() => {
                    dismissMenu();
                    if (video.current) lockMouse(video.current);
                  }}
                >
                  게임 마우스 고정
                </button>
              </div>
            </details>
            <details className="settings">
              <summary>Windows 단축키</summary>
              <div className="shortcutRow">
                {(
                  [
                    ["작업 관리자", "ControlLeft", "ShiftLeft", "Escape"],
                    ["창 전환", "AltLeft", "Tab"],
                    ["탐색기", "MetaLeft", "KeyE"],
                    ["작업 보기", "MetaLeft", "Tab"],
                    ["Esc", "Escape"],
                    ["Tab", "Tab"],
                    ["Windows 키", "MetaLeft"],
                    ["Enter", "Enter"],
                  ] as const
                ).map(([label, ...codes]) => (
                  <button
                    key={label}
                    disabled={input.mode === "view" || !input.keyboard}
                    onClick={() => shortcut(...codes)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label>
                사용자 단축키
                <select
                  value={input.shortcut.key}
                  onChange={(e) =>
                    changeInput({
                      ...input,
                      shortcut: { ...input.shortcut, key: e.target.value },
                    })
                  }
                >
                  {Object.keys(scans).map((code) => (
                    <option key={code} value={code}>
                      {code.replace(/^(Key|Digit)/, "")}
                    </option>
                  ))}
                </select>
              </label>
              <div className="shortcutRow">
                {(["ctrl", "alt", "shift", "win"] as const).map((mod) => (
                  <button
                    key={mod}
                    aria-pressed={input.shortcut[mod]}
                    onClick={() =>
                      changeInput({
                        ...input,
                        shortcut: {
                          ...input.shortcut,
                          [mod]: !input.shortcut[mod],
                        },
                      })
                    }
                  >
                    {mod.toUpperCase()}
                  </button>
                ))}
                <button
                  disabled={input.mode === "view" || !input.keyboard}
                  onClick={() => {
                    const s = input.shortcut;
                    shortcut(
                      ...[
                        s.ctrl && "ControlLeft",
                        s.alt && "AltLeft",
                        s.shift && "ShiftLeft",
                        s.win && "MetaLeft",
                        s.key,
                      ].filter((k): k is string => !!k),
                    );
                  }}
                >
                  단축키 보내기
                </button>
              </div>
            </details>
            </section>
            <section hidden={toolPage !== "display"}>
              <div className="drawerViewModes">
                <div className="segments" aria-label="화면 배율">
                  <button aria-pressed={viewSize === "fit"} onClick={() => { release(); setViewSize("fit"); }}>화면 맞춤</button>
                  <button aria-pressed={viewSize === "actual"} onClick={() => { release(); setViewSize("actual"); }}>실제 크기</button>
                </div>
                <label>확대 · {Math.round((viewSize === "zoom" ? zoom : 1) * 100)}%
                  <input type="range" min="1" max="4" step=".25" value={viewSize === "zoom" ? zoom : 1}
                    onChange={event => { release(); setViewSize("zoom"); setZoom(+event.target.value); }} />
                </label>
              </div>
              {busy && session.current && <DisplayPanel session={session.current} viewOnly={input.mode==="view"} allowHostChanges={access?.hostChanges !== false} />}
              <QualityPanel value={options} onChange={setOptions} forceHideCursor={directTouch} />
            </section>
            <section hidden={toolPage !== "host"}>
            <details className="settings" open>
              <summary>보안 및 전원</summary>
              {(
                [
                  ["privacy", "호스트 화면 가리기", privacy],
                  ["mute", "호스트 스피커 음소거", hostMute],
                ] as const
              ).map(([action, label, enabled]) => (
                <label key={action} className="lockToggle">
                  <input
                    type="checkbox"
                    disabled={input.mode === "view" || message !== "연결됨" || (action === "privacy" && access?.hostChanges === false)}
                    checked={enabled}
                    onChange={(e) => {
                      void session.current
                        ?.tool(action, e.target.checked)
                        .catch((err) => setNotice(err.message));
                    }}
                  />
                  {label}
                </label>
              ))}
              {privacy && (
                <small>
                  호스트에서 Ctrl + Alt + Shift + F12로 화면을 복원할 수
                  있습니다.
                </small>
              )}
              <label className="lockToggle">
                <input
                  type="checkbox"
                  disabled={!clipboardAvailable && !clipboard.enabled}
                  checked={clipboard.enabled}
                  onChange={(e) => clipboard.toggle(e.target.checked)}
                />
                텍스트 클립보드 동기화
              </label>
              {clipboardAvailable && <details className="settings">
                <summary>클립보드 직접 전송</summary>
                <textarea
                  aria-label="클립보드 텍스트"
                  placeholder="Windows로 보낼 텍스트를 붙여넣으세요."
                  value={clipboard.text}
                  onChange={(e) => clipboard.setText(e.target.value)}
                />
                <div className="shortcutRow">
                  <button disabled={clipboard.working} onClick={() => void clipboard.transfer("from-host")}>Windows에서 가져오기</button>
                  {clipboard.canReadDevice && <button disabled={clipboard.working} onClick={() => void clipboard.transfer("device-to-host")}>이 기기 클립보드 보내기</button>}
                  <button disabled={clipboard.working || !clipboard.text} onClick={() => void clipboard.transfer("to-host")}>Windows로 보내기</button>
                </div>
              </details>}
              {clipboard.status && <small role="status">{clipboard.status}</small>}
              <label className="lockToggle">
                <input
                  type="checkbox"
                  checked={lockEnd}
                  disabled={input.mode === "view" || message !== "연결됨" || access?.hostChanges === false}
                  onChange={(e) => {
                    setLockEnd(e.target.checked);
                    session.current?.send(10, e.target.checked ? 1 : 0);
                  }}
                />
                연결 종료 시 호스트 잠금
              </label>
              <div className="shortcutRow">
                {["잠금", "다시 시작", "종료"].map((label, i) => (
                  <button
                    key={label}
                    disabled={input.mode === "view" || message !== "연결됨" || access?.hostChanges === false}
                    onClick={() => {
                      if (window.confirm(peer + " PC를 " + label + "할까요?"))
                        session.current?.send(11, i);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {(access?.clipboard === false || access?.hostChanges === false) &&
                <small>일부 제어 기능은 호스트의 원격 세션 권한에서 허용해야 합니다.</small>}
            </details>
            </section>
            <section hidden={toolPage !== "network"}>
            <details className="diagnostics" open>
              <summary>수신 통계</summary>
              <p>{clientVersionLabel} · Windows 호스트 {remoteHostVersion || "버전 확인 불가"}</p>
              <p>{visualState}</p>
              <div className="controls">
                <span>{metrics.route || "경로 확인 중"}</span>
                {metrics.codec && <span>{metrics.codec.toUpperCase()}</span>}
                <span>
                  {metrics.width
                    ? metrics.width + " × " + metrics.height
                    : "영상 대기"}
                </span>
                <span>{value(metrics.fps)} FPS</span>
                <span>{value(metrics.mbps, 1)} Mbps</span>
                <span>현재 목표 {value(metrics.target)} Mbps</span>
                <span>RTT {value(metrics.rtt)} ms</span>
              </div>
              {metrics.av1Fallback && <p>{metrics.av1Fallback === "offer" ?
                "이 기기의 WebRTC에서 AV1을 제안하지 않았습니다." : "호스트와 AV1 협상이 성립하지 않았습니다."}</p>}
              {metrics.recoveryFPS !== undefined && <p>프레임 저하를 복구하는 동안 {metrics.recoveryFPS} FPS로 전송 중입니다.</p>}
              <p>
                수신 {value(metrics.receivedFPS)} FPS · 디코딩 {value(metrics.fps)} FPS · 표시 {value(metrics.presentedFPS)} FPS
              </p>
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
              {frameDisplayDelay.current !== undefined && <p>영상 수신부터 표시까지 약 {value(frameDisplayDelay.current, 1)} ms</p>}
            </details>
            <button
              disabled={message !== "연결됨"}
              onClick={() => {
                if (session.current?.configure(captureOptions, true)) {
                  lastRecovery.current = performance.now();
                  setVisualState("영상 다시 요청 중");
                }
              }}
            >
              영상 다시 받기
            </button>
            </section>
            </div>
            {notice && <p role="alert">{notice}</p>}
            <footer className="drawerFooter">
              <button onClick={() => session.current?.close("연결 종료")}><Icon name="power" size={17} />연결 종료</button>
            </footer>
          </aside>
        </section>
        <p role="status" hidden={!busy} className="srOnly">
          {message}
        </p>
    </>
  );
}
const params = new URLSearchParams(location.hash.slice(1));
if (params.has("manage") && !onlineApp) {
  sessionStorage.setItem("desklink.manager", params.get("manage")!);
  sessionStorage.setItem("desklink.manager.page", params.get("panel") === "settings" ? "settings" : "home");
  history.replaceState(null, "", location.pathname);
}
const manager = !onlineApp && sessionStorage.getItem("desklink.manager");
createRoot(document.getElementById("root")!).render(
  manager ? <Manager token={manager} initialPage={sessionStorage.getItem("desklink.manager.page") === "settings" ? "settings" : "home"} /> : <App />,
);
