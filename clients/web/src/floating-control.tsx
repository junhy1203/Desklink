import { useLayoutEffect, useRef, type PointerEvent, type RefObject } from "react";
import { Icon } from "./design";
import { Lens } from "./glass";

type Dock = { edge: "left" | "right"; height: number };
function savedDock(): Dock {
  try {
    const value = JSON.parse(localStorage.getItem("desklink.session.dock") || "null");
    if ((value?.edge === "left" || value?.edge === "right") && Number.isFinite(value.height))
      return { edge: value.edge, height: Math.max(0, Math.min(1, value.height)) };
  } catch {}
  return { edge: "right", height: .5 };
}

export function FloatingControl({ stage, control, expanded, toggle, video, optical }: {
  stage: RefObject<HTMLElement | null>;
  control: RefObject<HTMLButtonElement | null>;
  expanded: boolean;
  video: RefObject<HTMLVideoElement | null>;
  optical: boolean;
  toggle: () => void;
}) {
  const dock = useRef(savedDock());
  const drag = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const suppress = useRef(false);

  useLayoutEffect(() => {
    const screen = stage.current;
    if (!screen) return;
    function position() {
      if (!screen || !control.current || drag.current?.moved) return;
      screen.dataset.dock = dock.current.edge;
      screen.style.setProperty("--anchor-y", (dock.current.height * 100) + "%");
      control.current.style.setProperty("--dock-y", `${dock.current.height * 100}%`);
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(screen);
    return () => observer.disconnect();
  }, [stage, control]);

  function start(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || drag.current) return;
    event.stopPropagation();
    suppress.current = false;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const gesture = drag.current;
    const screen = stage.current;
    if (!gesture || gesture.id !== event.pointerId || !screen) return;
    gesture.moved ||= Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 6;
    if (!gesture.moved) return;
    const rect = screen.getBoundingClientRect();
    const style = event.currentTarget.style;
    style.setProperty("--drag-x", `${event.clientX - rect.left}px`);
    style.setProperty("--dock-y", `${event.clientY - rect.top}px`);
    event.currentTarget.dataset.dragging = "true";
    event.stopPropagation();
  }

  function end(event: PointerEvent<HTMLButtonElement>, canceled: boolean) {
    const gesture = drag.current, screen = stage.current;
    if (!gesture || gesture.id !== event.pointerId || !screen) return;
    drag.current = null;
    suppress.current = gesture.moved || canceled;
    if (gesture.moved && !canceled) {
      const rect = screen.getBoundingClientRect();
      dock.current = {
        edge: event.clientX - rect.left < rect.width / 2 ? "left" : "right",
        height: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
      };
      localStorage.setItem("desklink.session.dock", JSON.stringify(dock.current));
    }
    delete event.currentTarget.dataset.dragging;
    event.currentTarget.style.setProperty("--dock-y", `${dock.current.height * 100}%`);
    screen.dataset.dock = dock.current.edge;
    screen.style.setProperty("--anchor-y", (dock.current.height * 100) + "%");
    event.stopPropagation();
    if (!suppress.current && event.pointerType === "touch") {
      suppress.current = true;
      toggle();
    }
  }

  return <button ref={control} type="button" className="menuBall"
    aria-label="세션 설정" aria-controls="session-tools" aria-expanded={expanded} aria-keyshortcuts="F8"
    onPointerDown={start} onPointerMove={move}
    onPointerUp={event => end(event, false)} onLostPointerCapture={event => end(event, true)}
    onKeyDown={event => {
      if (event.key === "Enter" || event.key === " ") suppress.current = false;
    }}
    onClick={event => {
      event.stopPropagation();
      if (event.detail === 0 || !suppress.current) toggle();
      suppress.current = false;
    }}>
    <span className="sessionLens" data-glass-host=""><Lens backdrop=".stage" video={video} disabled={expanded || !optical}/>
      <Icon name="settings" size={21}/></span>
  </button>;
}
