import { useEffect, useRef, useState } from "react";
import type { ViewerSession } from "./session";
import { DockDetails, Segments, SlidingToggle } from "./dock-ui";
import { GlassControlButton } from "./glass-control-button";
import type { Theme } from "./design";

type Settings = {
  startup: boolean;
  theme: Theme | "";
  relayEnabled: boolean;
  relay: { state: string; message?: string };
};

export function HostSettings({ session }: { session: ViewerSession }) {
  const [state, setState] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const generation = useRef(0);
  const lastRead = useRef(-Infinity);

  async function request(command: string) {
    if (pending.current) return;
    const revision = generation.current;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = JSON.parse(await session.tool("host-settings", false, command));
      if (generation.current !== revision) return;
      if (!result?.relay || typeof result.startup !== "boolean") throw Error("설정을 확인하지 못했습니다.");
      lastRead.current = performance.now();
      setState(result);
    } catch (cause) {
      if (generation.current === revision) setError(cause instanceof Error ? cause.message : "설정을 저장하지 못했습니다.");
    } finally {
      if (generation.current === revision) {
        pending.current = false;
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    setState(undefined);
    void request("read");
    return () => { generation.current++; pending.current = false; };
  }, [session]);
  useEffect(() => {
    if (!state?.relayEnabled || state.relay.state !== "checking" || error || busy) return;
    const timer = window.setTimeout(() => void request("read"), 1500);
    return () => clearTimeout(timer);
  }, [state, busy, error]);

  const feedback = error && <p role="alert">{error} <button type="button" disabled={busy} onClick={() => void request("read")}>다시 확인</button></p>;
  return <DockDetails title="호스트 설정" onOpen={() => {
    if (performance.now() - lastRead.current > 3000) void request("read");
  }}>
    {feedback}
    {!state && busy && <p role="status">설정을 불러오는 중…</p>}
    {state && <>
      <SlidingToggle label="Windows 시작 시 자동 실행" checked={state.startup} disabled={busy}
        change={next => request("startup:" + (next ? "on" : "off"))}/>
      <GlassControlButton className="deskButton" disabled={busy} onClick={() => void request("power-settings")}>Windows 전원 및 절전 설정 열기</GlassControlButton>
      <div inert={busy}>
        <Segments label="Windows 앱 테마" value={state.theme || "system"}
          options={[["system","시스템"],["light","라이트"],["dark","다크"]]} change={next => void request("theme:" + next)}/>
      </div>
      <SlidingToggle label="연결 중계" description="다음 연결부터 이 PC의 중계 경로도 시도합니다."
        checked={state.relayEnabled} disabled={busy} change={next => request("host-relay:" + (next ? "on" : "off"))}/>
      {state.relayEnabled && <p role="status">{state.relay.message}</p>}
      {state.relayEnabled && state.relay.state === "failed" && <>
        <p>공유기와 Windows 방화벽에서 UDP 49240–49247 포트를 확인하세요.</p>
        <GlassControlButton className="deskButton" disabled={busy} onClick={() => void request("host-relay:retry")}>다시 점검</GlassControlButton>
      </>}
    </>}
  </DockDetails>;
}
