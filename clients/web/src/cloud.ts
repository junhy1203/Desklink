const deskOrigin = location.origin === "https://desk.junhyuk.site";
const remotePath = location.origin === "https://word.junhyuk.site" &&
  location.pathname.startsWith("/remote/") ? "/remote" : "";
export const iPadApp = navigator.userAgent.includes("DesklinkiPad/");
export const iPadViewer = iPadApp || navigator.platform === "iPad" ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const androidApp = deskOrigin && navigator.userAgent.includes("DesklinkAndroid/");
const deskNativeOAuth = navigator.userAgent.includes("DesklinkOAuth/2");
export const onlineApp = deskOrigin || !!remotePath || location.pathname.startsWith("/desklink/");
export const service = remotePath ? remotePath + "/" : "https://desk.junhyuk.site/";
let csrf = "";
const proofKey = "desklink.login.verifier";
const returnKey = "desklink.login.link";
const stateKey = "desklink.login.android-state";
const remoteReturnKey = "desklink.remote.login.link";
const remoteLoginResult = remotePath && new URLSearchParams(location.search).get("login");
export const remoteLoginFailed = remoteLoginResult === "failed";
const deskLoginResult = deskOrigin && new URLSearchParams(location.search).get("login");
export const deskLoginFailed = deskLoginResult === "failed";
if (remoteLoginResult === "success" || remoteLoginResult === "failed") {
  const fragment = sessionStorage.getItem(remoteReturnKey) || "";
  sessionStorage.removeItem(remoteReturnKey);
  history.replaceState(null, "", location.pathname + (fragment.startsWith("#link=") ? fragment : ""));
}
function readCallback() {
  if (!deskOrigin) return;
  const url = new URL(location.href);
  const code = url.searchParams.get("code");
  if (code === null && deskLoginResult !== "failed" && deskLoginResult !== "required") return;
  const verifier = sessionStorage.getItem(proofKey);
  const fragment = sessionStorage.getItem(returnKey) || "";
  const expectedState = sessionStorage.getItem(stateKey);
  sessionStorage.removeItem(proofKey);
  sessionStorage.removeItem(returnKey);
  sessionStorage.removeItem(stateKey);
  history.replaceState(null, "", location.pathname + (fragment.startsWith("#link=") ? fragment : ""));
  if (code === null) return;
  return {code, verifier: androidApp && (!expectedState || url.searchParams.get("state") !== expectedState) ? null : verifier};
}
let callback = readCallback();
let exchanging: Promise<void> | undefined;
export async function identity() {
  if (callback) {
    const data = callback;
    callback = undefined;
    exchanging = (async () => {
      if (!data.verifier) throw Error("로그인을 시작한 탭에서 다시 시도하세요.");
      const result = await fetch("/api/desk-auth/exchange", {
        method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(data),
      });
      if (!result.ok) throw Error("로그인 요청이 만료됐습니다. 다시 로그인하세요.");
    })().finally(() => { exchanging = undefined; });
  }
  await exchanging;
  const res = await fetch(deskOrigin ? "/api/desk-auth/session" : remotePath + "/api/auth/session", { cache: "no-store" });
  if (!res.ok) throw Error("로그인 서버에 연결할 수 없습니다.");
  const data = await res.json();
  csrf = data.csrf || "";
  return data.user?.email as string | undefined;
}

export async function login(switchAccount = false) {
  if (remotePath) {
    sessionStorage.setItem(remoteReturnKey, location.hash.startsWith("#link=") ? location.hash : "");
    location.assign(remotePath + "/api/auth/start?signup=1&mode=desk-remote" + (switchAccount ? "&desk_switch=1" : ""));
    return;
  }
  if (deskOrigin) {
    const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
    const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    sessionStorage.setItem(proofKey, verifier);
    sessionStorage.setItem(returnKey, location.hash.startsWith("#link=") ? location.hash : "");
    const legacyNative = (androidApp || iPadApp) && !deskNativeOAuth;
    const bridge = new URL(legacyNative ? "/desklink-auth/" : "/api/desk-auth/start", legacyNative ? "https://word.junhyuk.site" : location.origin);
    bridge.searchParams.set(legacyNative ? "challenge" : "desk_challenge", encode(new Uint8Array(digest)));
    if (!legacyNative) {
      bridge.searchParams.set("signup", "1");
      bridge.searchParams.set("mode", "desk-bridge");
    }
    if (androidApp) {
      const state = encode(crypto.getRandomValues(new Uint8Array(32)));
      sessionStorage.setItem(stateKey, state);
      bridge.searchParams.set(legacyNative ? "android" : "desk_android", state);
    }
    if (switchAccount) bridge.searchParams.set(legacyNative ? "switch" : "desk_switch", "1");
    location.assign(bridge.href);
    return;
  }
  const popup = window.open(
    "/api/auth/start?signup=1",
    "DesklinkGoogle",
    "popup,width=520,height=690",
  );
  if (!popup) throw Error("Google 로그인을 위해 팝업을 허용하세요.");
  return new Promise<void>((resolve, reject) => {
    const finish = (ok: boolean) => {
      clearInterval(check);
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      ok
        ? resolve()
        : reject(Error("로그인이 취소되었거나 완료되지 않았습니다."));
    };
    const receive = (e: MessageEvent) => {
      if (
        e.origin === location.origin &&
        e.source === popup &&
        e.data?.type === "multiserver-auth" &&
        e.data.app === "word"
      )
        finish(e.data.ok === true);
    };
    const check = setInterval(() => {
      if (popup.closed) {
        identity().then(
          email => finish(Boolean(email)),
          () => finish(false),
        );
      }
    }, 700);
    const timer = setTimeout(() => finish(false), 180000);
    window.addEventListener("message", receive);
  });
}
export async function logout() {
  const response = await fetch(deskOrigin ? "/api/desk-auth/logout" : remotePath + "/api/auth/logout", {
    method: "POST",
    headers: {"X-MultiServer-CSRF": csrf},
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error("로그아웃을 완료하지 못했습니다.");
  csrf = "";
}

export class SignalingUnavailable extends Error {
  constructor(message: string, readonly retryAfterMs: number) { super(message); }
}
export class CloudSessionEnded extends Error {}
export class DeviceBusy extends Error {
  constructor(readonly replaceSession: string, readonly canView: boolean, readonly canJoin: boolean) {
    super("이 PC에서 다른 연결을 사용 중입니다.");
  }
}

export async function cloud(action: string, input: object = {}, timeoutMs = 8000) {
  const res = await fetch(remotePath + "/api/desklink/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MultiServer-CSRF": csrf },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if ([502, 503, 504].includes(res.status) ||
      (action === "state" && [408, 429, 500].includes(res.status))) {
    const after = res.headers.get("Retry-After")?.trim();
    const delay = !after ? 0 : /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    throw new SignalingUnavailable("연결 서버가 잠시 응답하지 않습니다.", Math.max(0, delay || 0));
  }
  const value = await res.json();
  if (action === "offer" && res.status === 409 && value.error?.code === "already-exists" &&
      typeof value.error.replaceSession === "string") {
    throw new DeviceBusy(value.error.replaceSession, value.error.canView === true, value.error.canJoin === true);
  }
  if (action === "state" && res.status === 404 && value.error?.code === "not-found")
    throw new CloudSessionEnded(value.error.message || "기기가 오프라인이거나 세션이 종료됐습니다.");
  if (!res.ok) throw Error(value.error?.message || "서버 요청에 실패했습니다.");
  return value;
}
export type Device = { id: string; name: string; online: boolean; os?: string; favorite?: boolean; allowKeyless?: boolean };
export type Options = {
  resolution: string;
  fps: number;
  mbps: number;
  playoutDelayMs: number;
  preset: number;
  hideCursor: boolean;
  preferHEVC: boolean;
  preferAV1: boolean;
  codec?: "auto" | "h264" | "h265" | "av1";
};
export function defaultCodec(options: Options) {
  return options.preferAV1 ? "av1" : iPadViewer && !options.preferHEVC ? "h264" : "auto";
}
export const defaults: Options = {
  resolution: "2360x1640",
  fps: 75,
  mbps: 10,
  playoutDelayMs: 0,
  preset: 2,
  hideCursor: false,
  preferHEVC: true,
  preferAV1: false,
};
export const minBitrateMbps = 10;
export const maxBitrateMbps = 500;
export const maxPlayoutDelayMs = 200;
export const fullQualityProfile = {
  resolution: defaults.resolution, fps: defaults.fps, mbps: maxBitrateMbps, preset: 3,
} satisfies Partial<Options>;
const qualityOptionsKey = "desklink.quality";

export function loadQualityOptions(): Options {
  let options = defaults;
  let defaultProfile = true;
  let legacyAdaptive = false;
  try {
    const { version, adaptive, ...saved } = JSON.parse(localStorage.getItem(qualityOptionsKey) || "{}");
    options = { ...defaults, ...saved };
    defaultProfile = Object.keys(saved).length === 0 || adaptive === true;
    legacyAdaptive = version === undefined && adaptive === true;
  } catch {
    // Start with default quality when storage is unavailable.
  }
  const toTens = (value: number, min: number, max: number, fallback: number) =>
    Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value / 10) * 10)) : fallback;
  options = { ...options, playoutDelayMs: toTens(options.playoutDelayMs, 0, maxPlayoutDelayMs, defaults.playoutDelayMs) };
  const previousDefault = options.resolution === "auto" && options.fps === 60;
  if (iPadViewer && (previousDefault || (options.resolution === defaults.resolution && options.fps === defaults.fps)) &&
      (options.mbps === defaults.mbps || options.mbps === 12) && options.preset === defaults.preset && defaultProfile) {
    return { ...options, ...fullQualityProfile };
  }
  // Restore the full-quality preset for iPads that saved its old ceiling.
  if (iPadViewer && legacyAdaptive && options.mbps === 36 && options.resolution === "native" &&
      options.fps === 60 && options.preset === fullQualityProfile.preset) {
    return { ...options, fps: defaults.fps, mbps: maxBitrateMbps };
  }
  const fps = Number.isFinite(options.fps) ? Math.max(15, Math.min(120, Math.round(options.fps / 5) * 5)) : defaults.fps;
  return { ...options, fps, mbps: toTens(options.mbps, minBitrateMbps, maxBitrateMbps, defaults.mbps) };
}

export function saveQualityOptions(options: Options) {
  localStorage.setItem(qualityOptionsKey, JSON.stringify({ ...options, version: 1 }));
}

export function settings(o: Options, surface?: Pick<HTMLVideoElement, "clientWidth" | "clientHeight">) {
  let width = 0,
    height = 0;
  if (o.resolution === "auto") {
    width = Math.max(
      160,
      Math.min(8192, Math.round((surface?.clientWidth || innerWidth) * devicePixelRatio)),
    );
    height = Math.max(
      90,
      Math.min(8192, Math.round((surface?.clientHeight || innerHeight) * devicePixelRatio)),
    );
  } else if (o.resolution !== "native") {
    [width, height] = o.resolution.split("x").map(Number);
  }
  return {
    width,
    height,
    fps: o.fps,
    mbps: o.mbps,
    preset: o.preset,
    hideCursor: o.hideCursor,
  };
}
