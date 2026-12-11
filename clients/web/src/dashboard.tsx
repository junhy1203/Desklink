import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { cloud, deskLoginFailed, identity, iPadApp, login, onlineApp, remoteLoginFailed, service, type Device } from "./cloud";
import { Icon, Logo, ThemeSetting, useTheme } from "./design";
import { AppBar, SettingsBook } from "./workbench";
import { clientVersionLabel } from "./version";
import { useOpticalControls } from "./glass";
const DeviceMenu = lazy(() => import("./device-menu"));

const navigation = [
  ["devices", "내 컴퓨터", "computer"],
  ["settings", "설정", "settings"],
  ["help", "도움말", "help"],
] as const;
type Page = (typeof navigation)[number][0];
const nativeAndroid = navigator.userAgent.includes("DesklinkAndroid/");
const nativeApp = nativeAndroid || iPadApp;
const downloadRoot = !onlineApp ? "https://word.junhyuk.site/desklink/" :
  location.pathname.startsWith("/remote/") ? "/remote/" :
  location.pathname.startsWith("/desklink/") ? "/desklink/" : "/";
const windowsDownload = downloadRoot + "Desklink-Windows.msi";
const androidDownload = downloadRoot + "desklink-downloads/Desklink.apk";

export function Dashboard({ connect, quality, input, direct, hidden, status, retry }: {
  connect: (id: string, name: string) => void;
  quality: ReactNode;
  input: ReactNode;
  direct: ReactNode;
  hidden: boolean;
  status: string;
  retry?: () => void;
}) {
  const opticalMenus = useOpticalControls();
  const initialLink = useRef(new URLSearchParams(location.hash.slice(1)));
  const [page, setPage] = useState<Page>("devices");
  const [registration, setRegistration] = useState(false);
  const [query, setQuery] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const [advanced, setAdvanced] = useState(false);
  useEffect(() => { if (registration || advanced) dialog.current?.showModal(); }, [registration, advanced]);
  const closeDialog = () => { setRegistration(false); setAdvanced(false); };
  const [address, setAddress] = useState("");
  const [linked, setLinked] = useState(false);
  const [email, setEmail] = useState("");
  const account = useRef("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [phase, setPhase] = useState<"loading" | "online" | "error" | "signed-out">("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState(remoteLoginFailed || deskLoginFailed ? "Google 로그인을 완료하지 못했습니다. 다시 시도하세요." : "");
  const [pending, setPending] = useState(false);
  const writing = useRef(false);
  const [theme, setTheme] = useTheme();
  const active = useRef(false);
  const generation = useRef(0);
  const pullStart = useRef<number | null>(null);
  const [androidAvailable, setAndroidAvailable] = useState(false);
  const profile = useRef<HTMLDetailsElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const closeOtherMenus = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      shell.current?.querySelectorAll<HTMLDetailsElement>(".deskProfile[open], .deskDeviceMenu[open]")
        .forEach(menu => { if (!menu.contains(target)) menu.open = false; });
    };
    const closeWithEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !(event.target instanceof Element)) return;
      const menu = event.target.closest<HTMLDetailsElement>(".deskProfile[open], .deskDeviceMenu[open]");
      if (!menu) return;
      menu.open = false;
      menu.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", closeOtherMenus);
    document.addEventListener("keydown", closeWithEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOtherMenus);
      document.removeEventListener("keydown", closeWithEscape);
    };
  }, []);
  useEffect(() => {
    if (!nativeApp) return;
    const showError = (event: Event) => {
      setError((event as CustomEvent<string>).detail);
    };
    const restoreAddress = (event: Event) => setAddress((event as CustomEvent<string>).detail);
    const handleBack = (event: Event) => {
      if (hidden) return;
      if (registration) setRegistration(false);
      else if (advanced) setAdvanced(false);
      else if (page !== "devices") setPage("devices");
      else return;
      event.preventDefault();
    };
    window.addEventListener("desklink:feedback", showError);
    window.addEventListener("desklink:host-address", restoreAddress);
    window.addEventListener("desklink:back", handleBack);
    return () => {
      window.removeEventListener("desklink:feedback", showError);
      window.removeEventListener("desklink:host-address", restoreAddress);
      window.removeEventListener("desklink:back", handleBack);
    };
  }, [advanced, hidden, page, registration]);

  const refresh = useCallback(async () => {
    const revision = ++generation.current;
    const current = () => active.current && revision === generation.current;
    try {
      const who = await identity();
      if (!current()) return;
      if ((who || "") !== account.current) {
        account.current = who || "";
        setEmail(account.current);
        setDevices([]);
      }
      if (!who) {
        setPhase("signed-out");
        return;
      }
      const data = await cloud("list");
      if (!current()) return;
      setDevices(data.devices);
      setPhase("online");
    } catch {
      if (current()) setPhase("error");
    }
  }, []);
  useEffect(() => {
    if (!onlineApp) return;
    active.current = true;
    const run = () => {
      if (!document.hidden && !writing.current) void refresh();
    };
    run();
    const id = window.setInterval(run, 6000);
    document.addEventListener("visibilitychange", run);
    const probe = new AbortController();
    fetch(androidDownload, { method: "HEAD", signal: probe.signal }).then(response => {
      if (active.current && response.ok && /android\.package|octet-stream/i.test(response.headers.get("content-type") || ""))
        setAndroidAvailable(true);
    }).catch(() => {});
    return () => {
      active.current = false;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", run);
      probe.abort();
    };
  }, [refresh]);

  async function act(fn: () => Promise<void>) {
    if (writing.current) return;
    writing.current = true;
    ++generation.current;
    setPending(true);
    setError("");
    setNotice("");
    try { await fn(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { writing.current = false; setPending(false); }
  }

  function signIn() {
    if (profile.current) profile.current.open = false;
    void act(async () => {
      await login(Boolean(email));
      await refresh();
    });
  }

  const openRegister = () => { setRegistration(true); setNotice(""); };
  const navigate = (next: Page) => setPage(next);
  const link = initialLink.current;
  const pendingLink = onlineApp && link.has("link") && !linked;
  const search = query.trim().toLocaleLowerCase();
  const title = navigation.find(([id]) => id === page)?.[1];
  const list = devices.filter(device => (device.name + " " + (device.os || "Windows")).toLocaleLowerCase().includes(search)).sort((a, b) => Number(b.online) - Number(a.online) ||
    a.name.localeCompare(b.name, "ko", { numeric: true }));

  const addressForm = <form className="addressForm" onSubmit={event => {
    event.preventDefault();
    setError("");
    if (nativeApp) { location.assign("desklink-app://direct?address=" + encodeURIComponent(address.trim())); return; }
    try {
      const url = new URL(address.trim());
      const loopback = ["localhost","127.0.0.1","[::1]"].includes(url.hostname);
      if (url.username || url.password || !(url.protocol === "https:" || (loopback && url.protocol === "http:"))) throw Error();
      location.assign(url.origin + "/");
    } catch { setError("HTTPS 호스트 주소를 입력하세요. 이 기기의 로컬 호스트는 HTTP도 사용할 수 있습니다."); }
  }}><label htmlFor="direct-address">호스트 주소</label><input id="direct-address" type="url" inputMode="url"
    autoComplete="off" placeholder="https://호스트:포트" value={address} onChange={e => setAddress(e.target.value)} required/>
    <button className="deskButton primary" disabled={!address.trim()}>호스트 열기</button></form>;
  return <div ref={shell} className="appShell" hidden={hidden}>
    <AppBar pages={navigation} current={page} choose={navigate} label="작업 공간" account={<>
          {onlineApp && (email ? <details ref={profile} className="deskProfile">
            <summary aria-label="계정 프로필">
              <span className="deskAvatar">{email[0].toUpperCase()}</span>
              <span className="deskEmail">{email}</span><Icon name="down" size={16} />
            </summary>
            <div className="deskPopover">
              <small className="deskMobileEmail">{email}</small>
              <a href="https://myaccount.google.com/" target="_blank" rel="noreferrer">Google 계정 관리</a>
              <button onClick={signIn} disabled={pending}>Google 계정 전환</button>
            </div>
          </details> : page !== "devices" && <button className="deskButton" onClick={signIn} disabled={pending}>Google로 로그인</button>)}
    </>}/>
    <main className="libraryWorkspace" onTouchStart={event => {
      pullStart.current = window.scrollY === 0 && event.touches.length === 1 ? event.touches[0].clientY : null;
    }} onTouchEnd={event => {
      const start = pullStart.current; pullStart.current = null;
      if (onlineApp && page === "devices" && start !== null && window.scrollY === 0 && event.changedTouches[0]?.clientY - start > 78 && !writing.current) void refresh();
    }}>
      {page === "devices" && onlineApp ? <>
        {pendingLink && <div className="linkRequest">
            <Icon name="shield"/><div><strong>이 계정에 PC 추가</strong><p>{link.get("name")}에서 직접 시작한 요청인지 확인하세요.</p></div>
            <button className="deskButton primary" disabled={!email || pending} onClick={() => act(async () => {
              await cloud("link", { verifier: link.get("link"), name: link.get("name") });
              history.replaceState(null, "", location.pathname + location.search);
              setLinked(true);
              setNotice("등록했습니다. PC 앱에서 온라인 상태를 확인하세요.");
              await refresh();
            })}>이 PC 등록</button>
          </div>}
        {email ? <>
          <div className="pageHeading"><h1>{title}</h1><button className="deskButton" onClick={openRegister}><Icon name="plus" size={16}/>기기 등록</button></div>
          <div className="deviceBrowser">
            <section className="deviceIndex" aria-label="등록한 기기">
              <div className="indexTools"><label className="deskSearch"><Icon name="search" size={17}/>
                <input type="search" aria-label="기기 검색" placeholder="기기 검색" value={query} onChange={e => setQuery(e.target.value)}/></label>
                <button className="deskIcon" aria-label="새로고침" disabled={pending} onClick={() => refresh()}><Icon name="refresh" size={17}/></button></div>
              {list.map(device => {
                const forget = <button type="button" className="deskButton hostDanger" disabled={pending} onClick={() => act(async () => {
                  if (confirm(device.name + "의 계정 등록을 해제할까요?")) { await cloud("forget", {device:device.id}); await refresh(); }
                })}>등록 해제</button>;
                const menu = <details className="deskDeviceMenu">
                  <summary className="deskIcon" aria-label={device.name + " 더보기"}><Icon name="more" size={17}/></summary>
                  <div className="deskPopover">{forget}</div>
                </details>;
                return <article key={device.id} className="deviceRow" aria-label={device.name}>
                <span className="deviceGlyph"><Icon name="computer" size={21}/></span>
                <div className="deviceSummary"><h2>{device.name}</h2><p>{device.os || "Windows"}
                  {device.online && !device.allowKeyless && <> · 호스트 업데이트 필요</>}</p></div>
                <span className="devicePresence"><i className={"statusDot" + (device.online ? " on" : "")}/>{device.online ? "온라인" : "오프라인"}</span>
                <div className="deviceActions">
                  <button className="deskButton" disabled={!device.online || !device.allowKeyless || pending || phase !== "online"}
                    onClick={() => connect(device.id, device.name)}>연결</button>
                  {opticalMenus ? <Suspense fallback={menu}><DeviceMenu device={device.name}>{forget}</DeviceMenu></Suspense> : menu}
                </div>
              </article>; })}
              {!list.length && <p className="indexEmpty">{query ? "검색 결과가 없습니다." : phase === "loading" ? "기기를 불러오는 중…" : "등록된 기기가 없습니다."}
                {query && <button onClick={() => setQuery("")}>검색 지우기</button>}</p>}
              <button className="directLink" onClick={() => setAdvanced(true)}><Icon name="link" size={17}/>주소로 직접 연결<Icon name="next" size={13}/></button>
            </section>
          </div>
        </> : <section className="pairingScene">
          <div className="sceneCopy"><Logo size={45}/><h1>내 컴퓨터에 연결</h1>
            <p>Windows 호스트에 등록한 Google 계정으로 로그인하세요.</p>
            <button className="deskButton primary" onClick={signIn} disabled={pending}>Google로 로그인<Icon name="next" size={16}/></button>
            <div className="sceneLinks"><button onClick={openRegister}>기기 등록</button><button onClick={() => setAdvanced(true)}>주소로 직접 연결</button></div></div>
        </section>}
        {phase === "error" && <p className="feedback" role="alert">컴퓨터 목록을 불러올 수 없습니다. <button onClick={() => refresh()}>다시 시도</button></p>}
      </> : page === "settings" ? <>
        <div className="pageHeading"><h1>설정</h1></div>
        <SettingsBook groups={[
          {id:"display",name:"디스플레이 및 영상",icon:"computer",content:quality},
          {id:"input",name:"입력",icon:"pointer",content:input},
          {id:"appearance",name:"외관",icon:"sun",content:<ThemeSetting theme={theme} change={setTheme}/>},
          ...(onlineApp ? [{id:"network",name:"직접 연결",icon:"link" as const,content:addressForm}] : [])
        ]}/>
      </> : page === "help" ? <section className="supportPage">
        <div className="pageHeading"><h1>도움말</h1><small>{clientVersionLabel}</small></div>
        <div className="guide"><div><h2>Windows 호스트에 연결하기</h2>
          <ol><li>연결할 컴퓨터에 Desklink 호스트를 설치합니다.</li><li>호스트에서 Google 계정을 추가하고 이 PC를 등록합니다.</li><li>같은 계정의 내 컴퓨터 목록에서 연결을 선택합니다.</li></ol>
          <a className="deskButton" href={windowsDownload} download><Icon name="download" size={16}/>Windows 호스트 다운로드</a>
          {nativeAndroid && <p><a href={service}>브라우저에서 내 컴퓨터 열기</a></p>}
          {androidAvailable && <p><a href={androidDownload} download>Android 앱 다운로드</a></p>}</div></div>
      </section> : <div className="pairingScene"><div className="sceneCopy">{direct}<div className="sceneLinks"><a href={service}>내 PC 찾기</a><button onClick={openRegister}>기기 등록</button></div></div></div>}
      {error && !advanced && !registration && <p className="deskFeedback" role="alert">{error}</p>}
      {notice && <p className="deskFeedback" aria-live="polite">{notice}</p>}
      <div className={status === "연결 대기" ? "srOnly" : "deskFeedback sessionResult"}>
        <p role="status">{status}</p>
        {retry && <button className="deskButton" onClick={retry}>다시 연결</button>}
      </div>
    </main>
    {(registration || advanced) && <dialog ref={dialog} className="deskModal" aria-label={advanced ? "직접 연결" : "컴퓨터 등록"}
      onCancel={closeDialog} onClose={closeDialog}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) closeDialog();
      }}>
        <div className="deskCardHeading"><h2>{advanced ? "직접 연결" : "컴퓨터 등록"}</h2><button autoFocus className="deskIcon" aria-label="닫기" onClick={closeDialog}><Icon name="close" /></button></div>
        {advanced ? addressForm : <>
        <ol><li>연결할 Windows 컴퓨터에 Desklink 호스트를 설치합니다.</li><li>호스트에서 Google 계정을 추가합니다.</li><li>브라우저에서 같은 Google 계정을 선택하고 이 PC 등록을 누릅니다.</li></ol>
        <a className="deskButton primary" href={windowsDownload} download><Icon name="download" size={18} />Windows 호스트 다운로드</a></>}
      {error && <p role="alert">{error}</p>}
    </dialog>}
  </div>;
}
