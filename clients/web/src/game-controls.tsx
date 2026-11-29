import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { scans } from "./keys";

type Binding = { code: string; x: number; y: number; pad: number };
type Profile = {
  keys: Binding[];
  size: number;
  opacity: number;
  vibrate: boolean;
};
const codes = [
  "MouseLeft",
  "MouseMiddle",
  "MouseRight",
  "WheelUp",
  "WheelDown",
  ...Object.keys(scans),
];
const label = (code: string) =>
  ({
    MouseLeft: "좌클릭",
    MouseMiddle: "중클릭",
    MouseRight: "우클릭",
    WheelUp: "휠 ↑",
    WheelDown: "휠 ↓",
  })[code] || code.replace(/^(Key|Digit|Arrow)/, "");
const starter = (): Profile => ({
  size: 48,
  opacity: 70,
  vibrate: false,
  keys: [
    { code: "KeyW", x: 15, y: 63, pad: 12 },
    { code: "KeyA", x: 8, y: 76, pad: 14 },
    { code: "KeyS", x: 15, y: 87, pad: 13 },
    { code: "KeyD", x: 22, y: 76, pad: 15 },
    { code: "Space", x: 82, y: 78, pad: 0 },
    { code: "MouseLeft", x: 91, y: 61, pad: 7 },
  ],
});
type Props = {
  open: boolean;
  editing: boolean;
  send: (op: number, x: number, y: number, flags: number) => void;
  release: () => void;
};
export function GameControls({ open, editing, send, release }: Props) {
  const [slot, select] = useState("1");
  const [profiles, save] = useState<Record<string, Profile>>(() => {
    try {
      return (
        JSON.parse(localStorage.getItem("desklink.game.profiles") || "{}") || {}
      );
    } catch {
      return {};
    }
  });
  const profile = profiles[slot] || starter();
  const [chosen, choose] = useState(0),
    [padName, setPadName] = useState("");
  const selected = profile.keys[chosen];
  const held = useRef(new Map<string, string>());
  const latest = useRef({ send, release, profile });
  latest.current = { send, release, profile };
  function fire(code: string, down: boolean) {
    const transmit = latest.current.send;
    const button = ["MouseLeft", "MouseMiddle", "MouseRight"].indexOf(code);
    if (button >= 0) transmit(7, 0, 0, button * 2 + Number(down));
    else if (code.startsWith("Wheel")) {
      if (down) transmit(4, 0, code === "WheelUp" ? 120 : -120, 0);
    } else if (scans[code]) transmit(3, scans[code], 0, Number(down));
  }
  function input(source: string, code: string, down: boolean) {
    const active = held.current;
    if (down && !active.has(source)) {
      if (!Array.from(active.values()).includes(code)) fire(code, true);
      active.set(source, code);
      if (latest.current.profile.vibrate) navigator.vibrate?.(15);
    } else if (!down && active.has(source)) {
      const old = active.get(source)!;
      active.delete(source);
      if (!Array.from(active.values()).includes(old)) fire(old, false);
    }
  }
  useEffect(() => {
    if (!open) return;
    function reset() {
      held.current.clear();
      latest.current.release();
    }
    let raf = 0;
    function poll() {
      const pad = navigator
        .getGamepads?.()
        .find((p) => p?.mapping === "standard");
      setPadName(pad?.id || "");
      if (!document.hidden && !editing)
        latest.current.profile.keys.forEach((k, i) =>
          input("pad" + i, k.code, !!pad?.buttons[k.pad]?.pressed),
        );
      raf = requestAnimationFrame(poll);
    }
    raf = requestAnimationFrame(poll);
    window.addEventListener("blur", reset);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("blur", reset);
      reset();
    };
  }, [open, editing, slot]);
  function update(p: Profile) {
    const next = { ...profiles, [slot]: p };
    save(next);
    localStorage.setItem("desklink.game.profiles", JSON.stringify(next));
  }
  function edit(key: Partial<Binding>) {
    update({
      ...profile,
      keys: profile.keys.map((k, i) => (i === chosen ? { ...k, ...key } : k)),
    });
  }
  if (!open) return null;
  const dest = document.getElementById("game-editor");
  return (
    <>
      {editing && dest && createPortal(
        <div className="shortcutRow gamePadKeys" aria-label="게임 키 조작">
        {profile.keys.map((k, i) => (
          <button
            type="button"
            key={i}
            onContextMenu={(e) => e.preventDefault()}
            onPointerDown={(e) => {
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              input("touch" + e.pointerId, k.code, true);
            }}
            onPointerUp={(e) => input("touch" + e.pointerId, k.code, false)}
            onLostPointerCapture={(e) =>
              input("touch" + e.pointerId, k.code, false)
            }
          >
            {label(k.code)}
          </button>
        ))}
        </div>, dest)}
      {editing &&
        dest &&
        createPortal(
          <details className="settings" open>
            <summary>게임 키 편집</summary>
            <div className="settingsGrid">
              <label>
                프로필
                <select
                  value={slot}
                  onChange={(e) => {
                    select(e.target.value);
                    choose(0);
                  }}
                >
                  {["1", "2", "3"].map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </label>
              <label>
                버튼
                <select
                  value={chosen}
                  onChange={(e) => choose(+e.target.value)}
                >
                  {profile.keys.map((k, i) => (
                    <option key={i} value={i}>
                      {i + 1} · {label(k.code)}
                    </option>
                  ))}
                </select>
              </label>
              <div className="shortcutRow">
                <button
                  disabled={profile.keys.length >= 20}
                  onClick={() => {
                    update({
                      ...profile,
                      keys: [
                        ...profile.keys,
                        { code: "Enter", x: 50, y: 50, pad: -1 },
                      ],
                    });
                    choose(profile.keys.length);
                  }}
                >
                  버튼 추가
                </button>
                <button
                  disabled={profile.keys.length <= 1}
                  onClick={() => {
                    update({
                      ...profile,
                      keys: profile.keys.filter((_, i) => i !== chosen),
                    });
                    choose(0);
                  }}
                >
                  버튼 삭제
                </button>
              </div>
              {selected && (
                <>
                  <label>
                    키 매핑
                    <select
                      value={selected.code}
                      onChange={(e) => edit({ code: e.target.value })}
                    >
                      {codes.map((c) => (
                        <option key={c} value={c}>
                          {label(c)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    외부 게임패드 버튼
                    <select
                      value={selected.pad}
                      onChange={(e) => edit({ pad: +e.target.value })}
                    >
                      <option value="-1">사용 안 함</option>
                      {Array.from({ length: 17 }, (_, i) => (
                        <option key={i} value={i}>
                          {
                            [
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
                            ][i]
                          }
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              <label className="lockToggle">
                <input
                  type="checkbox"
                  checked={profile.vibrate}
                  onChange={(e) =>
                    update({ ...profile, vibrate: e.target.checked })
                  }
                />
                터치 진동
              </label>
              <small>
                {padName || "외부 게임패드의 버튼을 눌러 연결하세요."}
              </small>
            </div>
          </details>,
          dest,
        )}
    </>
  );
}
