import { useEffect, useRef, useState } from "react";

const masks = [
  0x1000, 0x2000, 0x4000, 0x8000, 0x100, 0x200, 0, 0, 0x20, 0x10, 0x40, 0x80, 1,
  2, 4, 8, 0x400,
];
const names = [
  "A",
  "B",
  "X",
  "Y",
  "LB",
  "RB",
  "LT",
  "RT",
  "Back",
  "Start",
  "LS",
  "RS",
  "↑",
  "↓",
  "←",
  "→",
  "Home",
];
export function GamepadRelay({
  paused,
  send,
}: {
  paused: boolean;
  send: (b: ArrayBuffer) => void;
}) {
  const state = useRef({
    buttons: Array<number>(17).fill(0),
    axes: [0, 0, 0, 0],
  });
  const transmit = useRef(send);
  transmit.current = send;
  const [physical, setPhysical] = useState(false);
  useEffect(() => {
    let raf = 0,
      last = "";
    function reset() {
      state.current.buttons.fill(0);
      state.current.axes.fill(0);
      transmit.current(new ArrayBuffer(12));
      last = "";
    }
    function poll() {
      if (document.hidden || !document.hasFocus() || paused) {
        if (last) reset();
      } else {
        const pad = navigator
          .getGamepads?.()
          .find((p) => p?.mapping === "standard");
        setPhysical(!!pad);
        const buttons = pad
          ? pad.buttons.map((b) => b.value)
          : state.current.buttons;
        const axes = pad ? pad.axes : state.current.axes;
        const view = new DataView(new ArrayBuffer(12));
        let bits = 0;
        masks.forEach((m, i) => {
          if (buttons[i] > 0.5) bits |= m;
        });
        view.setUint16(0, bits, true);
        view.setUint8(2, Math.round(255 * (buttons[6] || 0)));
        view.setUint8(3, Math.round(255 * (buttons[7] || 0)));
        for (let i = 0; i < 4; i++)
          view.setInt16(
            4 + i * 2,
            Math.round((axes[i] || 0) * (i % 2 ? -32767 : 32767)),
            true,
          );
        const encoded = new Uint8Array(view.buffer).join(",");
        if (encoded !== last) {
          transmit.current(view.buffer);
          last = encoded;
        }
      }
      raf = requestAnimationFrame(poll);
    }
    window.addEventListener("blur", reset);
    poll();
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("blur", reset);
      reset();
    };
  }, [paused]);
  if (paused || physical) return null;
  return (
    <div className="padOverlay" aria-label="Xbox 가상 게임패드">
      {[0, 1].map((stick) => {
        const move = (e: React.PointerEvent<HTMLButtonElement>) => {
          const r = e.currentTarget.getBoundingClientRect(),
            x = ((e.clientX - r.left) * 2) / r.width - 1,
            y = ((e.clientY - r.top) * 2) / r.height - 1;
          const radius = Math.max(1, Math.hypot(x, y));
          state.current.axes[stick * 2] = x / radius;
          state.current.axes[stick * 2 + 1] = y / radius;
        };
        return (
          <button
            key={stick}
            className={"analog stick" + stick}
            aria-label={stick ? "오른쪽 스틱" : "왼쪽 스틱"}
            onPointerDown={(e) => {
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              move(e);
            }}
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e);
            }}
            onLostPointerCapture={() => {
              state.current.axes[stick * 2] = 0;
              state.current.axes[stick * 2 + 1] = 0;
            }}
          >
            {stick ? "R" : "L"}
          </button>
        );
      })}
      <div className="padButtons">
        {names.map((name, i) => (
          <button
            key={name}
            onPointerDown={(e) => {
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              state.current.buttons[i] = 1;
            }}
            onLostPointerCapture={() => {
              state.current.buttons[i] = 0;
            }}
          >
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}
