import { createContext, lazy, Suspense, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentType, type CSSProperties, type ReactNode, type MouseEvent, type PointerEvent } from "react";
import { useOpticalControls } from "./glass";
import { GlassLayer } from "./components/liquid-glass/glass-layer";
import { Icon } from "./design";
import { sessionEase } from "./session-drawer";
function preloadable<Props extends object>(importModule: () => Promise<{default: ComponentType<Props>}>) {
  let loaded: ComponentType<Props> | undefined;
  const load = () => importModule().then(module => {
    loaded = module.default;
    return module;
  });
  const Deferred = lazy(load);
  return {load, get: () => loaded ?? Deferred, current: () => loaded};
}
const switchControl = preloadable(() => import("./components/liquid-glass/controls/Switch"));
const rangeControl = preloadable(() => import("./components/liquid-glass/controls/RangeSlider"));
const tabControl = preloadable(() => import("./components/liquid-glass/glass-tabs"));
export const DockControlAccent = createContext("#33816f");

export function prepareSessionControls() {
  void Promise.allSettled([switchControl.load(), rangeControl.load(), tabControl.load()]);
}

export function DockSection({ title, status, children }: {title: string; status?: ReactNode; children: ReactNode}) {
  return <section className="dockSection"><header><h3>{title}</h3>{status}</header><div className="dockSectionBody">{children}</div></section>;
}

export function DockDetails({ title, note, iconOnly = false, children, onOpen }: {
  title: string; note?: string; iconOnly?: boolean; children: ReactNode; onOpen?: () => void;
}) {
  const motion = useRef<Animation | null>(null);
  const sizing = useRef<ResizeObserver | null>(null);
  useLayoutEffect(() => () => {
    sizing.current?.disconnect();
    motion.current?.cancel();
  }, []);

  function toggle(event: MouseEvent<HTMLElement>) {
    const summary = event.currentTarget;
    const details = summary.parentElement as HTMLDetailsElement;
    const content = summary.nextElementSibling as HTMLElement;
    const opening = !details.open || content.inert;
    if (opening) onOpen?.();
    const height = details.open ? content.offsetHeight : 0;
    event.preventDefault();
    sizing.current?.disconnect();
    sizing.current = null;
    motion.current?.cancel();
    content.style.removeProperty("height");
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      details.open = opening;
      content.inert = false;
      summary.removeAttribute("aria-expanded");
      motion.current = null;
      return;
    }
    details.open = true;
    content.inert = !opening;
    summary.setAttribute("aria-expanded", String(opening));
    function animate(from: number, to: number, duration: number) {
      motion.current?.cancel();
      const keyframes = opening && to > from ? [
        { height: `${from}px`, easing: sessionEase },
        { height: `${to + Math.min(5, (to - from) * .025)}px`, offset: .8, easing: sessionEase },
        { height: `${to}px` },
      ] : [{ height: `${from}px`, easing: sessionEase }, { height: `${to}px` }];
      const animation = content.animate(keyframes, { duration, fill: "both" });
      motion.current = animation;
      animation.onfinish = () => {
        if (motion.current !== animation) return;
        // Hold the last measured height until ResizeObserver can animate the
        // next one. Returning to auto here exposes a late reply for one frame.
        if (opening && onOpen) content.style.height = `${to}px`;
        details.open = opening;
        content.inert = false;
        summary.removeAttribute("aria-expanded");
        motion.current = null;
        animation.cancel();
      };
    }
    const body = content.firstElementChild as HTMLElement;
    let target = opening ? body.offsetHeight : 0;
    animate(height, target, opening ? 330 : 235);
    if (opening && onOpen) {
      // Measure the natural body, never the animated clip. A late reply may
      // arrive even after the original opening animation has finished.
      sizing.current = new ResizeObserver(() => {
        const next = body.offsetHeight;
        if (!next || !details.open || content.inert || next === target) return;
        const from = motion.current ? content.offsetHeight : target;
        target = next;
        animate(from, next, Math.min(330, 160 + Math.abs(next - from)));
      });
      sizing.current.observe(body);
    }
  }

  return <details className={iconOnly ? "dockDisclosure dockDisclosureMore" : "dockDisclosure"}>
    <summary onClick={toggle} aria-label={iconOnly ? title : undefined} data-glass-host={iconOnly ? "" : undefined}>
      {iconOnly && <GlassLayer material="tinted" swell={false}/>}
      {iconOnly ? <Icon name="downWide" size={34}/> : <>
        <span>{title}{note && <small>{note}</small>}</span><Icon name="down" size={16}/>
      </>}
    </summary>
    <div className="dockDisclosureClip"><div className="dockDisclosureBody">{children}</div></div>
  </details>;
}

type SegmentProps<T extends string> = {
  label: string; value: T; options: readonly (readonly [value: T, label: string, icon?: ComponentProps<typeof Icon>["name"]])[]; change: (next: T) => void;
};

export function Segments<T extends string>(props: SegmentProps<T>) {
  const optics = useOpticalControls();
  const [GlassTabs] = useState(tabControl.get);
  const className = props.options.some(([, , icon]) => icon) ? "dockChoice dockIconChoice" : "dockChoice";
  const fallback = <PlainSegments {...props} className={className}/>;
  if (!optics) return fallback;
  return <Suspense fallback={fallback}><fieldset className={className}><legend>{props.label}</legend>
    <GlassTabs className="glassSegments" size="lg" aria-label={props.label} value={props.value}
      options={props.options.map(([value, label, icon]) => ({value, label, icon: icon && <Icon name={icon} size={24}/>}))}
      onValueChange={next => {
        const option = props.options.find(([value]) => value === next);
        if (option) props.change(option[0]);
      }}/>
  </fieldset></Suspense>;
}

function PlainSegments<T extends string>({ label, value, options, change, className }: SegmentProps<T> & {className: string}) {
  const id = useId();
  const [dragIndex, setDragIndex] = useState<number>();
  const gesture = useRef<{pointer: number; x: number; y: number; index: number; dragging: boolean} | null>(null);
  const selected = Math.max(0, options.findIndex(([key]) => key === value));
  function move(event: PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current || current.pointer !== event.pointerId) return;
    const dx = Math.abs(event.clientX - current.x), dy = Math.abs(event.clientY - current.y);
    if (!current.dragging && dy > dx && dy > 6) { gesture.current = null; return; }
    if (!current.dragging && dx < 6) return;
    if (!current.dragging) {
      current.dragging = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const rect = event.currentTarget.getBoundingClientRect();
    current.index = Math.min(options.length - 1, Math.max(0, (event.clientX - rect.left) * options.length / rect.width - .5));
    setDragIndex(current.index);
  }
  function finish(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const current = gesture.current;
    if (!current || current.pointer !== event.pointerId) return;
    if (event.type === "lostpointercapture" && event.target !== event.currentTarget) return;
    gesture.current = null;
    setDragIndex(undefined);
    if (commit && current.dragging) {
      const index = Math.round(current.index);
      event.currentTarget.querySelectorAll("input")[index]?.focus({preventScroll: true});
      change(options[index][0]);
    }
  }
  return <fieldset className={className}><legend>{label}</legend><div className="dockSegments"
    style={{"--segments": options.length, "--selected": dragIndex ?? selected} as CSSProperties}
    data-dragging={dragIndex !== undefined || undefined}
    onPointerDown={event => { if (event.isPrimary && event.button === 0) gesture.current = {pointer: event.pointerId, x: event.clientX, y: event.clientY, index: selected, dragging: false}; }}
    onPointerMove={move} onPointerUp={event => finish(event, true)} onPointerCancel={event => finish(event, false)}
    onLostPointerCapture={event => finish(event, false)}>
    <i aria-hidden="true" className="choiceIndicator"/>
    {options.map(([key, text, icon]) => <label key={key}><input type="radio" name={id} checked={key === value} onChange={() => change(key)}/>
      <span>{icon && <Icon name={icon} size={24}/>} {text}</span></label>)}
  </div></fieldset>;
}

type ToggleProps = {
  label: string; checked: boolean; change: (next: boolean) => void | Promise<void>; disabled?: boolean; description?: string;
};

export function SlidingToggle(props: ToggleProps) {
  const optics = useOpticalControls();
  const [Switch, setSwitch] = useState(switchControl.current);
  const [holding, setHolding] = useState(false);
  useEffect(() => {
    if (!optics || Switch) return;
    let active = true;
    void switchControl.load().then(module => {
      if (active) setSwitch(() => module.default);
    }).catch(() => { /* Keep the native fallback available. */ });
    return () => { active = false; };
  }, [optics, Switch]);
  const accent = useContext(DockControlAccent);
  const [rollback, reset] = useState(0);
  const actual = useRef(props.checked);
  actual.current = props.checked;
  async function update(next: boolean) {
    if (props.disabled || next === actual.current) return;
    try { await props.change(next); }
    finally { requestAnimationFrame(() => { if (actual.current !== next) reset(n => n + 1); }); }
  }
  if (!optics || !Switch || holding) return <PlainToggle {...props} hold={setHolding}/>;
  return <div className="toggleRow glassSwitch" data-control="official"
    onKeyDownCapture={event => {
      if (event.repeat || ![" ", "Enter"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      void update(!actual.current);
    }} onKeyUpCapture={event => {
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
      }
    }}>
    <Switch key={rollback} checked={props.checked} disabled={props.disabled} label={props.label} description={props.description}
      size="sm" labelSide="left" color={accent} onChange={update}/>
  </div>;
}

function PlainToggle({ label, checked, change, disabled = false, description, hold }: ToggleProps & { hold: (active: boolean) => void }) {
  const [progress, setProgress] = useState<number>();
  const drag = useRef<{ id: number; x: number; moved: boolean } | null>(null);
  const skipClick = useRef(false);
  const id = useId();
  const cancel = () => {
    drag.current = null;
    setProgress(undefined);
    // Let the browser deliver the click to the same button after pointerup.
    requestAnimationFrame(() => { if (!drag.current) hold(false); });
  };
  return <div className="toggleRow">
    <label htmlFor={id}>{label}{description && <small>{description}</small>}</label>
    <button id={id} type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      className="switchHit" style={{"--progress": progress ?? Number(checked)} as CSSProperties}
      data-sliding={progress !== undefined || undefined}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0 || disabled) return;
        hold(true);
        skipClick.current = false;
        drag.current = { id: e.pointerId, x: e.clientX, moved: false };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        const delta = e.clientX - d.x;
        if (Math.abs(delta) > 3) d.moved = true;
        if (d.moved) setProgress(Math.max(0, Math.min(1, Number(checked) + delta / 22)));
      }}
      onPointerUp={e => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        if (d.moved) {
          skipClick.current = true;
          const next = Number(checked) + (e.clientX - d.x) / 22 >= .5;
          if (next !== checked) change(next);
        }
        cancel();
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}
      onClick={e => { if (e.detail === 0 || !skipClick.current) change(!checked); skipClick.current = false; }}>
      <span className="switchTrack"><i/></span>
    </button>
  </div>;
}

const digitStrip = Array.from({length: 40}, (_, index) => index % 10).join("\n");
const fiveStepStrip = Array.from({length: 40}, (_, index) => index % 2 * 5).join("\n");

export function RollingMetric({value, unit, label}: {value?: number; unit: string; label: string}) {
  const counter = useRef<HTMLSpanElement>(null);
  const previous = useRef("");
  const reading = value !== undefined && Number.isFinite(value) ? Math.max(0, value).toFixed(1) : "";

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = reading;
    if (!before || !reading || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const places = reading.length - 1;
    const older = before.replace(".", "").padStart(places, " ").slice(-places);
    const direction = Math.sign(Number(reading) - Number(before));
    const animations: Animation[] = [];
    counter.current?.querySelectorAll<HTMLElement>(".rangeDigit>span").forEach((wheel, index) => {
      const old = older[index];
      const next = Number(wheel.parentElement?.dataset.digit);
      if (old === undefined || old === " " || Number(old) === next) return;
      const start = Number(old) + (direction * (next - Number(old)) < 0 ? -direction * 10 : 0);
      animations.push(wheel.animate([
        {transform: `translateY(${(10 + start) * -2.5}%)`},
        {transform: `translateY(${(10 + next) * -2.5}%)`},
      ], {duration: 240, easing: sessionEase}));
    });
    return () => animations.forEach(animation => animation.cancel());
  }, [reading]);

  return <span className="dockMetric" title={label}>
    <span className="sr-only">{reading || "—"} {unit}</span>
    <span ref={counter} className="rangeCounter" aria-hidden="true" data-value={reading || "—"}>
      {reading ? Array.from(reading, (digit, index) => digit === "." ? <span key="point">.</span> :
        <span key={reading.length - index} className="rangeDigit" data-digit={digit}>
          <span style={{"--range-digit": 10 + Number(digit)} as CSSProperties}>{digitStrip}</span>
        </span>) : "—"}
    </span>{" "}<span aria-hidden="true">{unit}</span>
  </span>;
}

function RollingReadout({ value, max, step }: {value: number; max: number; step: number}) {
  const counter = useRef<HTMLSpanElement>(null);
  const displayed = useRef(value);
  const target = useRef(value);
  const frame = useRef(0);
  const places = String(max).length;
  const alternateOnes = step === 5;
  let quantum = 1;
  while (step > 0 && step % (quantum * 10) === 0) quantum *= 10;

  useLayoutEffect(() => () => cancelAnimationFrame(frame.current), []);
  useLayoutEffect(() => {
    const element = counter.current;
    if (!element) return;
    const wheels = Array.from(element.querySelectorAll<HTMLElement>(".rangeDigit"));
    function draw(position: number) {
      wheels.forEach((wheel, index) => {
        const place = 10 ** (places - index - 1);
        const fixed = place < quantum;
        const carrySpan = alternateOnes ? 5 : quantum;
        const roll = alternateOnes && place === 1 ? (position / 5) % 2 :
          Math.floor((fixed ? target.current : position) / place) % 10 +
          (fixed ? 0 : Math.max(0, (position % place) - (place - carrySpan)) / carrySpan);
        wheel.style.setProperty("--range-digit", String(10 + roll));
        wheel.dataset.visible = String(place === 1 || position > place - carrySpan);
      });
    }
    target.current = value;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      displayed.current = value;
      draw(value);
      return;
    }
    if (frame.current) return;
    draw(displayed.current);
    if (displayed.current === value) return;
    let last = performance.now();
    function tick(now: number) {
      const delta = target.current - displayed.current;
      // Continue from the rendered position even when pointer events update the target every frame.
      displayed.current = Math.abs(delta) < .03
        ? target.current
        : displayed.current + delta * (1 - Math.exp(-Math.max(0, now - last) / 68));
      draw(displayed.current);
      last = now;
      frame.current = displayed.current === target.current ? 0 : requestAnimationFrame(tick);
    }
    frame.current = requestAnimationFrame(tick);
  }, [value, places, quantum, alternateOnes]);

  return <span className="rangeCounter" ref={counter} data-value={value}>
    {Array.from({length: places}, (_, index) => <span key={index} className="rangeDigit">
      <span>{alternateOnes && index === places - 1 ? fiveStepStrip : digitStrip}</span>
    </span>)}
  </span>;
}

export function ScrubField({ label, unit, value, min, max, step = 1, change, stops }: {
  label: string; unit: string; value: number; min: number; max: number; step?: number; change: (next: number) => void | Promise<void>;
  stops?: readonly string[];
}) {
  const id = useId();
  const [draft, setDraft] = useState<number>();
  const pointer = useRef<number | null>(null);
  const dragged = useRef(value);
  const optics = useOpticalControls();
  const [RangeSlider] = useState(rangeControl.get);
  const accent = useContext(DockControlAccent);
  const [cancelled, reset] = useState(0);
  const actual = useRef(value);
  actual.current = value;
  const current = draft ?? value;
  function valueText(next: number) {
    return stops?.[Math.round((next - min) / step)] ?? [next, unit].filter(part => part !== "").join(" ");
  }
  const officialRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = officialRoot.current;
    if (!root) return;
    function describeThumb() {
      const thumb = root?.querySelector<HTMLElement>('[role="slider"], input[type="range"]');
      const raw = thumb instanceof HTMLInputElement ? thumb.value : thumb?.getAttribute("aria-valuenow");
      if (raw == null || !thumb) return;
      const description = stops?.[Math.round((Number(raw) - min) / step)] ?? (unit ? raw + " " + unit : raw);
      if (thumb.getAttribute("aria-valuetext") !== description) thumb.setAttribute("aria-valuetext", description);
    }
    const observer = new MutationObserver(describeThumb);
    observer.observe(root, { subtree:true, childList:true, attributes:true, attributeFilter:["aria-valuenow","aria-valuetext","value"] });
    describeThumb();
    return () => observer.disconnect();
  }, [optics, stops, min, step, unit]);
  function commit(raw: number) {
    setDraft(undefined);
    if (!Number.isFinite(raw)) return;
    const next = Math.max(min, Math.min(max, min + Math.round((raw - min) / step) * step));
    if (next === value) return;
    const saved = change(next);
    if (optics && saved) void saved.finally(() => {
      requestAnimationFrame(() => { if (actual.current !== next) reset(count => count + 1); });
    });
  }
  const ratio = (current - min) / (max - min);
  const rail = <div className="rangeRail"><i/><span className="rangeLens"/></div>;
  const railStyle = {"--ratio": ratio} as CSSProperties;
  return <div className="rangeRow">
    <div className="rangeHeading"><label htmlFor={id}>{label}</label>
      {stops ? <output htmlFor={id}>{valueText(current)}</output> : <span className="rangeReadout" aria-hidden="true">
        <RollingReadout value={current} max={max} step={step}/><small>{unit}</small>
      </span>}
    </div>
    {optics ? <div ref={officialRoot} className="glassRangeShell" style={railStyle}>
      <div className="rangeTrack glassRangeBacking" aria-hidden="true">{rail}</div>
      <Suspense fallback={null}><div className="glassRange" data-control="official"
      onPointerDownCapture={event => {
        if (event.isPrimary && event.button === 0) { pointer.current = event.pointerId; dragged.current = value; }
      }}
      onPointerUpCapture={event => {
        if (pointer.current === event.pointerId) queueMicrotask(() => {
          pointer.current = null;
          commit(dragged.current);
        });
      }}
      onPointerCancelCapture={event => {
        if (pointer.current === event.pointerId) {
          queueMicrotask(() => { pointer.current = null; setDraft(undefined); reset(count => count + 1); });
        }
      }}>
      <RangeSlider key={cancelled} label={label} min={min} max={max} step={step} value={current} showValue={false}
        size="sm" color={accent} restFrost={.75} onChange={next => {
          if (pointer.current === null) commit(next);
          else { dragged.current = next; setDraft(next); }
        }}/>
    </div></Suspense></div> : <div className="rangeTrack" style={railStyle}>
      {rail}
      <input id={id} type="range" min={min} max={max} step={step} value={current}
        aria-valuetext={valueText(current)}
        onPointerDown={e => { if (e.isPrimary && e.button === 0) { pointer.current = e.pointerId; e.currentTarget.setPointerCapture(e.pointerId); } }}
        onChange={e => { if (pointer.current === null) commit(e.target.valueAsNumber); else setDraft(e.target.valueAsNumber); }}
        onPointerUp={e => { if (pointer.current === e.pointerId) { pointer.current = null; commit(e.currentTarget.valueAsNumber); } }}
        onLostPointerCapture={() => { if (pointer.current !== null) { pointer.current = null; setDraft(undefined); } }}
        onPointerCancel={() => { pointer.current = null; setDraft(undefined); }}/>
    </div>}
    <div className="rangeLimits" aria-hidden="true">{stops ? stops.map(stop => <span key={stop}>{stop}</span>) :
      <><span>{min}</span><span>{max}</span></>}</div>
  </div>;
}
