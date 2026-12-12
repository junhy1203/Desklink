import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { GlassControlButton } from "./glass-control-button";
import { service } from "./cloud";
import { SlidingToggle } from "./dock-ui";
import { AppIcon, Icon, ThemeSetting, useTheme, type Theme } from "./design";
import { Lens } from "./glass";
import { DockGlass } from "./workbench";
import "./host-console.css";

const pages = [
  ["home", "홈", "home"],
  ["accounts", "계정", "person"],
  ["about", "정보", "info"],
] as const;
type HostPage = (typeof pages)[number][0];
type DesktopMessage = MessageEvent<{ kind: string }>;
type DesktopBridge = {
  postMessage(message: { kind: "account" | "theme"; value: string }): void;
  addEventListener(type: "message", receive: (event: DesktopMessage) => void): void;
  removeEventListener(type: "message", receive: (event: DesktopMessage) => void): void;
};
const desktopBridge = (window as Window & { chrome?: { webview?: DesktopBridge } }).chrome?.webview;
type HostStatus = {
  name: string;
  accounts: { id: string; email: string; status: string; direct: boolean; registered: boolean }[];
  pending: boolean;
  active: boolean;
  request: string;
  viewer: string;
  running: boolean;
  theme?: Theme | "";
  elevated?: boolean;
  access?: { clipboard: boolean; hostChanges: boolean };
  os: string;
  version: string;
  canUpdate?: boolean;
  updating?: boolean;
  updateStatus?: string;
};

function HostDock({ page, select }: { page: HostPage; select: (page: HostPage) => void }) {
  const index = pages.findIndex(([id]) => id === page);
  const gesture = useRef<{ pointer: number; y: number; first: number; step: number; dragging: boolean } | null>(null);
  const clamp = (value: number) => Math.max(0, Math.min(pages.length - 1, value));
  const choose = (nav: HTMLElement, next: number) => {
    nav.querySelectorAll("button")[next]?.focus({ preventScroll: true });
    select(pages[next][0]);
  };
  function finish(event: React.PointerEvent<HTMLElement>, commit: boolean) {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    gesture.current = null;
    const nav = event.currentTarget;
    nav.style.removeProperty("--slide");
    nav.removeAttribute("data-sliding");
    if (commit && drag.dragging) choose(nav, Math.round(clamp((event.clientY - drag.first) / drag.step)));
  }
  return <aside className="hostRail">
    <nav className="viewerDock hostRoutes" aria-label="탐색 메뉴" data-glass-host=""
      style={{ "--route": index } as React.CSSProperties}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || gesture.current) return;
        const buttons = event.currentTarget.querySelectorAll("button");
        const first = buttons[0].getBoundingClientRect();
        gesture.current = { pointer: event.pointerId, y: event.clientY, first: first.top + first.height / 2,
          step: buttons[1].getBoundingClientRect().top - first.top, dragging: false };
        // A tap still reaches the original button. Capture on the rail only once dragging.
        (event.target as Element).closest("button")?.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const drag = gesture.current;
        if (!drag || drag.pointer !== event.pointerId || Math.abs(event.clientY - drag.y) < 4 && !drag.dragging) return;
        const nav = event.currentTarget;
        if (!drag.dragging) {
          drag.dragging = true;
          nav.setPointerCapture(event.pointerId);
          nav.setAttribute("data-sliding", "");
        }
        nav.style.setProperty("--slide", String(clamp((event.clientY - drag.first) / drag.step)));
      }}
      onPointerUp={event => finish(event, true)}
      onPointerCancel={event => finish(event, false)}
      onLostPointerCapture={event => {
        if (event.target === event.currentTarget || !gesture.current?.dragging) finish(event, false);
      }}
      onKeyDown={event => {
        const nav = event.currentTarget;
        const current = Array.from(nav.querySelectorAll("button")).indexOf(event.target as HTMLButtonElement);
        const next = event.key === "ArrowDown" ? current + 1 : event.key === "ArrowUp" ? current - 1 :
          event.key === "Home" ? 0 : event.key === "End" ? pages.length - 1 : undefined;
        if (next === undefined || current < 0) return;
        event.preventDefault();
        choose(nav, clamp(next));
      }}>
      <DockGlass backdrop=".hostRail"/>
      <i className="hostRouteIndicator" data-glass-host="" aria-hidden="true"><Lens backdrop=".hostRail"/></i>
      {pages.map(([id, label, icon]) => <button type="button" key={id} title={label} aria-label={label}
        aria-current={id === page ? "page" : undefined} onClick={() => select(id)}><Icon name={icon} size={23}/></button>)}
    </nav>
  </aside>;
}

export function Manager({ token, initialPage }: { token: string; initialPage: HostPage }) {
  const [state, update] = useState<HostStatus>();
  const [error, setError] = useState("");
  const [unreachable, setUnreachable] = useState(false);
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(initialPage);
  useLayoutEffect(() => { window.scrollTo(0, 0); }, [page]);
  const [logs, setLogs] = useState<string[]>();
  const [checked, setChecked] = useState(false);
  const [theme, setTheme] = useTheme("system");
  const writing = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    document.title = "Desklink · Windows 호스트";
    const receive = (event: DesktopMessage) => {
      if (event.data?.kind === "settings") setPage("accounts");
    };
    desktopBridge?.addEventListener("message", receive);
    return () => desktopBridge?.removeEventListener("message", receive);
  }, []);
  useEffect(() => {
    desktopBridge?.postMessage({ kind: "theme", value: theme });
  }, [theme]);

  useEffect(() => {
    if (!busy && state?.theme && state.theme !== theme) setTheme(state.theme);
  }, [state?.theme, theme, setTheme, busy]);

  const call = useCallback(async (action: string, id = "") => {
    const result = await fetch("/manager", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ action, id }),
      signal: AbortSignal.timeout(["add", "allow", "enable-direct"].includes(action) ? 60000 : 8000),
    });
    if (!result.ok) throw Error((await result.text()).trim());
    return result.json();
  }, [token]);
  const refresh = useCallback(async () => {
    const current = ++revision.current;
    try {
      const latest = await call("status");
      if (current === revision.current) {
        setUnreachable(false);
        update(previous => JSON.stringify(previous) === JSON.stringify(latest) ? previous : latest);
      }
    } catch {
      if (current === revision.current) setUnreachable(true);
    }
  }, [call]);
  useEffect(() => {
    if (closed) return;
    let stopped = false;
    let timer: number;
    async function poll() {
      if (!writing.current) await refresh();
      if (!stopped) timer = window.setTimeout(poll, 900);
    }
    void poll();
    return () => { stopped = true; ++revision.current; window.clearTimeout(timer); };
  }, [closed, refresh]);

  async function act(action: string, id = "") {
    if (writing.current || !state || unreachable) return;
    const popup = action === "add" && !desktopBridge ? window.open("about:blank", "_blank") : null;
    if (action === "add" && !popup && !desktopBridge) {
      setError("계정을 추가하려면 팝업을 허용하세요.");
      return;
    }
    writing.current = true;
    ++revision.current;
    setBusy(true);
    setError("");
    try {
      const result = await call(action, id);
      if (action === "add" && desktopBridge) desktopBridge.postMessage({ kind: "account", value: result.url });
      if (popup) { popup.opener = null; popup.location.href = result.url; }
      if (action === "quit") { setClosed(true); update(undefined); }
      else if (action === "logs") setLogs(result.logs);
      else await refresh();
    } catch (e) {
      popup?.close();
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  const running = state?.running ?? Boolean(state);
  const connected = !!state?.accounts.some(account => account.status === "온라인");
  const fresh = !!state && !unreachable;
  const canControl = !!state && !busy && !unreachable;
  const serviceState = !state ? "확인 중" : !running ? "호스트 중지됨" :
    connected ? "서버 연결됨" : state.accounts.length ? "서버 연결 확인 중" : "계정 등록 대기";
  async function changeService(action: "host-pause" | "host-start" | "host-restart" | "quit") {
    if (!canControl || writing.current) return;
    if (action === "host-start") { await act(action); return; }
    writing.current = true;
    ++revision.current;
    setError("");
    setBusy(true);
    try {
      const latest: HostStatus = await call("status");
      update(latest);
      if ((latest.active || latest.pending) && !window.confirm(
        (latest.viewer || "원격 기기") + (latest.pending ? "의 연결 요청을 취소하고 " : "의 세션을 끊고 ") +
        (action === "host-restart" ? "호스트를 다시 시작할까요?" : "호스트를 중지할까요?"))) return;
      await call(action);
      if (action === "quit") { setClosed(true); update(undefined); }
      else await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "호스트 상태를 변경하지 못했습니다.");
      await refresh();
    } finally { writing.current = false; setBusy(false); }
  }
  const toggleRunning = (next: boolean) => changeService(next ? "host-start" : "host-pause");
  const runSwitch = <SlidingToggle label="호스트 실행" checked={fresh && running} disabled={!canControl} change={toggleRunning}/>;
  const sectionTitle = pages.find(([id]) => id === page)?.[1];
  const accountCard = <section className="deskCard" aria-label="연결 계정">
    <div className="deskCardHeading"><h2>Google 계정</h2>
      {page === "home" && !!state?.accounts.length &&
        <button type="button" className="textAction" onClick={() => setPage("accounts")}>계정 관리 <Icon name="next" size={14}/></button>}
    </div>
    {state?.accounts.length ? state.accounts.map(account => <div className="hostAccount" key={account.id}>
      <div className="hostAccountIdentity">
        <span className="deskAvatar">{account.email ? account.email[0].toUpperCase() : "G"}</span>
        <div><strong>{account.email || "Google 계정 등록 중"}</strong>
          <small>{!fresh ? "상태 확인 중" : running ? account.status || "서버 연결 대기" : "호스트 중지됨"}</small></div>
      </div>
      {page === "accounts" && <>
        {account.email && <SlidingToggle label="이 계정은 PC 승인 없이 바로 연결" description="이 Google 계정으로 로그인한 기기에서 원격 제어할 수 있습니다." checked={account.direct} disabled={!canControl}
              change={next => act(next ? "enable-direct" : "disable-direct", account.id)}/>}
        <GlassControlButton className="deskButton hostDanger" disabled={!canControl} onClick={() => {
          if (confirm((account.email || "등록 중인 계정") + "을 이 호스트에서 삭제할까요?")) void act("remove", account.id);
        }}>계정 삭제</GlassControlButton>
      </>}
    </div>) : <p>{fresh ? "이 컴퓨터에 연결할 Google 계정을 추가하세요." : "등록된 계정을 확인하는 중입니다."}</p>}
    {(page === "accounts" || !state?.accounts.length) && <>
      <p>새 계정은 이 PC의 승인 없이 연결할 수 있습니다.</p>
      <div className="hostButtonRow">
        <GlassControlButton className="deskButton primary" disabled={!canControl || !running} onClick={() => act("add")}><Icon name="plus" size={16}/>Google 계정 추가</GlassControlButton>
      </div>
    </>}
  </section>;

  const sessionCard = <section className="deskCard hostSession" aria-label="세션 관리" aria-live="polite">
    <div className="deskCardHeading"><Icon name="computer" /><h2>{state?.pending ? "원격 연결 요청" : "원격 세션"}</h2>
      {state?.active && <span className={"hostBadge" + (state.pending ? "" : " active")}>{state.pending ? "승인 대기" : "연결 중"}</span>}</div>
    {state?.pending ? <>
      <p><strong>{state.viewer}</strong>에서 이 PC의 화면 보기와 마우스·키보드 제어를 요청합니다.</p>
      {state.access && <p>세션에 적용되는 권한은 클립보드 {state.access.clipboard ? "허용" : "차단"}, PC 설정 변경 {state.access.hostChanges ? "허용" : "차단"}입니다.</p>}
      <div className="hostButtonRow"><GlassControlButton className="deskButton primary" disabled={!canControl} onClick={() => act("allow", state.request)}>허용</GlassControlButton>
        <GlassControlButton className="deskButton" disabled={!canControl} onClick={() => act("deny", state.request)}>거절</GlassControlButton></div>
    </> : state?.active ? <div className="hostSessionRow"><strong>{state.viewer}</strong>
      <GlassControlButton className="deskButton hostDanger" disabled={!canControl} onClick={() => act("stop")}>현재 연결 끊기</GlassControlButton></div>
      : <p>{state ? "활성 원격 세션이 없습니다." : "호스트 상태를 확인하는 중입니다."}</p>}
  </section>;

  return <div className="hostConsole">
    <HostDock page={page} select={setPage}/>
    <main className="hostContent">
      <header className="pageHeading consoleTitle"><div><h1>{page === "home" ? state?.name || "이 컴퓨터" : sectionTitle}</h1>
        {page === "home" && state && <p>{state.os}</p>}</div>
        {page === "home" && <GlassControlButton className="deskIcon" title="호스트 다시 시작" aria-label="호스트 다시 시작" disabled={!canControl}
          onClick={() => void changeService("host-restart")}><Icon name="refresh" size={18}/></GlassControlButton>}
      </header>
      {closed ? <p role="status">호스트를 종료했습니다. 이 창을 닫아 주세요.</p> : <>
        {unreachable && <p role="alert" className="consoleAlert">로컬 호스트에 연결할 수 없습니다. <GlassControlButton onClick={() => void refresh()}>다시 확인</GlassControlButton></p>}
        {fresh && state?.pending && sessionCard}
        {page === "home" && <>
          <section className="hostService" aria-label="호스트 연결 상태">
            <div className="serviceHeading">
              <span className="serviceGlyph"><Icon name="computer" size={23}/></span>
              <div><h2>호스트 실행</h2>
                <p role="status"><i className={"statusDot" + (fresh && running && connected ? " on" : "")}/>{fresh ? serviceState : "상태 확인 중"}</p>
              </div>
              {runSwitch}
            </div>
            {fresh && state?.active && !state.pending ? sessionCard :
              <div className="consoleLine"><span>원격 세션</span><strong>{!fresh ? "확인 중" : state?.pending ? "승인 대기" : "연결 없음"}</strong></div>}
          </section>
          <div className="consoleSection">{accountCard}</div>
          {state && <div className="hostAppearance" inert={!canControl}>
            <ThemeSetting theme={busy ? theme : state.theme || theme} change={next => {
              if (!canControl || writing.current || next === theme) return;
              setTheme(next);
              void act("theme", next);
            }}/>
          </div>}
          <section className="consoleSection">
            <div className="deskCardHeading"><h2>연결 환경</h2></div>
            {state?.access && <div className="consoleLine"><span>클립보드 접근</span><strong>{!fresh ? "확인 중" : state.access.clipboard ? "허용" : "차단"}</strong></div>}
            <div className="consoleLine"><span>실행 권한</span><strong>{!fresh || state?.elevated == null ? "상태 확인 불가" : state.elevated ? "관리자 권한" : "일반 권한"}</strong></div>
          </section>
        </>}
        {page === "accounts" && <>
          <div className="consoleSection">{accountCard}</div>
          {state?.access && <section className="consoleSection hostPermissions">
            <div className="deskCardHeading"><h2>원격 세션 권한</h2></div>
            <SlidingToggle label="클립보드 동기화 허용" description="다음 연결부터 기기 간에 텍스트를 복사하고 붙여넣을 수 있습니다." checked={state.access.clipboard} disabled={!canControl}
              change={next => act("clipboard-access", next ? "on" : "off")}/>
            <SlidingToggle label="PC 설정 변경 허용" description="다음 연결부터 전원, 화면 가리기, 가상 모니터를 제어할 수 있습니다. 주 연결에서는 자동 실행, 중계와 테마도 바꿀 수 있습니다." checked={state.access.hostChanges} disabled={!canControl}
              change={next => act("host-change-access", next ? "on" : "off")}/>
          </section>}
        </>}
        {page === "about" && <>
          <section className="deskCard consoleSection">
            <div className="hostVersion">
              <AppIcon size={46}/>
              <div><h2>Desklink Windows 호스트</h2><p>버전 {state?.version || "확인 중"}</p></div>
              <GlassControlButton className="deskButton primary" disabled={!canControl || !state?.canUpdate || state.updating}
                onClick={() => act("update")}>{state?.updating ? "업데이트 확인 중…" : "업데이트"}</GlassControlButton>
            </div>
            {state?.updateStatus && <p role="status">{state.updateStatus}</p>}
            {state?.canUpdate && (state.active || state.pending) && <p>업데이트를 승인하면 원격 연결이 종료됩니다.</p>}
          </section>
          <section className="deskCard consoleSection">
            <div className="deskCardHeading"><h2>진단 및 로그</h2></div>
            <p aria-live="polite">{unreachable ? "로컬 호스트 응답 없음" : state ? "로컬 호스트 응답 정상 · " + serviceState : "로컬 호스트 응답 확인 중"}</p>
            <div className="hostButtonRow">
              {!unreachable && <GlassControlButton className="deskButton" onClick={async () => { await refresh(); setChecked(true); }}>다시 확인</GlassControlButton>}
              <GlassControlButton className="deskButton" disabled={!canControl} onClick={() => act("logs")}>로그 보기</GlassControlButton>
            </div>
            {checked && <small>마지막 확인 결과가 위에 표시됩니다.</small>}
            {logs && <pre className="hostLogs">{logs.length ? logs.join("\n") : "이 실행의 로그가 없습니다."}</pre>}
          </section>
          <div className="hostButtonRow hostUtilities">
            <a className="deskButton" href={service} target="_blank" rel="noreferrer">내 컴퓨터 열기</a>
            <GlassControlButton className="deskButton hostDanger" disabled={!canControl} onClick={() => void changeService("quit")}>호스트 종료</GlassControlButton>
          </div>
        </>}
      </>}
      {error && <p className="consoleAlert" role="alert">{error}</p>}
    </main>
  </div>;
}
