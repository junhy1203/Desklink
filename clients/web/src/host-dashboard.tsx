import { useCallback, useEffect, useRef, useState } from "react";
import { service } from "./cloud";
import { Icon, Logo, ThemeSetting, useTheme } from "./design";
import "./host-dashboard.css";

const pages = [
  ["home", "홈", "home"],
  ["settings", "호스트 설정", "settings"],
  ["security", "보안 및 접근", "shield"],
  ["startup", "시작 프로그램", "power"],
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
  quality: string;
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
  const [theme, setTheme] = useTheme();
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
    void refresh();
    const timer = window.setInterval(() => { if (!writing.current) void refresh(); }, 900);
    return () => { ++revision.current; window.clearInterval(timer); };
  }, [closed, refresh]);

  async function act(action: string, id = "") {
    if (writing.current) return;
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
  const canControl = !!state && !busy && !unreachable;
  const serviceState = !state ? "확인 중" : !running ? "호스트 중지됨" :
    connected ? "서버 연결됨" : state.accounts.length ? "서버 연결 확인 중" : "계정 등록 대기";
  const setRunning = () => act(running ? "host-pause" : "host-start");

  const accountCard = <section className="deskCard" aria-label="연결 계정">
    <div className="deskCardHeading"><Icon name="shield" /><h2>Google 계정</h2></div>
    {state?.accounts.length ? state.accounts.map(account => <div className="hostAccount" key={account.id}>
      <div className="hostAccountIdentity">
        <span className="deskAvatar">{account.email ? account.email[0].toUpperCase() : "G"}</span>
        <div><strong>{account.email || "Google 계정 등록 중"}</strong>
          <small>{running ? account.status || "서버 연결 대기" : "호스트 중지됨"}</small></div>
      </div>
      {page === "security" && <>
        {account.email && <label className="hostToggle"><span>이 계정은 PC 승인 없이 바로 연결</span>
          <input type="checkbox" checked={account.direct} disabled={!canControl}
            onChange={event => act(event.target.checked ? "enable-direct" : "disable-direct", account.id)} /></label>}
        <button className="deskButton" disabled={!canControl} onClick={() => {
          if (confirm((account.email || "등록 중인 계정") + "을 이 호스트에서 삭제할까요?")) void act("remove", account.id);
        }}>계정 삭제</button>
      </>}
    </div>) : <p>이 컴퓨터에 연결할 Google 계정을 추가하세요.</p>}
    <div className="hostButtonRow">
      <button className="deskButton" disabled={!canControl || !running} onClick={() => act("add")}>Google 계정 추가</button>
      {page !== "security" && count > 0 && <button className="deskButton" onClick={() => setPage("security")}>계정 관리</button>}
    </div>
  </section>;

  const sessionCard = <section className="deskCard hostSession" aria-label="세션 관리" aria-live="polite">
    <div className="deskCardHeading"><Icon name="computer" /><h2>{state?.pending ? "원격 연결 요청" : "원격 세션"}</h2>
      {state?.active && <span className={"hostBadge" + (state.pending ? "" : " active")}>{state.pending ? "승인 대기" : "연결 중"}</span>}</div>
    {state?.pending ? <>
      <p><strong>{state.viewer}</strong>에서 이 PC의 화면 보기와 마우스·키보드 제어를 요청합니다.</p>
      {state.access && <p>세션에 적용되는 권한은 클립보드 {state.access.clipboard ? "허용" : "차단"}, 호스트 설정 변경 {state.access.hostChanges ? "허용" : "차단"}입니다.</p>}
      <div className="hostButtonRow"><button className="deskButton primary" disabled={!canControl} onClick={() => act("allow", state.request)}>허용</button>
        <button className="deskButton" disabled={!canControl} onClick={() => act("deny", state.request)}>거절</button></div>
    </> : state?.active ? <div className="hostSessionRow"><strong>{state.viewer}</strong>
      <button className="deskButton hostDanger" disabled={!canControl} onClick={() => act("stop")}>현재 연결 끊기</button></div>
      : <p>{state ? "활성 원격 세션이 없습니다." : "호스트 상태를 확인하는 중입니다."}</p>}
  </section>;

  const settings = <section className="deskCard hostSettings">
    <div className="deskCardHeading"><Icon name="settings" /><h2>주요 설정</h2></div>
    <label className="hostToggle"><span><strong>원격 연결 허용</strong><small>이 컴퓨터에서 원격 연결 요청을 받습니다.</small></span>
      <input type="checkbox" checked={running} disabled={!canControl} onChange={setRunning} /></label>
    <label className="hostToggle"><span><strong>Windows 시작 시 자동 실행</strong><small>Windows에 로그인하면 Desklink를 트레이에서 시작합니다.</small></span>
      <input type="checkbox" checked={Boolean(state?.startup)} disabled={!canControl}
        onChange={event => act("startup", event.target.checked ? "on" : "off")} /></label>
    <label className="hostToggle"><span><strong>원격 화면 품질</strong><small>다음 연결부터 이 컴퓨터의 전송 상한을 적용합니다.</small></span>
      <select value={state?.quality || "auto"} disabled={!canControl} onChange={event => act("quality", event.target.value)}>
        <option value="auto">클라이언트 설정</option><option value="balanced">균형 · 60 FPS / 15 Mbps</option><option value="economy">절약 · 30 FPS / 5 Mbps</option>
      </select></label>
    <div className="hostToggle"><span><strong>전원 및 절전</strong><small>Windows에서 이 컴퓨터의 절전 시간을 설정하세요.</small></span>
      <button className="deskButton" disabled={!canControl} onClick={() => act("power-settings")}>전원 설정 열기</button></div>
  </section>;

  return <div className="hostShell">
    <aside className="hostSidebar">
      <div className="deskBrand"><Logo /><span>Desklink</span></div>
      <nav aria-label="호스트 설정 메뉴">{pages.map(([id, title, icon]) =>
        <button key={id} aria-current={page === id ? "page" : undefined} onClick={() => setPage(id)}><Icon name={icon} />{title}</button>)}</nav>
    </aside>
    <main className="hostWorkspace">
      <header className="hostTop"><div><h1>{page === "home" ? "호스트" : pages.find(([id]) => id === page)?.[1]}</h1>
        <p>이 컴퓨터의 원격 연결을 설정하고 관리하세요.</p></div>
        {state && !unreachable && <span className={"deskPresence" + (running ? " online" : "")}><i />{running ? "호스트 실행 중" : "호스트 중지됨"}</span>}
      </header>
      {closed ? <p>호스트를 종료했습니다. 이 창을 닫아 주세요.</p> : <>
        {unreachable && <p role="alert" className="deskFeedback">로컬 호스트에 연결할 수 없습니다.</p>}
        {state?.pending && page !== "home" && sessionCard}
        {page === "home" && <div className="hostColumns">
          <div className="hostStack">
            <section className="deskCard hostIdentity">
              <div className="hostMachine"><span className="deskDeviceIcon online"><Icon name="computer" size={26} /></span>
                <div><strong>{state?.name || "내 PC"}</strong><small>{state?.os || "Windows"}</small></div></div>
              <div><span className={"deskPresence" + (connected ? " online" : "")}><i />{serviceState}</span>
                <small>{state ? (count ? "등록된 계정 " + count + "개" : "등록된 계정 없음") : "등록 상태 확인 중"}</small></div>
            </section>
            <div className="hostPrimaryActions">
              <button className="deskButton primary" disabled={!canControl} onClick={setRunning}><Icon name="power" />{running ? "호스트 중지" : "호스트 시작"}</button>
              <button className="deskButton" disabled={!canControl} onClick={() => act("host-restart")}><Icon name="refresh" />호스트 다시 시작</button>
            </div>
            {sessionCard}{settings}
          </div>
          <div className="hostStack">
            {accountCard}
            <section className="deskCard">
              <div className="deskCardHeading"><Icon name="shield" /><h2>보안 및 접근</h2></div>
              <p>등록된 계정별로 연결 승인 방식을 관리합니다.</p>
              <button className="deskButton" onClick={() => setPage("security")}>접근 권한</button>
            </section>
            <section className="deskCard">
              <div className="deskCardHeading"><Icon name="pulse" /><h2>도구</h2></div>
              <div className="hostButtonRow"><button className="deskButton" onClick={() => setPage("diagnostics")}>연결 진단</button>
              <button className="deskButton" onClick={() => { setPage("diagnostics"); void act("logs"); }}>로그 보기</button></div>
            </section>
          </div>
        </div>}
        {page === "settings" && <div className="hostStack hostSingle">{settings}
          <section className="deskCard"><ThemeSetting theme={theme} change={setTheme} /></section></div>}
        {page === "security" && <div className="hostStack hostSingle">
          {accountCard}
          {state?.access && <section className="deskCard hostSettings">
            <div className="deskCardHeading"><Icon name="shield" /><h2>원격 세션 권한</h2></div>
            <label className="hostToggle"><span><strong>클립보드 동기화 허용</strong><small>다음 세션부터 원격 사용자가 클립보드 텍스트를 읽고 쓸 수 있습니다.</small></span>
              <input type="checkbox" checked={state.access.clipboard} disabled={!canControl}
                onChange={event => act("clipboard-access", event.target.checked ? "on" : "off")} /></label>
            <label className="hostToggle"><span><strong>호스트 설정 변경 허용</strong><small>다음 세션부터 전원 명령, 화면 가리기, 가상 모니터 변경을 허용합니다.</small></span>
              <input type="checkbox" checked={state.access.hostChanges} disabled={!canControl}
                onChange={event => act("host-change-access", event.target.checked ? "on" : "off")} /></label>
          </section>}
        </div>}
        {page === "startup" && <div className="deskCard hostSingle">
          <label className="hostToggle"><span>Windows 시작 시 자동 실행</span><input type="checkbox" checked={Boolean(state?.startup)}
            disabled={!canControl} onChange={event => act("startup", event.target.checked ? "on" : "off")} /></label>
        </div>}
        {page === "diagnostics" && <section className="deskCard hostSingle">
          <div className="deskCardHeading"><Icon name="pulse" /><h2>연결 진단</h2></div>
          <p aria-live="polite">{unreachable ? "로컬 호스트 응답 없음" : state ? "로컬 호스트 응답 정상 · " + serviceState : "로컬 호스트 응답 확인 중"}</p>
          <div className="hostButtonRow">
            <button className="deskButton" onClick={async () => { await refresh(); setChecked(true); }}>다시 확인</button>
            <button className="deskButton" disabled={!canControl} onClick={() => act("logs")}>로그 보기</button>
          </div>
          {checked && <small>마지막 확인 결과가 위에 표시됩니다.</small>}
          {logs && <pre className="hostLogs">{logs.length ? logs.join("\n") : "이 실행의 로그가 없습니다."}</pre>}
        </section>}
        {page === "about" && <section className="deskCard hostSingle">
          <h2>Desklink Windows 호스트{state?.version ? " " + state.version : ""}</h2>
          <div className="hostButtonRow">
            <button className="deskButton primary" disabled={!canControl || !state?.canUpdate || state.updating}
              onClick={() => act("update")}>{state?.updating ? "업데이트 확인 중…" : "업데이트"}</button>
            <a className="deskButton" href={service} target="_blank" rel="noreferrer">내 컴퓨터 열기</a>
            <button className="deskButton hostDanger" disabled={!canControl} onClick={() => act("quit")}>호스트 종료</button></div>
          {state?.updateStatus && <p role="status">{state.updateStatus}</p>}
          {state?.canUpdate && (state.active || state.pending) && <p>업데이트를 승인하면 원격 연결이 종료됩니다.</p>}
        </section>}
      </>}
      {error && <p className="deskFeedback" role="alert">{error}</p>}
    </main>
  </div>;
}
