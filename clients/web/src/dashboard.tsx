import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { cloud, identity, iPadApp, login, onlineApp, service, type Device } from "./cloud";
import { Icon, Logo, ThemeSetting, useTheme } from "./design";
import "./dashboard.css";
import { clientVersionLabel } from "./version";

const navigation = [
  ["devices", "내 컴퓨터", "computer"],
  ["favorites", "즐겨찾기", "star"],
  ["register", "기기 등록", "add"],
  ["settings", "설정", "settings"],
  ["help", "도움말", "help"],
] as const;
type Page = (typeof navigation)[number][0];
const nativeAndroid = navigator.userAgent.includes("DesklinkAndroid/");
const nativeApp = nativeAndroid || iPadApp;
const downloadRoot = !onlineApp ? "https://word.junhyuk.site/desklink/" :
  location.pathname.startsWith("/desklink/") ? "/desklink/" : "/";
const windowsDownload = downloadRoot + "Desklink-Windows.msi";
const androidDownload = downloadRoot + "desklink-downloads/Desklink.apk";

export function Dashboard({ connect, preferences, direct, hidden, status }: {
  connect: (id: string, name: string) => void;
  preferences: ReactNode;
  direct: ReactNode;
  hidden: boolean;
  status: string;
}) {
  const initialLink = useRef(new URLSearchParams(location.hash.slice(1)));
  const [page, setPage] = useState<Page>("devices");
  const [registration, setRegistration] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [address, setAddress] = useState("");
  const [linked, setLinked] = useState(false);
  const [email, setEmail] = useState("");
  const account = useRef("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [phase, setPhase] = useState<"loading" | "online" | "error" | "signed-out">("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const writing = useRef(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState("online");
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
  const navigate = (next: Page) => next === "register" ? openRegister() : setPage(next);
  const link = initialLink.current;
  const pendingLink = onlineApp && link.has("link") && !linked;
  const count = devices.filter(device => device.online).length;
  const title = navigation.find(([id]) => id === page)?.[1];
  const list = devices.filter(device => {
    const os = device.os || "Windows";
    return (page !== "favorites" || device.favorite) &&
      (filter === "all" || device.online === (filter === "online")) &&
      (device.name + " " + os).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
  }).sort((a, b) => (sort === "online" ? Number(b.online) - Number(a.online) : 0) ||
    a.name.localeCompare(b.name, "ko", { numeric: true }));

  return <div ref={shell} className="deskShell" hidden={hidden} data-android={nativeAndroid || undefined}>
    <aside className="deskSidebar">
      <div className="deskBrand"><Logo /> <span>Desklink</span></div>
      <nav aria-label="작업 공간">
        {navigation.map(([id, label, icon]) => <button key={id} aria-current={page === id ? "page" : undefined}
          onClick={() => navigate(id)}><Icon name={icon} />{label}</button>)}
      </nav>
    </aside>
    <main className="deskWorkspace" onTouchStart={event => {
      pullStart.current = window.scrollY === 0 && event.touches.length === 1 ? event.touches[0].clientY : null;
    }} onTouchEnd={event => {
      const start = pullStart.current;
      pullStart.current = null;
      const end = event.changedTouches[0]?.clientY;
      if (onlineApp && start !== null && end !== undefined && window.scrollY === 0 && end - start > 78 && !writing.current)
        void refresh();
    }}>
      <header className="deskTop">
        <div className="deskBrand"><Logo size={32} /><span>Desklink</span></div>
        <div className="deskWelcome">
          <strong>{email ? "안녕하세요, " + email.split("@")[0] + "님" : "Desklink"}</strong>
          <p>등록된 컴퓨터에 원격으로 연결하고 관리하세요.</p>
        </div>
        <div className="deskTopActions">
          <button className="deskIcon" aria-label="화면 설정" onClick={() => setPage("settings")}><Icon name="settings" /></button>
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
          </details> : <button className="deskButton" onClick={signIn} disabled={pending}>Google로 로그인</button>)}
        </div>
      </header>

      {onlineApp && (page === "devices" || page === "favorites") ? <div className="deskColumns">
        <section className="deskInventory" aria-label={title}>
          <div className="deskMobileTitle"><h1>{title}</h1><p>등록한 컴퓨터에 원격으로 연결하세요.</p></div>
          {email && <div className="deskSummary" aria-label="컴퓨터 상태 요약">
            {([["등록된 컴퓨터", devices.length, "total"], ["온라인", count, "online"], ["오프라인", devices.length - count, "offline"]] as const)
              .map(([label, amount, kind]) => <div className="deskMetric" key={kind}>
                <span className={"deskMetricIcon " + kind}>{kind === "total" ? <Icon name="computer" /> : <i />}</span>
                <div><span>{label}</span><strong>{amount}대</strong></div>
              </div>)}
          </div>}
          <div className="deskListHead">
            <div><h1>{title}</h1><p>{page === "favorites" ? "즐겨찾기한 컴퓨터를 모아 봅니다." : "등록한 컴퓨터에 원격으로 연결하세요."}</p></div>
            <button className="deskButton primary" onClick={openRegister}><Icon name="plus" size={18} />컴퓨터 등록</button>
          </div>
          {pendingLink && <div className="deskNotice">
            <h2>이 계정에 PC 추가</h2>
            <p>{link.get("name")}에서 직접 시작한 요청인지 확인하세요.</p>
            <button className="deskButton primary" disabled={!email || pending} onClick={() => act(async () => {
              await cloud("link", { verifier: link.get("link"), name: link.get("name") });
              history.replaceState(null, "", location.pathname + location.search);
              setLinked(true);
              setNotice("등록했습니다. PC 앱에서 온라인 상태를 확인하세요.");
              await refresh();
            })}>이 PC 등록</button>
          </div>}
          {email && <>
            <div className="deskFilters">
              <label className="deskSearch"><Icon name="search" /><input type="search" aria-label="컴퓨터 검색" placeholder="컴퓨터 검색 (이름, OS)" value={search} onChange={event => setSearch(event.target.value)} /></label>
              <select aria-label="상태 필터" value={filter} onChange={event => setFilter(event.target.value)}>
                <option value="all">모든 상태</option><option value="online">온라인</option><option value="offline">오프라인</option>
              </select>
              <select aria-label="정렬" value={sort} onChange={event => setSort(event.target.value)}><option value="online">온라인 우선</option><option value="name">이름순</option></select>
              <button className="deskIcon" aria-label="새로고침" disabled={pending} onClick={() => refresh()}><Icon name="refresh" /></button>
              <button className="deskButton primary deskMobileRegister" onClick={openRegister}><Icon name="plus" size={18} />등록</button>
            </div>
            {list.length > 0 && <div className="deskTable">
              <div className="deskTableHead"><span>컴퓨터</span><span>상태</span><span>운영체제</span><span>작업</span></div>
              {list.map(device => <div className="deskDevice" key={device.id}>
                <div className="deskDeviceName">
                  <span className={"deskDeviceIcon" + (device.online ? " online" : "")}><Icon name="computer" size={24} /></span>
                  <div><strong>{device.name}</strong><small>{device.os || "Windows"}</small>
                    <span className={"deskPresence" + (device.online ? " online" : "")}><i />{device.online ? "온라인" : "오프라인"}</span></div>
                </div>
                <span className={"deskPresence deskDesktopCell" + (device.online ? " online" : "")}><i />{device.online ? "온라인" : "오프라인"}</span>
                <span className="deskDesktopCell deskOS">{device.os || "Windows"}</span>
                <div className="deskDeviceActions">
                  <button className="deskIcon deskStar" aria-label={device.name + " 즐겨찾기"} aria-pressed={Boolean(device.favorite)}
                    disabled={pending || device.favorite === undefined} onClick={() => act(async () => {
                      await cloud("favorite", { device: device.id, favorite: !device.favorite });
                      await refresh();
                    })}><Icon name="star" size={19} /></button>
                  <button className="deskButton primary" disabled={!device.online || pending || phase !== "online"} onClick={() => connect(device.id, device.name)}><Icon name="link" size={17} />연결</button>
                  <details className="deskDeviceMenu">
                    <summary className="deskIcon" aria-label={device.name + " 더보기"}><Icon name="more" /></summary>
                    <div className="deskPopover">
                      <button className="danger" disabled={pending} onClick={() => act(async () => {
                        if (confirm(device.name + "의 계정 등록을 해제할까요?")) {
                          await cloud("forget", { device: device.id });
                          await refresh();
                        }
                      })}>등록 해제</button>
                    </div>
                  </details>
                </div>
              </div>)}
            </div>}
          </>}
          {(phase !== "online" || !list.length) && <div className="deskEmpty">
            <span className="deskDeviceIcon"><Icon name={page === "favorites" ? "star" : "computer"} size={25} /></span>
            <strong>{phase === "loading" ? "컴퓨터 목록을 불러오는 중" :
              phase === "error" ? "컴퓨터 목록을 불러올 수 없습니다" :
              !email ? "Google 계정으로 내 컴퓨터를 찾으세요" :
              page === "favorites" ? "표시할 즐겨찾기가 없습니다" : devices.length ? "조건에 맞는 컴퓨터가 없습니다" : "등록된 컴퓨터가 없습니다"}</strong>
            {phase === "error" && <button className="deskButton" onClick={() => refresh()}>다시 시도</button>}
            {phase === "signed-out" && <><p>Windows 호스트에 등록한 Google 계정을 사용하세요.</p>
              <button className="deskButton deskEmptyRegister" onClick={openRegister}>컴퓨터 등록</button></>}
            {phase === "online" && page === "favorites" && devices.some(device => device.favorite === undefined) &&
              <p>연결된 서버에서 즐겨찾기 동기화를 제공하지 않습니다.</p>}
          </div>}
        </section>
        <aside className="deskRail">
          <section className="deskCard">
            <div className="deskCardHeading"><span className="deskMetricIcon total"><Icon name="bolt" /></span><h2>빠른 작업</h2></div>
            <button className="deskTask" onClick={openRegister}><Icon name="add" /><span><strong>새 컴퓨터 등록</strong><small>원격으로 사용할 컴퓨터를 추가합니다.</small></span><Icon name="next" size={16} /></button>
            <a className="deskTask" href={windowsDownload} download><Icon name="download" /><span><strong>Windows 호스트 다운로드</strong><small>연결할 컴퓨터에 호스트를 설치합니다.</small></span><Icon name="next" size={16} /></a>
            {androidAvailable && <a className="deskTask" href={androidDownload} download><Icon name="phone" /><span><strong>Android 앱 다운로드</strong><small>Android에서 원격으로 연결합니다.</small></span><Icon name="next" size={16} /></a>}
          </section>
          {phase === "online" && <section className="deskCard">
            <div className="deskCardHeading"><span className="deskMetricIcon online"><Icon name="check" /></span><h2>서비스 상태</h2></div>
            <div className="deskHealthy"><Icon name="check" size={18} />기기 목록 서버 응답 정상</div>
          </section>}
        </aside>
      </div> : <section className="deskSimple">
        <h1>{title}</h1>
        {page === "settings" ? <div className="deskCard deskPreferences">
          <ThemeSetting theme={theme} change={setTheme} />
          {preferences}
          {nativeApp && onlineApp && <div className="deskAdvanced">
            <button className="deskButton" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>고급 연결</button>
            {advanced && <form onSubmit={event => {
              event.preventDefault();
              setError("");
              location.assign("desklink-app://direct?address=" + encodeURIComponent(address.trim()));
            }}>
              <label htmlFor="direct-address">호스트 주소</label>
              <input id="direct-address" type="url" inputMode="url" autoComplete="off"
                placeholder="https://호스트:포트" value={address} onChange={event => setAddress(event.target.value)} required />
              <button className="deskButton primary" disabled={!address.trim()}>호스트 열기</button>
            </form>}
          </div>}
          <button className="deskButton deskHelpLink" onClick={() => setPage("help")}>도움말</button>
        </div> : page === "help" ? <div className="deskCard">
          <h2>Windows 호스트에 연결하기</h2>
          <p>{clientVersionLabel}</p>
          <p>연결할 컴퓨터에서 Desklink 호스트를 열고 Google 계정으로 등록하세요. 같은 계정으로 로그인한 뒤 온라인 컴퓨터를 선택하세요.</p>
          <a href={windowsDownload} download>Windows 호스트 다운로드</a>
          {nativeAndroid && <p><a href={service}>브라우저에서 내 컴퓨터 열기</a></p>}
          {androidAvailable && <p><a href={androidDownload} download>Android 앱 다운로드</a></p>}
        </div> : page === "favorites" ? <div className="deskCard"><a href={service}>Google 계정으로 즐겨찾기 보기</a></div>
          : <div className="deskDirect">{direct}<a href={service}>Google 계정으로 내 PC 찾기</a></div>}
      </section>}
      {error && <p className="deskFeedback" role="alert">{error}</p>}
      {notice && <p className="deskFeedback" aria-live="polite">{notice}</p>}
      <p role="status" className={status === "연결 대기" ? "srOnly" : "deskFeedback"}>{status}</p>
    </main>
    <nav className="deskMobileNav" aria-label="모바일 작업 공간">
      {navigation.filter(([id]) => id === "devices" || id === "favorites" || id === "settings")
        .map(([id, label, icon]) => <button key={id} aria-current={page === id ? "page" : undefined}
          onClick={() => navigate(id)}><Icon name={id === "devices" ? "home" : icon} />{label}</button>)}
    </nav>
    {registration && <div className="deskModalBackdrop" onClick={() => setRegistration(false)}>
      <section className="deskModal" role="dialog" aria-modal="true" aria-label="컴퓨터 등록"
        onClick={event => event.stopPropagation()} onKeyDown={event => {
          if (event.key === "Escape") setRegistration(false);
        }}>
        <div className="deskCardHeading"><Logo size={32} /><h2>컴퓨터 등록</h2><button autoFocus className="deskIcon" aria-label="닫기" onClick={() => setRegistration(false)}><Icon name="close" /></button></div>
        <ol><li>연결할 Windows 컴퓨터에 Desklink 호스트를 설치합니다.</li><li>호스트에서 Google 계정을 추가합니다.</li><li>브라우저에서 같은 Google 계정을 선택하고 이 PC 등록을 누릅니다.</li></ol>
        <a className="deskButton primary" href={windowsDownload} download><Icon name="download" size={18} />Windows 호스트 다운로드</a>
      </section>
    </div>}
  </div>;
}
