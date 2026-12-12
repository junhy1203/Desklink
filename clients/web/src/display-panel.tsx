import { useEffect, useEffectEvent, useRef, useState } from "react";
import { GlassControlButton } from "./glass-control-button";
import { Icon } from "./design";
import type { Session } from "./session";

type Display = { id: string; number: number; primary: boolean; virtual: boolean };
type Outputs = { outputs: Display[]; selected: string; driver: boolean; capacity: number; autoFit?: boolean };

export function DisplayPanel({ session, viewOnly, allowHostChanges, active, displayFit, releaseInput }: {
  session: Pick<Session, "tool">; viewOnly: boolean; allowHostChanges: boolean; active: boolean;
  displayFit: () => { width: number; height: number; fps: number };
  releaseInput: () => void;
}) {
  const [state, setState] = useState<Outputs>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const required = state?.outputs.find(output => output.primary) ?? state?.outputs[0];
  const virtuals = state?.outputs.filter(output => output.virtual) ?? [];
  const secondaryVirtuals = virtuals.filter(output => !output.primary && output !== required);
  // The installed hosts accept a count, so a per-monitor removal is safe only with one possible target.
  const removable = virtuals.length > 1 && secondaryVirtuals.length === 1 ? secondaryVirtuals[0] : undefined;
  const canManage = !!state?.driver && !pending && !viewOnly && allowHostChanges;
  async function request(action: string, value = "") {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setError("");
    try {
      if (action !== "outputs") releaseInput();
      const next: Outputs = JSON.parse(await session.tool(action, false, value));
      if (!Array.isArray(next.outputs) || !next.outputs.length) throw Error("호스트에서 출력 정보를 받지 못했습니다.");
      setState(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "디스플레이 요청에 실패했습니다.");
      if (action === "add-output") {
        // Windows can create the output even when applying its mode fails.
        try { setState(JSON.parse(await session.tool("outputs"))); } catch { /* Keep the last output list. */ }
      }
    } finally {
      sending.current = false;
      setPending(false);
    }
  }
  const refresh = useEffectEvent(() => { void request("outputs"); });
  useEffect(() => { if (active) refresh(); }, [active,session]);
  return <div className="dockMonitors">
    <div className="dockMonitorGrid">
      {state?.outputs.map(output => {
        const label = `모니터 ${output.number}`;
        const selected = output.id === state.selected;
        const removeHint = !output.virtual ? "Windows에서 물리 모니터의 연결을 변경할 수 있습니다."
          : virtuals.length <= 1 ? "호스트는 가상 모니터 한 개를 유지합니다."
          : output !== removable ? "현재 호스트는 여러 보조 가상 모니터 중 하나를 지정해 제거할 수 없습니다."
          : !canManage ? "호스트의 모니터 관리 권한을 확인하세요." : `${label} 제거`;
        return <div className="dockMonitor" key={output.id}>
          <GlassControlButton type="button" className="dockMonitorSelect" aria-pressed={selected} disabled={pending}
            onClick={() => void request("select-output", output.id)}><strong>{label}</strong>{selected && <Icon name="check" size={15}/>}</GlassControlButton>
          {output !== required && <GlassControlButton type="button" className="dockMonitorRemove" aria-label={`${label} 제거`}
            title={removeHint} disabled={!canManage || output !== removable}
            onClick={() => void request("virtual-count", String(virtuals.length - 1))}><Icon name="close" size={13}/></GlassControlButton>}
        </div>;
      })}
      {state?.driver && <GlassControlButton type="button" className="dockMonitorAdd" aria-label="가상 모니터 추가" title="가상 모니터 추가"
        disabled={!canManage || virtuals.length >= Math.min(state.capacity,8)} onClick={() => state.autoFit
          ? void request("add-output", JSON.stringify(displayFit()))
          : void request("virtual-count", String(virtuals.length + 1))}><Icon name="plus" size={18}/></GlassControlButton>}
    </div>
    {pending && !state && <small role="status">호스트 디스플레이 확인 중…</small>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
