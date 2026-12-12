import { useCallback, useEffect, useRef, useState } from "react";
import { GlassControlButton } from "./glass-control-button";
import { service } from "./cloud";
import { ScrubField, Segments, SlidingToggle } from "./dock-ui";
import { Icon, Logo, ThemeSetting, useTheme } from "./design";
import { Lens } from "./glass";
import "./host-console.css";

const pages = [
  ["home", "호스트 홈", "computer"],
  ["accounts", "연결 계정", "shield"],
  ["settings", "호스트 설정", "settings"],
  ["diagnostics", "진단 및 로그", "logs"],
  ["about", "정보", "help"],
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
  startup: boolean;
  elevated?: boolean;
  quality: string;
  relayEnabled?: boolean;
  relay?: { state: "" | "checking" | "failed" | "available" | "verified"; message?: string };
  access?: { clipboard: boolean; hostChanges: boolean };
  os: string;
  version: string;
  canUpdate?: boolean;
  updating?: boolean;
  updateStatus?: string;
};

export function Manager({ token, initialPage }: { token: string; initialPage: HostPage }) {
  const [state, update] = useState<HostStatus>();
  const [error, setError] = useState("");
  const [unreachable, setUnreachable] = useState(false);
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(initialPage);
  const [logs, setLogs] = useState<string[]>();
  const [checked, setChecked] = useState(false);
  const [theme, setTheme] = useTheme("system");
  const writing = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    document.title = "Desklink · Windows 호스트";
    const receive = (event: DesktopMessage) => {
      if (event.data?.kind === "settings") setPage("settings");
    };
    desktopBridge?.addEventListener("message", receive);
    return () => desktopBridge?.removeEventListener("message", receive);
  }, []);
  useEffect(() => {
    desktopBridge?.postMessage({ kind: "theme", value: theme });
  }, [theme]);

  const call = useCallback(async (action: string, id = "") => {
    const result = await fetch("/manager", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ action, id }),
      signal: AbortSignal.timeout(8000),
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
        update(latest);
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
  const count = state?.accounts.filter(account => account.registered ?? account.email).length || 0;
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
  const startupSwitch = <SlidingToggle label="Windows 시작 시 자동 실행" checked={Boolean(state?.startup)} disabled={!canControl}
    change={next => act("startup", next ? "on" : "off")}/>;
  const qualityText = state?.quality === "economy" ? "30 FPS · 5 Mbps" : state?.quality === "balanced" ? "60 FPS · 15 Mbps" : "수신 기기 설정";
  const sectionTitle = pages.find(([id]) => id === page)?.[1];
  const accountCard = <section className="deskCard" aria-label="연결 계정">
    <div className="deskCardHeading"><Icon name="shield" /><h2>Google 계정</h2></div>
    {state?.accounts.length ? state.accounts.map(account => <div className="hostAccount" key={account.id}>
      <div className="hostAccountIdentity">
        <span className="deskAvatar">{account.email ? account.email[0].toUpperCase() : "G"}</span>
        <div><strong>{account.email || "Google 계정 등록 중"}</strong>
          <small>{!fresh ? "상태 확인 중" : running ? account.status || "서버 연결 대기" : "호스트 중지됨"}</small></div>
      </div>
      {page === "accounts" && <>
        {account.email && <SlidingToggle label="이 계정은 PC 승인 없이 바로 연결" description="이 Google 계정으로 로그인한 기기에서 원격 제어할 수 있습니다." checked={account.direct} disabled={!canControl}
              change={next => act(next ? "enable-direct" : "disable-direct", account.id)}/>}
        <GlassControlButton className="deskButton" disabled={!canControl} onClick={() => {
          if (confirm((account.email || "등록 중인 계정") + "을 이 호스트에서 삭제할까요?")) void act("remove", account.id);
        }}>계정 삭제</GlassControlButton>
      </>}
    </div>) : <p>{fresh ? "이 컴퓨터에 연결할 Google 계정을 추가하세요." : "등록된 계정을 확인하는 중입니다."}</p>}
    {page === "accounts" && <p>새로 등록한 Google 계정은 이 PC에 승인 없이 연결할 수 있습니다.</p>}
    <div className="hostButtonRow">
      <GlassControlButton className="deskButton" disabled={!canControl || !running} onClick={() => act("add")}>Google 계정 추가</GlassControlButton>
      {page !== "accounts" && count > 0 && <GlassControlButton className="deskButton" onClick={() => setPage("accounts")}>계정 관리</GlassControlButton>}
    </div>
  </section>;

  const sessionCard = <section className="deskCard hostSession" aria-label="세션 관리" aria-live="polite">
    <div className="deskCardHeading"><Icon name="computer" /><h2>{state?.pending ? "원격 연결 요청" : "원격 세션"}</h2>
      {state?.active && <span className={"hostBadge" + (state.pending ? "" : " active")}>{state.pending ? "승인 대기" : "연결 중"}</span>}</div>
    {state?.pending ? <>
      <p><strong>{state.viewer}</strong>에서 이 PC의 화면 보기와 마우스·키보드 제어를 요청합니다.</p>
      {state.access && <p>세션에 적용되는 권한은 클립보드 {state.access.clipboard ? "허용" : "차단"}, 호스트 설정 변경 {state.access.hostChanges ? "허용" : "차단"}입니다.</p>}
      <div className="hostButtonRow"><GlassControlButton className="deskButton primary" disabled={!canControl} onClick={() => act("allow", state.request)}>허용</GlassControlButton>
        <GlassControlButton className="deskButton" disabled={!canControl} onClick={() => act("deny", state.request)}>거절</GlassControlButton></div>
    </> : state?.active ? <div className="hostSessionRow"><strong>{state.viewer}</strong>
      <GlassControlButton className="deskButton hostDanger" disabled={!canControl} onClick={() => act("stop")}>현재 연결 끊기</GlassControlButton></div>
      : <p>{state ? "활성 원격 세션이 없습니다." : "호스트 상태를 확인하는 중입니다."}</p>}
  </section>;

  return <div className="hostConsole">
    <aside className="hostRail">
      <div className="hostWordmark"><Logo size={32}/><strong>Desklink</strong></div>
      <nav className="hostRoutes" aria-label="호스트 설정 메뉴" style={{"--route": pages.findIndex(([id]) => id === page)} as React.CSSProperties}>
        <i className="hostRouteIndicator" data-glass-host="" aria-hidden="true"><Lens backdrop=".hostRail"/></i>
        {pages.map(([id,label,icon]) => <GlassControlButton type="button" key={id} title={label} aria-current={id === page ? "page" : undefined}
          onClick={() => setPage(id)}><Icon name={icon} size={19}/><span>{label}</span></GlassControlButton>)}
      </nav>
      <div className="railPlatform"><Icon name="computer" size={16}/><span>Windows 호스트</span></div>
    </aside>
    <main className="hostContent">
      <header className="consoleTitle"><div><h1>{page === "home" ? state?.name || "이 컴퓨터" : sectionTitle}</h1>
        {page === "home" && state && <p>{state.os}{state.version && " · Desklink " + state.version}</p>}</div>
        {page === "home" && <GlassControlButton className="deskIcon" title="호스트 다시 시작" aria-label="호스트 다시 시작" disabled={!canControl}
          onClick={() => void changeService("host-restart")}><Icon name="refresh" size={18}/></GlassControlButton>}
      </header>
      {closed ? <p role="status">호스트를 종료했습니다. 이 창을 닫아 주세요.</p> : <>
        {unreachable && <p role="alert" className="consoleAlert">로컬 호스트에 연결할 수 없습니다. <GlassControlButton onClick={() => void refresh()}>다시 확인</GlassControlButton></p>}
        {fresh && state?.pending && page !== "home" && sessionCard}
        {page === "home" && <>
          <section className="hostService" aria-label="호스트 연결 상태">
            <div className="serviceHeading"><span className="serviceGlyph"><Icon name="computer" size={25}/></span>
              <div><h2>원격 연결</h2><p role="status">{!fresh ? "상태 확인 중" : running ? "호스트 실행 중" : "호스트 중지됨"}</p></div>
              {runSwitch}
            </div>
            <dl className="serviceLine"><div><dt>계정 서버</dt><dd><i className={"statusDot" + (fresh && running && connected ? " on" : "")}/>{fresh ? serviceState : "확인 중"}</dd></div>
              <div><dt>원격 세션</dt><dd>{!fresh ? "확인 중" : state?.pending ? "승인 대기" : state?.active ? state.viewer || "연결 중" : "연결 없음"}</dd></div>
              <div><dt>호스트 권한</dt><dd>{!fresh || state?.elevated == null ? "상태 확인 불가" : state.elevated ? "관리자 권한" : "일반 권한"}</dd></div></dl>
            {fresh && (state?.pending || state?.active) && sessionCard}
          </section>
          <div className="consoleColumns"><div className="consoleSection">{accountCard}</div>
          <section className="consoleSection"><h2>연결 환경</h2>{startupSwitch}
            <div className="consoleLine"><span>영상 전송</span><strong>{fresh ? qualityText : "확인 중"}</strong></div>
            {state?.access && <div className="consoleLine"><span>클립보드 접근</span><strong>{!fresh ? "확인 중" : state.access.clipboard ? "허용" : "차단"}</strong></div>}
            <GlassControlButton className="textAction" onClick={() => setPage("settings")}>호스트 설정 열기 <Icon name="next" size={14}/></GlassControlButton>
          </section></div>
        </>}
        {page === "accounts" && <div className="consoleSection">{accountCard}</div>}
        {page === "settings" && <div className="consoleSettings">
          <section className="consoleSection"><h2>일반</h2>{startupSwitch}
            <div className="consoleLine"><span>전원 및 절전</span><GlassControlButton className="textAction" disabled={!canControl} onClick={() => act("power-settings")}>Windows 설정 열기 <Icon name="next" size={14}/></GlassControlButton></div>
          </section>
          <section className="consoleSection"><h2>영상 전송</h2>
            <fieldset className="qualityPolicy" disabled={!canControl} inert={!canControl}>
              <Segments label="다음 연결의 품질 상한" value={state?.quality === "auto" || !state ? "auto" : "fixed"}
                options={[["auto","수신 기기 설정"],["fixed","호스트에서 지정"]]} change={next => act("quality", next === "fixed" ? "balanced" : "auto")}/>
              {state && state.quality !== "auto" && <ScrubField label="전송 상한" value={state.quality === "balanced" ? 1 : 0} min={0} max={1} unit=""
                stops={["30 FPS · 5 Mbps","60 FPS · 15 Mbps"]} change={level => act("quality",level === 1 ? "balanced" : "economy")}/>}
            </fieldset>
          </section>
          <section className="consoleSection"><h2>외관</h2><ThemeSetting theme={theme} change={setTheme}/></section>
          {state?.relay && <section className="deskCard hostSettings">
            <div className="deskCardHeading"><Icon name="pulse" /><h2>호스트 중계</h2></div>
            <SlidingToggle label="이 PC에서 영상과 입력 중계" description="원격 기기가 연결할 때 직접 연결과 함께 이 PC의 중계 경로를 시도합니다." checked={Boolean(state.relayEnabled)} disabled={!canControl}
              change={next => act("host-relay", next ? "on" : "off")}/>
            {state.relayEnabled && <>
              <p role="status">{!fresh ? "중계 상태 확인 중" : running ? state.relay.message : "호스트가 중지되어 있습니다."}</p>
              <p>공유기에서 UDP 49240–49247을 이 PC로 전달하고 Windows 방화벽에서 Desklink의 해당 UDP 포트를 허용하세요.</p>
              {state.relay.state === "failed" &&
                <GlassControlButton className="deskButton" disabled={!canControl || !running} onClick={() => act("host-relay", "retry")}>다시 점검</GlassControlButton>}
            </>}
          </section>}

          {state?.access && <section className="deskCard hostSettings">
            <div className="deskCardHeading"><Icon name="shield" /><h2>원격 세션 권한</h2></div>
            <SlidingToggle label="클립보드 동기화 허용" description="다음 세션부터 원격 사용자가 클립보드 텍스트를 읽고 쓸 수 있습니다." checked={state.access.clipboard} disabled={!canControl}
              change={next => act("clipboard-access", next ? "on" : "off")}/>
            <SlidingToggle label="호스트 설정 변경 허용" description="다음 세션부터 전원 명령, 화면 가리기, 가상 모니터 변경을 허용합니다." checked={state.access.hostChanges} disabled={!canControl}
              change={next => act("host-change-access", next ? "on" : "off")}/>
          </section>}
        </div>}
        {page === "diagnostics" && <section className="deskCard hostSingle">
          <div className="deskCardHeading"><Icon name="pulse" /><h2>연결 진단</h2></div>
          <p aria-live="polite">{unreachable ? "로컬 호스트 응답 없음" : state ? "로컬 호스트 응답 정상 · " + serviceState : "로컬 호스트 응답 확인 중"}</p>
          <div className="hostButtonRow">
            <GlassControlButton className="deskButton" onClick={async () => { await refresh(); setChecked(true); }}>다시 확인</GlassControlButton>
            <GlassControlButton className="deskButton" disabled={!canControl} onClick={() => act("logs")}>로그 보기</GlassControlButton>
          </div>
          {checked && <small>마지막 확인 결과가 위에 표시됩니다.</small>}
          {logs && <pre className="hostLogs">{logs.length ? logs.join("\n") : "이 실행의 로그가 없습니다."}</pre>}
        </section>}
        {page === "about" && <section className="deskCard hostSingle">
          <h2>Desklink Windows 호스트{state?.version ? " " + state.version : ""}</h2>
          <div className="hostButtonRow">
            <GlassControlButton className="deskButton primary" disabled={!canControl || !state?.canUpdate || state.updating}
              onClick={() => act("update")}>{state?.updating ? "업데이트 확인 중…" : "업데이트"}</GlassControlButton>
            <a className="deskButton" href={service} target="_blank" rel="noreferrer">내 컴퓨터 열기</a>
            <GlassControlButton className="deskButton hostDanger" disabled={!canControl} onClick={() => void changeService("quit")}>호스트 종료</GlassControlButton></div>
          {state?.updateStatus && <p role="status">{state.updateStatus}</p>}
          {state?.canUpdate && (state.active || state.pending) && <p>업데이트를 승인하면 원격 연결이 종료됩니다.</p>}
        </section>}
      </>}
      {error && <p className="consoleAlert" role="alert">{error}</p>}
    </main>
  </div>;
}
