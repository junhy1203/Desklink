import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type RefObject } from "react";
import { Icon } from "./design";
import { Lens } from "./glass";
import { GlassLayer, type GlassOptics } from "./components/liquid-glass/glass-layer";
import { GlassControlButton } from "./glass-control-button";
import { useAnchoredPanelMotion } from "./session-drawer";
import { languageHoldMs } from "./keys";
import "./virtual-keyboard.css";

export type KeyboardPlacement = "docked" | "popup";
export type KeyboardPanelState = { placement: KeyboardPlacement; open: boolean };
export const closedKeyboard: KeyboardPanelState = { placement: "docked", open: false };

export const modifierNames = {
  ShiftLeft: "Shift", ShiftRight: "Shift", ControlLeft: "Ctrl", ControlRight: "Ctrl",
  AltLeft: "Alt", AltRight: "Alt", MetaLeft: "Win",
};
type Modifier = keyof typeof modifierNames;
type Key = { code: string; label: string; name?: string; shifted?: string; hangul?: string; width?: number;
  icon?: "windows" | "spacebar" | "backspace" | "returnKey" };
export type VirtualStroke = { code: string; text?: string; modifiers: readonly Modifier[] };

const letters = (row: string, hangul: string): Key[] => [...row].map((letter, index) =>
  ({code: "Key" + letter, label: letter, hangul: hangul[index]}));
const digits: Key[] = [..."1234567890"].map((label, index) => ({code: "Digit" + label, label, shifted: "!@#$%^&*()"[index]}));
const key = (code: string, label: string, width = 1, name?: string): Key => ({code, label, width, name});
const symbol = (code: string, label: string, shifted: string, width = 1): Key => ({code, label, shifted, width});
const functions = Array.from({length: 12}, (_, index) => key("F" + (index + 1), "F" + (index + 1)));
const functionRow = [...functions.slice(0, 4), null, ...functions.slice(4, 8), null, ...functions.slice(8)];
const escape = key("Escape", "Esc", 1, "Escape");
const grave = symbol("Backquote", "`", "~");
const shiftedHangul: Partial<Record<string, string>> = {
  KeyQ: "ㅃ", KeyW: "ㅉ", KeyE: "ㄸ", KeyR: "ㄲ", KeyT: "ㅆ", KeyO: "ㅒ", KeyP: "ㅖ",
};
const typingRows = [
  [grave, ...digits, symbol("Minus", "-", "_"), symbol("Equal", "=", "+"),
    {...key("Backspace", "", 2, "백스페이스"), icon: "backspace" as const}],
  [key("Tab", "Tab", 1.5), ...letters("QWERTYUIOP", "ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔ"), symbol("BracketLeft", "[", "{"),
    symbol("BracketRight", "]", "}"), symbol("Backslash", "\\", "|", 1.5)],
  [key("Lang1", "한/영", 1.75), ...letters("ASDFGHJKL", "ㅁㄴㅇㄹㅎㅗㅓㅏㅣ"), symbol("Semicolon", ";", ":"),
    symbol("Quote", "'", '"'), {...key("Enter", "", 2.25, "Enter"), icon: "returnKey" as const}],
  [key("ShiftLeft", "Shift", 2.25), ...letters("ZXCVBNM", "ㅋㅌㅊㅍㅠㅜㅡ"), symbol("Comma", ",", "<"),
    symbol("Period", ".", ">"), symbol("Slash", "/", "?"), key("ShiftRight", "Shift", 2.75, "오른쪽 Shift")],
];
const bottomRow: Key[] = [
  key("ControlLeft", "Ctrl", 1.25), {...key("MetaLeft", "", 1.25, "Windows"), icon: "windows"},
  key("AltLeft", "Alt", 1.25), {...key("Space", "", 8.5, "스페이스"), icon: "spacebar"},
  key("AltRight", "Alt", 1.25, "오른쪽 Alt"), key("ControlRight", "Ctrl", 1.5, "오른쪽 Ctrl"),
];

export function KeyboardLauncher({ trigger, video, optical, hidden, choosing, state, onToggle, onChoose, onDismiss }: {
  trigger: RefObject<HTMLButtonElement | null>;
  video?: RefObject<HTMLVideoElement | null>;
  optical: boolean;
  hidden: boolean;
  choosing: boolean;
  state: KeyboardPanelState;
  onToggle: () => void;
  onChoose: (placement: KeyboardPlacement) => void;
  onDismiss: () => void;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const touch = useRef<{ id: number; x: number; y: number } | null>(null);
  const handledTouch = useRef(false);
  const choicesId = useId();
  useEffect(() => {
    if (!choosing) return;
    function outside(event: globalThis.PointerEvent) {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) onDismiss();
    }
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [choosing, onDismiss]);
  return <div ref={anchor} className="sessionKeyboardDock" hidden={hidden}
    onBlur={event => {
      if (choosing && event.relatedTarget && !anchor.current?.contains(event.relatedTarget)) onDismiss();
    }}
    onKeyDown={event => {
      if (!choosing || event.key !== "Escape") return;
      event.stopPropagation();
      onDismiss();
      trigger.current?.focus();
    }}>
    <button ref={trigger} type="button" className="keyboardTrigger" aria-label="가상 키보드"
      aria-controls={choicesId} aria-expanded={choosing}
      onPointerDown={event => {
        handledTouch.current = false;
        touch.current = event.pointerType === "touch" && event.isPrimary
          ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
      }}
      onPointerUp={event => {
        const start = touch.current;
        touch.current = null;
        if (start?.id !== event.pointerId) return;
        handledTouch.current = true;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 6) onToggle();
      }}
      onPointerCancel={() => { touch.current = null; }}
      onClick={event => {
        if (event.detail === 0 || !handledTouch.current) onToggle();
        handledTouch.current = false;
      }}>
      <span className="sessionLens" data-glass-host=""><Lens backdrop=".stage" video={video} disabled={hidden || !optical}/>
        <Icon name="keyboard" size={22}/></span>
    </button>
    <div className="keyboardOptions" id={choicesId} inert={!choosing} data-open={choosing} aria-label="키보드 표시 방식" role="group">
      <GlassControlButton aria-pressed={state.open && state.placement === "docked"} onClick={() => onChoose("docked")}>
        <Icon name="keyboardDock" size={19}/>화면 하단
      </GlassControlButton>
      <GlassControlButton aria-pressed={state.open && state.placement === "popup"} onClick={() => onChoose("popup")}>
        <Icon name="keyboardPopup" size={19}/>팝업 창
      </GlassControlButton>
    </div>
  </div>;
}

type Corner = "nw" | "ne" | "sw" | "se";
type Handle = "move" | Corner;
type Bounds = { x: number; y: number; width: number; height: number };
const cornerLabels = { nw: "왼쪽 위", ne: "오른쪽 위", sw: "왼쪽 아래", se: "오른쪽 아래" };
const arrows: Partial<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};
const inset = 8;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const keyboardOptics = { rim: 0, fresnel: 0, reflection: 0, caustic: 0, inner: .5, cursorLight: false } satisfies GlassOptics;
const keyboardToolOptics = { rim: .25, fresnel: .22, reflection: .22, caustic: 0, cursorLight: false } satisfies GlassOptics;
const dockedMin = 30, dockedMax = 65;

function flashKey(event: MouseEvent<HTMLElement>) {
  const flash = event.target instanceof Element
    ? event.target.closest(".virtualKey")?.querySelector(".virtualKeyFlash") : undefined;
  if (!flash) return;
  for (const animation of flash.getAnimations()) animation.cancel();
  if (reducedMotion.matches) {
    flash.animate([{opacity: 1}, {opacity: 1}], 100);
  } else {
    flash.animate([
      {opacity: .25, easing: "ease-out"}, {opacity: 1, offset: .24},
      {opacity: .92, offset: .45, easing: "ease-out"}, {opacity: 0},
    ], 240);
  }
}

function constrain(rect: Bounds, width: number, height: number): Bounds {
  const w = Math.max(0, Math.min(rect.width, width - 2 * inset));
  const h = Math.max(0, Math.min(rect.height, height - 2 * inset));
  return { x: clamp(rect.x, inset, width - inset - w), y: clamp(rect.y, inset, height - inset - h), width: w, height: h };
}

function adjust(rect: Bounds, handle: Handle, dx: number, dy: number, width: number, height: number): Bounds {
  if (handle === "move") return constrain({ ...rect, x: rect.x + dx, y: rect.y + dy }, width, height);
  const minWidth = Math.min(320, width - 2 * inset);
  const minHeight = Math.min(190, height - 2 * inset);
  const west = handle.endsWith("w");
  const north = handle.startsWith("n");
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const x = west ? clamp(rect.x + dx, inset, right - minWidth) : rect.x;
  const y = north ? clamp(rect.y + dy, inset, bottom - minHeight) : rect.y;
  return {
    x, y,
    width: (west ? right : clamp(right + dx, x + minWidth, width - inset)) - x,
    height: (north ? bottom : clamp(bottom + dy, y + minHeight, height - inset)) - y,
  };
}

export function VirtualKeyboard({ stage, trigger, state, korean, capsLock, onKey, onClose }: {
  stage: RefObject<HTMLElement | null>;
  trigger?: RefObject<HTMLButtonElement | null>;
  state: KeyboardPanelState;
  korean: boolean;
  capsLock: boolean;
  onKey: (stroke: VirtualStroke) => void;
  onClose: () => void;
}) {
  const [functionsOpen, setFunctionsOpen] = useState(false);
  const [modifiers, setModifiers] = useState<Modifier[]>([]);
  const [dockedHeight, setDockedHeight] = useState(40);
  const functionRowId = useId();
  const languageHintId = useId();
  const languagePress = useRef<{ id: number; started: number; timer: number; sent: boolean } | null>(null);
  const noTrigger = useRef<HTMLButtonElement>(null);
  const [previouslyOpen, setPreviouslyOpen] = useState(state.open);
  const [closing, setClosing] = useState(false);
  if (state.open !== previouslyOpen) {
    setPreviouslyOpen(state.open);
    setClosing(!state.open && Boolean(trigger));
  }
  const bounds = useRef<Bounds | null>(null);
  const drag = useRef<({ id: number; x: number; y: number } & (
    { handle: Handle; bounds: Bounds } | { handle: "resize-dock"; height: number }
  )) | null>(null);
  const popup = state.placement === "popup";

  function position(rect: Bounds) {
    bounds.current = rect;
    const style = panel.current?.style;
    style?.setProperty("--keyboard-x", rect.x + "px");
    style?.setProperty("--keyboard-y", rect.y + "px");
    style?.setProperty("--keyboard-width", rect.width + "px");
    style?.setProperty("--keyboard-height", rect.height + "px");
  }

  useLayoutEffect(() => {
    const screen = stage.current;
    if (!screen || !popup || !state.open) return;
    function fit() {
      if (!screen) return;
      const {clientWidth, clientHeight} = screen;
      const width = Math.min(700, clientWidth - (clientWidth >= 540 ? 116 : 2 * inset));
      const height = Math.min(310, clientHeight - 2 * inset);
      position(constrain(bounds.current ?? {
        x: (clientWidth - width) / 2, y: clientHeight * .66 - height / 2, width, height,
      }, clientWidth, clientHeight));
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(screen);
    return () => {
      observer.disconnect();
    };
  }, [stage, popup, state.open]);
  const panel = useAnchoredPanelMotion(state.open, closing, trigger ?? noTrigger, setClosing);
  useLayoutEffect(() => {
    stage.current?.style.setProperty("--keyboard-docked-height", `${dockedHeight}%`);
  }, [stage, dockedHeight]);
  useLayoutEffect(() => {
    const screen = stage.current;
    return () => { screen?.style.removeProperty("--keyboard-docked-height"); };
  }, [stage]);
  useLayoutEffect(() => {
    const screen = stage.current;
    return () => {
      drag.current = null;
      screen?.removeAttribute("data-keyboard-resizing");
    };
  }, [stage, popup, state.open]);

  useEffect(() => {
    if (!state.open) setModifiers([]);
  }, [state.open]);

  useLayoutEffect(() => {
    setFunctionsOpen(false);
    return () => {
      window.clearTimeout(languagePress.current?.timer);
      languagePress.current = null;
    };
  }, [state.open, state.placement]);

  function nudge(handle: Handle, rect: Bounds, dx: number, dy: number) {
    const screen = stage.current;
    if (screen) position(adjust(rect, handle, dx, dy, screen.clientWidth, screen.clientHeight));
  }

  function start(event: PointerEvent<HTMLButtonElement>, handle: Handle | "resize-dock") {
    if (event.button !== 0 || drag.current) return;
    const origin = { id: event.pointerId, x: event.clientX, y: event.clientY };
    if (handle === "resize-dock") {
      stage.current?.setAttribute("data-keyboard-resizing", "");
      drag.current = { ...origin, handle, height: dockedHeight };
    } else {
      if (!popup || !bounds.current) return;
      drag.current = { ...origin, handle, bounds: bounds.current };
    }
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current;
    if (gesture?.id !== event.pointerId) return;
    const dy = event.clientY - gesture.y;
    if (gesture.handle === "resize-dock") {
      const height = stage.current?.clientHeight;
      if (height) setDockedHeight(clamp(Math.round(gesture.height - dy * 100 / height), dockedMin, dockedMax));
    } else nudge(gesture.handle, gesture.bounds, event.clientX - gesture.x, dy);
  }

  function end(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.id !== event.pointerId) return;
    if (drag.current.handle === "resize-dock") stage.current?.removeAttribute("data-keyboard-resizing");
    drag.current = null;
  }

  function keyboardResize(event: KeyboardEvent<HTMLButtonElement>, handle: Handle | "resize-dock") {
    const direction = arrows[event.key];
    if (handle === "resize-dock") {
      const step = event.shiftKey ? 8 : 2;
      const value = event.key === "Home" ? dockedMin : event.key === "End" ? dockedMax
        : direction ? dockedHeight + (direction[0] - direction[1]) * step : undefined;
      if (value === undefined) return;
      event.preventDefault();
      setDockedHeight(clamp(value, dockedMin, dockedMax));
      return;
    }
    if (!direction || !bounds.current) return;
    event.preventDefault();
    const step = event.shiftKey ? 32 : 8;
    nudge(handle, bounds.current, direction[0] * step, direction[1] * step);
  }

  function handleProps(handle: Handle | "resize-dock") {
    return {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => start(event, handle),
      onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end,
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => keyboardResize(event, handle),
    };
  }

  function press(value: Key, text: string | undefined) {
    if (Object.hasOwn(modifierNames, value.code)) {
      const modifier = value.code as Modifier;
      setModifiers(current => current.includes(modifier) ? current.filter(code => code !== modifier) : [...current, modifier]);
    } else {
      onKey({code: value.code, text, modifiers});
      setModifiers([]);
    }
  }

  function sendLanguage(held: boolean) {
    onKey({code: held ? "CapsLock" : "Lang1", modifiers: []});
    setModifiers([]);
  }

  function startLanguage(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || languagePress.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const pending = {id: event.pointerId, started: performance.now(), timer: 0, sent: false};
    pending.timer = window.setTimeout(() => {
      if (languagePress.current !== pending) return;
      pending.sent = true;
      sendLanguage(true);
    }, languageHoldMs);
    languagePress.current = pending;
  }

  function finishLanguage(event: PointerEvent<HTMLButtonElement>, cancelled: boolean) {
    const pending = languagePress.current;
    if (pending?.id !== event.pointerId) return;
    window.clearTimeout(pending.timer);
    languagePress.current = null;
    if (!pending.sent && !cancelled) sendLanguage(performance.now() - pending.started >= languageHoldMs);
  }

  const shifted = modifiers.includes("ShiftLeft") || modifiers.includes("ShiftRight");
  function renderKey(value: Key) {
    if (value.code === "Lang1") return <button type="button" key={value.code} className="virtualKey" data-key={value.code}
      data-utility="true" style={{"--key-width": value.width} as CSSProperties} aria-describedby={languageHintId}
      onPointerDown={startLanguage} onPointerUp={event => finishLanguage(event, false)}
      onPointerCancel={event => finishLanguage(event, true)} onLostPointerCapture={event => finishLanguage(event, true)}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (!event.shiftKey || event.key !== "Enter") return;
        event.preventDefault();
        if (!event.repeat) sendLanguage(true);
      }}
      onClick={event => { if (event.detail === 0) sendLanguage(false); }}>
      <span className="virtualKeyFlash" aria-hidden="true"/>한/영
    </button>;
    const modifier = Object.hasOwn(modifierNames, value.code);
    const letter = value.code.startsWith("Key");
    const koreanLetter = korean ? value.hangul : undefined;
    const base = koreanLetter ?? (letter ? value.label.toLowerCase() : value.label);
    const alternate = koreanLetter ? shiftedHangul[value.code] : letter ? value.label : value.shifted;
    const alternateActive = letter && !koreanLetter ? capsLock !== shifted : shifted;
    const legend = (alternateActive ? alternate : undefined) ?? base;
    const text = value.code === "Space" ? " " : legend.length === 1 && !value.name ? legend : undefined;
    return <button type="button" key={value.code} className="virtualKey" data-key={value.code}
      data-letter={letter}
      data-utility={Boolean(value.name) || modifier}
      style={{"--key-width": value.width ?? 1} as CSSProperties}
      lang={koreanLetter ? "ko" : letter ? "en" : undefined}
      aria-label={value.name ?? text ?? value.label}
      aria-pressed={modifier ? modifiers.includes(value.code as Modifier) : undefined}
      onPointerDown={event => event.preventDefault()} onClick={() => press(value, text)}>
      <span className="virtualKeyFlash" aria-hidden="true"/>
      {value.icon ? <Icon name={value.icon} size={18}/> : alternate ?
        <span className="pairedKeyLegends" aria-hidden="true">
          <span data-active={!alternateActive}>{base}</span>
          <span data-active={alternateActive}>{alternate}</span>
        </span> : <span>{base}</span>}
    </button>;
  }

  return <section ref={panel} className="virtualKeyboard" data-glass-host="" data-placement={state.placement} data-open={state.open}
    data-anchored={Boolean(trigger) || undefined} data-closing={closing || undefined}
    aria-label="가상 키보드" inert={!state.open} onClickCapture={flashKey}
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
    }}>
    <GlassLayer material="tinted" optics={keyboardOptics} swell={false} disabled={!state.open && !closing}/>
    <header className="virtualKeyboardTitle" data-panel-content="">
      {popup ? <button className="keyboardMove" type="button" aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
        aria-label="키보드 창 이동" {...handleProps("move")}><span aria-hidden="true"/></button> :
        <button className="keyboardMove keyboardDockResize" type="button" role="slider" aria-label="키보드 높이"
          aria-orientation="vertical" aria-valuemin={dockedMin} aria-valuemax={dockedMax}
          aria-valuenow={dockedHeight} aria-valuetext={`${dockedHeight}%`}
          {...handleProps("resize-dock")}><span aria-hidden="true"/></button>}
      <GlassControlButton className="keyboardFunctions" aria-label="F1–F12 키" aria-expanded={functionsOpen} aria-controls={functionRowId}
        optics={keyboardToolOptics} type="button" onClick={() => setFunctionsOpen(current => !current)}>
        F1–F12 <Icon name="down" size={12}/>
      </GlassControlButton>
      <GlassControlButton className="keyboardTaskManager" aria-label="작업 관리자" title="작업 관리자" optics={keyboardToolOptics} onClick={() => {
        onKey({code: "Escape", modifiers: ["ControlLeft", "ShiftLeft"]});
        setModifiers([]);
      }}><Icon name="taskManager" size={16}/></GlassControlButton>
      <GlassControlButton className="keyboardClose" aria-label="키보드 닫기" optics={keyboardToolOptics} onClick={onClose}><Icon name="close" size={16}/></GlassControlButton>
    </header>
    <span id={languageHintId} className="srOnly">짧게 누르면 입력 언어 전환, 길게 누르거나 Shift와 Enter를 누르면 Caps Lock</span>
    <div className="virtualKeyDeck" data-panel-content="" data-functions={functionsOpen}>
      <div className="virtualKeyRow keyboardFunctionRow" id={functionRowId} inert={!functionsOpen}>
        {functionRow.map((value, index) => value ? renderKey(value) : <i key={index}/>)}
      </div>
      {typingRows.map(row => <div className="virtualKeyRow" key={row[0].code}>
        {row.map(value => value === grave
          ? <div className="splitVirtualKey" key={value.code}>{renderKey(escape)}{renderKey(grave)}</div>
          : renderKey(value))}
      </div>)}
      <div className="virtualKeyRow">{bottomRow.map(renderKey)}</div>
    </div>
    {popup && (Object.keys(cornerLabels) as Corner[]).map(corner =>
      <button className="keyboardCorner" type="button" key={corner} data-panel-content="" data-corner={corner}
        aria-label={cornerLabels[corner] + " 모서리 크기 조절"} aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
        {...handleProps(corner)}/>)}
  </section>;
}
