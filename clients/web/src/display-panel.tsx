import { useRef, useState } from "react";
import type { Session } from "./session";

type Display = {
  id: string;
  number: number;
  width: number;
  height: number;
  primary: boolean;
  virtual: boolean;
};
type Outputs = { outputs: Display[]; selected: string; driver: boolean; capacity:number };

export function DisplayPanel({
  session,
  viewOnly,
  allowHostChanges,
}: {
  session: Session;
  viewOnly: boolean;
  allowHostChanges: boolean;
}) {
  const [state, setState] = useState<Outputs>();
  const [count, setCount] = useState(1);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  async function request(action: string, value = "") {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setError("");
    try {
      const next: Outputs = JSON.parse(
        await session.tool(action, false, value),
      );
      if (!Array.isArray(next.outputs) || !next.outputs.length)
        throw Error("호스트에서 출력 정보를 받지 못했습니다.");
      setState(next);
      setCount(
        Math.min(8, Math.max(1, next.outputs.filter((o) => o.virtual).length)),
      );
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "디스플레이 요청에 실패했습니다.",
      );
    } finally {
      sending.current = false;
      setPending(false);
    }
  }
  return (
    <details
      className="settings"
      onToggle={(e) => {
        if (e.currentTarget.open) void request("outputs");
      }}
    >
      <summary>모니터</summary>
      <div className="settingsGrid">
        {state && (
          <>
            <label>
              출력할 모니터
              <select
                value={state.selected}
                disabled={pending}
                onChange={(e) => void request("select-output", e.target.value)}
              >
                {state.outputs.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.virtual ? "가상 모니터" : "모니터"} {o.number} ·{" "}
                    {o.width} × {o.height}
                    {o.primary ? " · 주 화면" : ""}
                  </option>
                ))}
              </select>
            </label>
            {state.driver ? (
              <label>
                가상 모니터 수
                <select
                  value={count}
                  disabled={pending || viewOnly || !allowHostChanges}
                  onChange={(e) => setCount(Number(e.target.value))}
                >
                  {Array.from({length:state.capacity},(_,i)=>i+1).map((n) => (
                    <option key={n} value={n}>
                      {n}개
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p>
                가상 화면을 추가하려면 호스트에{" "}
                <a
                  href="https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/tag/25.7.23"
                  target="_blank"
                  rel="noreferrer"
                >
                  MttVDD 드라이버
                </a>
                를 설치하세요.
              </p>
            )}
            {state.driver && state.capacity<2 && <small>여러 화면을 사용하려면 호스트에서 Prepare-VirtualMonitors.ps1을 한 번 실행하세요.</small>}
          </>
        )}
        <div className="shortcutRow">
          {state?.driver && (
            <button
              disabled={
                pending ||
                viewOnly ||
                !allowHostChanges ||
                count === state.outputs.filter((o) => o.virtual).length
              }
              onClick={() => void request("virtual-count", String(count))}
            >
              가상 화면 수 적용
            </button>
          )}
          <button disabled={pending} onClick={() => void request("outputs")}>
            목록 새로고침
          </button>
        </div>
        {pending && <small role="status">호스트 디스플레이 확인 중…</small>}
        {error && <p role="alert">{error}</p>}
      </div>
    </details>
  );
}
