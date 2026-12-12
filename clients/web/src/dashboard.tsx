import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { GlassControlButton } from "./glass-control-button";
import { cloud, deskLoginFailed, identity, iPadApp, login, logout, onlineApp, remoteLoginFailed, service, type Device } from "./cloud";
import { AppIcon, Icon, ThemeSetting, useTheme } from "./design";
import { ViewerDock } from "./workbench";
import { ViewerInformation } from "./viewer-information";
import { useOpticalControls } from "./glass";
import { useSlidingPages } from "./session-drawer";
import { GlassButton } from "./components/liquid-glass/glass-button";
import { GlassLayer } from "./components/liquid-glass/glass-layer";
import { GlassPopover, GlassPopoverContent, GlassPopoverTitle, GlassPopoverTrigger } from "./components/liquid-glass/glass-popover";
import "./viewer-home.css";
const DeviceMenu = lazy(() => import("./device-menu"));

const navigation = [
  ["devices", "내 컴퓨터", "computer"],
  ["settings", "설정", "settings"],
  ["help", "정보", "help"],
] as const;
type Page = (typeof navigation)[number][0];
const nativeAndroid = navigator.userAgent.includes("DesklinkAndroid/");
const nativeApp = nativeAndroid || iPadApp;
const downloadRoot = !onlineApp ? "https://word.junhyuk.site/desklink/" :
  location.pathname.startsWith("/remote/") ? "/remote/" :
  location.pathname.startsWith("/desklink/") ? "/desklink/" : "/";
const windowsDownload = downloadRoot + "Desklink-Windows.msi";

const accountAPI = { identity, login, logout, request: cloud };
export type DashboardAccount = typeof accountAPI;

export function Dashboard({ connect, direct, hidden, previewAccount }: {
  connect: (id: string, name: string) => void;
  direct: ReactNode;
  hidden: boolean;
  previewAccount?: DashboardAccount;
}) {
  const accountApp = onlineApp || Boolean(previewAccount);
  const api = previewAccount ?? accountAPI;
  const opticalControls = useOpticalControls();
  const initialLink = useRef(new URLSearchParams(location.hash.slice(1)));
  const pages = useSlidingPages<Page>(accountApp && !hidden, "devices", navigation, "viewerPage", "window");
  const page = pages.page;
  const [registration, setRegistration] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [advanced, setAdvanced] = useState(false);
  useEffect(() => { if (registration || advanced) dialog.current?.showModal(); }, [registration, advanced, hidden]);
  const closeDialog = () => { setRegistration(false); setAdvanced(false); };
  const [address, setAddress] = useState("");
  const [linked, setLinked] = useState(false);
  const [email, setEmail] = useState("");
  const account = useRef("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [phase, setPhase] = useState<"loading" | "online" | "error" | "signed-out">("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState(remoteLoginFailed || deskLoginFailed ? "Google 로그인을 완료하지 못했습니다." : "");
  const [pending, setPending] = useState(false);
  const writing = useRef(false);
  const [theme, setTheme] = useTheme();
  const active = useRef(false);
  const generation = useRef(0);
  const pullStart = useRef<number | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (hidden) return;
    const closeOtherMenus = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      shell.current?.querySelectorAll<HTMLDetailsElement>(".deskDeviceMenu[open]")
        .forEach(menu => { if (!menu.contains(target)) menu.open = false; });
    };
    const closeWithEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !(event.target instanceof Element)) return;
      const menu = event.target.closest<HTMLDetailsElement>(".deskDeviceMenu[open]");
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
  }, [hidden]);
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
      else if (page !== "devices") pages.select("devices");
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
    let identityVerified = false;
    try {
      const who = await api.identity();
      if (!current()) return;
      identityVerified = true;
      if ((who || "") !== account.current) {
        account.current = who || "";
        setEmail(account.current);
        setDevices([]);
        if (who) setPhase("loading");
      }
      if (!who) {
        closeDialog();
        setPhase("signed-out");
        return;
      }
      const data = await api.request("list");
      if (!current()) return;
      setDevices(data.devices);
      setPhase("online");
    } catch {
      if (current()) {
        if (!identityVerified) {
          account.current = "";
          setEmail("");
          setDevices([]);
          closeDialog();
        }
        setPhase("error");
      }
    }
  }, [api]);
  useEffect(() => {
    if (!accountApp || hidden) return;
    active.current = true;
    const run = () => {
      if (!document.hidden && !writing.current) void refresh();
    };
    run();
    const id = window.setInterval(run, 6000);
    document.addEventListener("visibilitychange", run);
    return () => {
      active.current = false;
      ++generation.current;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", run);
    };
  }, [accountApp, hidden, refresh]);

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
    void act(async () => {
      await api.login();
      await refresh();
    });
  }

  function signOut() {
    setProfileOpen(false);
    void act(async () => {
      await api.logout();
      account.current = "";
      setEmail("");
      setDevices([]);
      pages.select("devices", false);
      setPhase("signed-out");
    });
  }

  // Keep account state for the return trip, but release offscreen glass layers.
  if (hidden) return null;
  const openRegister = () => { setRegistration(true); setNotice(""); };
  const link = initialLink.current;
  const pendingLink = accountApp && link.has("link") && !linked;
  const heading = (key: Page) => <h1 className="viewerPageHeading">{navigation.find(([id]) => id === key)?.[1]}</h1>;
  const list = devices.slice().sort((a, b) => Number(b.online) - Number(a.online) ||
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
    } catch { setError("HTTPS 호스트 주소가 필요합니다. 로컬 호스트에는 HTTP를 사용할 수 있습니다."); }
  }}><label htmlFor="direct-address">호스트 주소</label><input id="direct-address" type="url" inputMode="url"
    autoComplete="off" placeholder="https://호스트:포트" value={address} onChange={e => setAddress(e.target.value)} required/>
    <GlassControlButton type="submit" className="deskButton primary" disabled={!address.trim()}>호스트 열기</GlassControlButton></form>;
  if (accountApp && !email) return <main className="viewerLogin" hidden={hidden}>
    <div className="viewerLoginContent">
      <AppIcon size={86}/>
      <h1>Desklink</h1>
      <GlassControlButton material="clear" className="deskButton viewerGoogleLogin" disabled={pending || phase === "loading"} onClick={signIn}>
        Google로 로그인
      </GlassControlButton>
      {(error || notice || phase === "error") && <p className="viewerLoginFeedback" role="alert">{error || notice || "로그인 상태를 확인할 수 없습니다."}</p>}
    </div>
  </main>;

  return <div ref={shell} className={accountApp ? "appShell viewerHome" : "appShell localViewer"} hidden={hidden}>
    {accountApp && <ViewerDock pages={navigation} current={page} choose={pages.select} label="작업 공간" account={
          <GlassPopover open={profileOpen} onOpenChange={setProfileOpen} tempo="quick">
            <GlassPopoverTrigger aria-label="계정 프로필" className="viewerAccountButton">
              <span className="viewerAccountLabel"><Icon name="person" size={24}/><span>계정</span></span>
            </GlassPopoverTrigger>
            <GlassPopoverContent over="edge" side="top" align="end" sideOffset={12} className="viewerActionPopover">
              <GlassPopoverTitle className="deskMobileEmail">{email}</GlassPopoverTitle>
              <GlassControlButton className="viewerLogout" onClick={signOut} disabled={pending}>로그아웃</GlassControlButton>
            </GlassPopoverContent>
          </GlassPopover>}/>}
    <main className="libraryWorkspace" onTouchStart={event => {
      pullStart.current = window.scrollY === 0 && event.touches.length === 1 ? event.touches[0].clientY : null;
    }} onTouchEnd={event => {
      const start = pullStart.current; pullStart.current = null;
      if (accountApp && page === "devices" && start !== null && window.scrollY === 0 && event.changedTouches[0]?.clientY - start > 78 && !writing.current) void refresh();
    }}>
      {accountApp && (error && !advanced && !registration || notice) && <div className="viewerFeedback">
        {error && !advanced && !registration && <p className="deskFeedback" role="alert">{error}</p>}
        {notice && <p className="deskFeedback" aria-live="polite">{notice}</p>}
      </div>}
      <div className="viewerPages" ref={pages.body}>
      {accountApp && <div className="viewerPageIcon"><AppIcon size={30}/></div>}
      {accountApp && pages.shows("devices") && <div key="devices" {...pages.pageProps("devices")}>
          <div className="pageHeading viewerDeviceHeading">{heading("devices")}<div className="viewerHeadingActions">
            <GlassControlButton className="deskIcon viewerGlassAction viewerGlassIcon" aria-label="새로고침" title="새로고침"
              disabled={pending} onClick={event => {
                if (matchMedia("(prefers-reduced-motion: no-preference)").matches) {
                  event.currentTarget.querySelector("svg")?.animate([{ rotate: "0turn" }, { rotate: "1turn" }], {
                    duration: 480, easing: "ease-in-out",
                  });
                }
                void refresh();
              }}><Icon name="refresh" size={17}/></GlassControlButton>
            <GlassControlButton className="deskButton viewerGlassAction" onClick={() => setAdvanced(true)}>
              <Icon name="link" size={16}/>주소로 직접 연결
            </GlassControlButton>
            <GlassControlButton className="deskButton viewerGlassAction" onClick={openRegister}>
              <Icon name="plus" size={16}/>기기 등록
            </GlassControlButton>
          </div></div>
          {pendingLink && <div className="linkRequest">
            <Icon name="shield"/><div><strong>이 계정에 PC 추가</strong><p>등록 요청 기기 · {link.get("name")}</p></div>
            <GlassControlButton className="deskButton primary" disabled={!email || pending} onClick={() => act(async () => {
              await api.request("link", { verifier: link.get("link"), name: link.get("name") });
              history.replaceState(null, "", location.pathname + location.search);
              setLinked(true);
              setNotice("PC 등록이 완료되었습니다.");
              await refresh();
            })}>이 PC 등록</GlassControlButton>
          </div>}
          {phase === "error" && <p className="viewerFeedback" role="alert">컴퓨터 목록을 불러올 수 없습니다. <GlassControlButton onClick={() => refresh()}>다시 시도</GlassControlButton></p>}
          <div className="deviceBrowser">
            <section className="deviceIndex" aria-label="등록한 기기">
              {list.map(device => {
                const forget = <GlassControlButton type="button" className="deskButton hostDanger" disabled={pending} onClick={() => act(async () => {
                  if (confirm(`등록 해제 · ${device.name}`)) { await api.request("forget", {device:device.id}); await refresh(); }
                })}>등록 해제</GlassControlButton>;
                const menu = <details className="deskDeviceMenu">
                  <summary className="viewerGlassAction viewerGlassIcon viewerDeviceMore" aria-label={device.name + " 더보기"}><Icon name="more" size={17}/></summary>
                  <div className="deskPopover">{forget}</div>
                </details>;
                return <article key={device.id} className="deviceRow" aria-label={device.name} data-glass-host="">
                {opticalControls && <GlassLayer material="tinted" swell={false}/>}
                <span className="deviceGlyph"><Icon name="computer" size={21}/></span>
                <div className="deviceSummary"><h2><span>{device.name}</span><i className={"statusDot" + (device.online ? " on" : "")} aria-hidden="true"/></h2>
                  <span className="srOnly">{device.online ? "온라인" : "오프라인"}</span>
                  <p className="viewerDeviceMeta"><span>{device.os || "Windows"}</span>
                  {device.online && !device.allowKeyless && <span>호스트 업데이트 필요</span>}</p></div>
                <div className="deviceActions">
                  <GlassControlButton className="deskButton viewerGlassAction viewerConnect"
                    disabled={!device.online || !device.allowKeyless || pending || phase !== "online"}
                    onClick={() => connect(device.id, device.name)}>연결</GlassControlButton>
                  {opticalControls ? <Suspense fallback={menu}><DeviceMenu device={device.name}>{forget}</DeviceMenu></Suspense> : menu}
                </div>
              </article>; })}
              {!list.length && <p className="indexEmpty">{phase === "loading" ? "기기를 불러오는 중…" : "등록된 기기가 없습니다."}</p>}
            </section>
          </div>
      </div>}
      {accountApp && pages.shows("settings") && <div key="settings" {...pages.pageProps("settings")}>
        <div className="pageHeading">{heading("settings")}</div>
        <section className="viewerAppearance">
          <ThemeSetting theme={theme} change={setTheme}/>
        </section>
      </div>}
      {accountApp && pages.shows("help") && <div key="help" {...pages.pageProps("help")}>
        <div className="pageHeading">{heading("help")}</div>
        <ViewerInformation/>
      </div>}
      {!accountApp && <div className="pairingScene"><div className="sceneCopy">{direct}<div className="sceneLinks"><a href={service}>Desklink 로그인</a><GlassControlButton onClick={openRegister}>기기 등록</GlassControlButton></div></div></div>}
      </div>
      {!accountApp && error && !advanced && !registration && <p className="deskFeedback" role="alert">{error}</p>}
    </main>
    {(registration || advanced) && <dialog ref={dialog} className="deskModal" aria-label={advanced ? "직접 연결" : "컴퓨터 등록"}
      onCancel={closeDialog} onClose={closeDialog}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) closeDialog();
      }}>
        <div className="deskCardHeading"><h2>{advanced ? "직접 연결" : "컴퓨터 등록"}</h2><GlassControlButton autoFocus className="deskIcon" aria-label="닫기" onClick={closeDialog}><Icon name="close" /></GlassControlButton></div>
        {advanced ? addressForm : <>
        <ol><li>연결할 Windows 컴퓨터에 Desklink 호스트를 설치합니다.</li><li>호스트에서 Google 계정을 추가합니다.</li><li>브라우저에서 같은 Google 계정을 선택하고 이 PC 등록을 누릅니다.</li></ol>
        <GlassButton asChild material="tinted" iconPosition="start" icon={<Icon name="download" size={18}/>}>
          <a className="deskButton glassControlButton" href={windowsDownload} download>Windows 호스트 다운로드</a>
        </GlassButton></>}
      {error && <p role="alert">{error}</p>}
    </dialog>}
  </div>;
}
