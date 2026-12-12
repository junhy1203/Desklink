import { useId, useLayoutEffect, useRef, type KeyboardEvent, type Ref } from "react";
import { GlassControlButton } from "./glass-control-button";
import { Icon } from "./design";
import type { ConnectionChoice } from "./session";
import "./connection-window.css";

export type ConnectionHandoff = { phase: "confirming" | "leaving"; origin?: DOMRect };
const exitIndicators = {
  disconnect: { icon: "unlink", label: "연결이 종료되었습니다" },
  shutdown: { icon: "power", label: "PC 종료 중" },
  restart: { icon: "refresh", label: "PC 다시 시작 중" },
} as const;
export type ConnectionExitKind = keyof typeof exitIndicators;

export function ConnectionExit({ kind, ended }: { kind: ConnectionExitKind; ended: boolean }) {
  const { icon, label } = exitIndicators[kind];
  return <div className="connectionOverlay connectionExit" data-kind={kind} data-ended={ended} role="status">
    <div>
      <span className="connectionExitSymbol"><Icon name={icon} size={92}/></span>
      <p>{label}</p>
    </div>
  </div>;
}

export function ConnectionFailure({ host, reason, close, retry }: {
  host: string; reason: string; close: () => void; retry: () => void;
}) {
  const titleId = useId();
  const detailId = useId();
  return <div className="connectionOverlay">
    <section className="connectionWindow connectionResult" role="dialog" aria-labelledby={titleId} aria-describedby={detailId}
      onKeyUp={event => { if (event.key === "Escape") close(); }}>
      <header className="connectionResultHeader">
        <span className="connectionResultGlyph"><Icon name="unlink" size={24}/></span>
        <h2 id={titleId}>{host}에 연결할 수 없습니다</h2>
        <p id={detailId} role="alert">{reason}</p>
      </header>
      <footer className="connectionActions">
        <GlassControlButton className="deskButton" autoFocus onClick={close}>닫기</GlassControlButton>
        <GlassControlButton className="deskButton primary" onClick={retry}>다시 연결</GlassControlButton>
      </footer>
    </section>
  </div>;
}

export function ConnectionGraphic({ mode, relay }: { mode: "idle" | "waiting" | "transfer"; relay?: Ref<HTMLSpanElement> }) {
  return <div className="connectionGraphic" data-mode={mode} aria-hidden="true">
    <div className="connectionEndpoints">
      <span className="connectionDevice"><Icon name="client" size={28}/></span>
      <span className="connectionPath"><i/><i/></span>
      <span className="connectionRelay" ref={relay}><Icon name="link" size={17}/></span>
      <span className="connectionPath"><i/><i/></span>
      <span className="connectionDevice"><Icon name="computer" size={28}/></span>
      <span className="connectionDeviceLabel">이 기기</span>
      <span className="connectionDeviceLabel">호스트 PC</span>
    </div>
  </div>;
}

export function ConnectionConfirmation({ handoff }: { handoff: ConnectionHandoff }) {
  const check = useRef<HTMLSpanElement>(null);
  const { origin } = handoff;
  useLayoutEffect(() => {
    const mark = check.current;
    if (!origin || !mark || typeof mark.animate !== "function") return;
    const destination = mark.getBoundingClientRect();
    const x = origin.left + origin.width / 2 - destination.left - destination.width / 2;
    const y = origin.top + origin.height / 2 - destination.top - destination.height / 2;
    const scale = origin.width / destination.width;
    const movement = mark.animate([
      { transform: `translate(${x}px, ${y}px) scale(${scale})` },
      { transform: "translate(0, 0) scale(1)" },
    ], { duration: 340, easing: "cubic-bezier(.26, .75, .28, 1)" });
    return () => movement.cancel();
  }, [origin]);
  return <div className="connectionOverlay connectionConfirmation" data-handoff={handoff.phase} aria-hidden="true">
    <span className="connectionCheck" data-from-ring={Boolean(origin) || undefined} ref={check}>
      <Icon name="check" size={112}/>
    </span>
  </div>;
}

export function ConnectionWindow({ host, steps, relay, rebooting, reconnecting, conflict, cancel, choose }: {
  host: string;
  steps: readonly string[];
  relay: Ref<HTMLSpanElement>;
  rebooting: boolean;
  reconnecting: boolean;
  conflict?: { canView: boolean; canJoin: boolean };
  cancel: () => void;
  choose: (choice: ConnectionChoice) => void;
}) {
  const hostId = useId();
  const replaceDetailId = useId();
  const windowFrame = useRef<HTMLElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const collapseFrom = useRef<number>(null);
  const collapseAnimation = useRef<Animation>(null);
  const timeline = useRef<HTMLOListElement>(null);
  const previousHeight = useRef<number>(0);
  const resizeAnimation = useRef<Animation>(null);
  useLayoutEffect(() => {
    const list = timeline.current;
    if (!list) return;
    const animating = resizeAnimation.current?.playState === "running";
    const from = animating ? list.getBoundingClientRect().height : previousHeight.current;
    resizeAnimation.current?.cancel();
    const height = list.getBoundingClientRect().height;
    previousHeight.current = height;
    const motion = matchMedia("(prefers-reduced-motion: no-preference)").matches;
    const needsScroll = list.scrollHeight > list.clientHeight + 1;
    if (collapseFrom.current === null && motion && from > 0 && Math.abs(height - from) > 1 && typeof list.animate === "function") {
      const overflowY = needsScroll ? "auto" : "hidden";
      resizeAnimation.current = list.animate([{ height: `${from}px`, overflowY }, { height: `${height}px`, overflowY }], {
        duration: 280, easing: "cubic-bezier(.22, .75, .28, 1)",
      });
    }
    if (needsScroll) list.scrollTo({ top: list.scrollHeight, behavior: motion ? "smooth" : "instant" });
    else list.scrollTop = 0;
  }, [steps.length, conflict]);
  useLayoutEffect(() => {
    const frame = windowFrame.current;
    const from = collapseFrom.current;
    if (conflict || !frame || from === null) return;
    collapseFrom.current = null;
    collapseAnimation.current?.cancel();
    cancelButton.current?.focus({ preventScroll: true });
    const to = frame.getBoundingClientRect().height;
    // A short viewport can clamp both sizes to the same available height.
    if (from - to > 1 && typeof frame.animate === "function" && matchMedia("(prefers-reduced-motion: no-preference)").matches) {
      collapseAnimation.current = frame.animate(
        [{ height: `${from}px` }, { height: `${to}px` }],
        { duration: 260, easing: "cubic-bezier(.22, .75, .28, 1)" },
      );
    }
  }, [conflict]);
  useLayoutEffect(() => () => {
    resizeAnimation.current?.cancel();
    collapseAnimation.current?.cancel();
  }, []);
  useLayoutEffect(() => {
    if (!reconnecting) cancelButton.current?.focus({ preventScroll: true });
  }, [reconnecting]);
  function selectChoice(choice: ConnectionChoice) {
    collapseFrom.current = windowFrame.current?.getBoundingClientRect().height ?? null;
    choose(choice);
  }
  function handleEscape(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    cancel();
  }

  const currentStep = steps.at(-1);
  const title = conflict ? "이미 연결된 PC입니다" : rebooting ? "PC 다시 시작" : reconnecting ? "원격 연결 복구" : "원격 연결";
  return <div className="connectionOverlay connectionProgressOverlay">
    <section ref={windowFrame} className="connectStatus connectionWindow" role="dialog" aria-label={title} aria-describedby={hostId}
      onKeyUp={handleEscape}>
      {!conflict && (reconnecting || rebooting) && <header className="connectionTitle">{title}</header>}
      <ConnectionGraphic relay={relay} mode={currentStep === "첫 화면을 기다리는 중" ? "transfer" : "waiting"}/>
      <div className="connectionDetails connectionTimelineDetails">
        <h2 id={hostId}>{host}</h2>
        <ol className="connectionSteps" aria-label="연결 단계" aria-live="polite" ref={timeline}>
          {steps.map((step, index) => {
            const active = index === steps.length - 1;
            return <li key={index} aria-current={active ? "step" : undefined}>
              <span className="connectionStepMark" aria-hidden="true">{!active && <Icon name="check" size={13}/>}</span>
              {!active && <span className="srOnly">완료</span>}
              <span>{!active && step.startsWith("호스트 승인 대기 · ") ? "호스트 승인 대기" : step}</span>
            </li>;
          })}
        </ol>
      </div>
      {conflict && (
        <div className="connectionConflictActions">
          {conflict.canJoin && <GlassControlButton className="deskButton primary"
            aria-label="함께 보기" aria-describedby={replaceDetailId + "-shared"} onClick={() => selectChoice("join")}>
            <Icon name="keyboard" size={19}/>
            <span>함께 보기<small id={replaceDetailId + "-shared"}>연결을 유지하고 두 기기에서 조작합니다.</small></span>
          </GlassControlButton>}
          {!conflict.canJoin && conflict.canView && <GlassControlButton className="deskButton primary"
            onClick={() => selectChoice("view")}><Icon name="eye" size={19}/>보기 전용</GlassControlButton>}
          <button type="button" className="deskButton connectionReplace" aria-label="이 기기로 전환"
            aria-describedby={replaceDetailId} onClick={() => selectChoice("replace")}>
            <Icon name="link" size={19}/>
            <span>이 기기로 전환<small id={replaceDetailId}>다른 기기의 연결을 종료합니다.</small></span>
          </button>
        </div>
      )}
      <footer className="connectionActions">
        <GlassControlButton ref={cancelButton} className="deskButton connectionCancel" onClick={cancel}>
          {reconnecting && !conflict ? "연결 종료" : "연결 취소"}
        </GlassControlButton>
      </footer>
    </section>
  </div>;
}
