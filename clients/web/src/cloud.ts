const deskOrigin = location.origin === "https://desk.junhyuk.site";
export const iPadApp = navigator.userAgent.includes("DesklinkiPad/");
export const iPadViewer = iPadApp || navigator.platform === "iPad" ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const androidApp = deskOrigin && location.pathname.startsWith("/app-android/") &&
  navigator.userAgent.includes("DesklinkAndroid/");
export const onlineApp = deskOrigin || location.pathname.startsWith("/desklink/");
export const service = "https://desk.junhyuk.site/";
let csrf = "";
const proofKey = "desklink.login.verifier";
const returnKey = "desklink.login.link";
const stateKey = "desklink.login.android-state";
function readCallback() {
  if (!deskOrigin) return;
  const url = new URL(location.href);
  const code = url.searchParams.get("code");
  if (code === null) return;
  const verifier = sessionStorage.getItem(proofKey);
  const fragment = sessionStorage.getItem(returnKey) || "";
  const expectedState = sessionStorage.getItem(stateKey);
  sessionStorage.removeItem(proofKey);
  sessionStorage.removeItem(returnKey);
  sessionStorage.removeItem(stateKey);
  history.replaceState(null, "", location.pathname + (fragment.startsWith("#link=") ? fragment : ""));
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
  const res = await fetch(deskOrigin ? "/api/desk-auth/session" : "/api/auth/session", { cache: "no-store" });
  if (!res.ok) throw Error("로그인 서버에 연결할 수 없습니다.");
  const data = await res.json();
  csrf = data.csrf || "";
  return data.user?.email as string | undefined;
}
export async function login(switchAccount = false) {
  if (deskOrigin) {
    const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
    const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    sessionStorage.setItem(proofKey, verifier);
    sessionStorage.setItem(returnKey, location.hash.startsWith("#link=") ? location.hash : "");
    const bridge = new URL("https://word.junhyuk.site/desklink-auth/");
    bridge.searchParams.set("challenge", encode(new Uint8Array(digest)));
    if (androidApp) {
      const state = encode(crypto.getRandomValues(new Uint8Array(32)));
      sessionStorage.setItem(stateKey, state);
      bridge.searchParams.set("android", state);
    }
    if (switchAccount) bridge.searchParams.set("switch","1");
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
          () => finish(true),
          () => finish(false),
        );
      }
    }, 700);
    const timer = setTimeout(() => finish(false), 180000);
    window.addEventListener("message", receive);
  });
}
export class SignalingUnavailable extends Error {}
export class CloudSessionEnded extends Error {}
export class DeviceBusy extends Error {
  constructor(readonly replaceSession: string, readonly canView: boolean) {
    super("이 PC에서 다른 연결을 사용 중입니다.");
  }
}

export async function cloud(action: string, input: object = {}) {
  const res = await fetch("/api/desklink/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MultiServer-CSRF": csrf },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 502 || res.status === 503 || res.status === 504)
    throw new SignalingUnavailable("연결 서버가 잠시 응답하지 않습니다.");
  const value = await res.json();
  if (action === "offer" && res.status === 409 && value.error?.code === "already-exists" &&
      typeof value.error.replaceSession === "string") {
    throw new DeviceBusy(value.error.replaceSession, value.error.canView === true);
  }
  if (action === "state" && res.status === 404 && value.error?.code === "not-found")
    throw new CloudSessionEnded(value.error.message || "기기가 오프라인이거나 세션이 종료됐습니다.");
  if (!res.ok) throw Error(value.error?.message || "서버 요청에 실패했습니다.");
  return value;
}
export type Device = { id: string; name: string; online: boolean; os?: string; favorite?: boolean };
export type Options = {
  resolution: string;
  fps: number;
  mbps: number;
  adaptive: boolean;
  preset: number;
  hideCursor: boolean;
  preferHEVC: boolean;
  preferAV1: boolean;
};
export const defaults: Options = {
  resolution: "auto",
  fps: 60,
  mbps: 12,
  adaptive: true,
  preset: 2,
  hideCursor: false,
  preferHEVC: true,
  preferAV1: false,
};
export const maxBitrateMbps = 500;
export const fullQualityProfile = {
  resolution: "native", fps: 60, mbps: maxBitrateMbps, preset: 3, adaptive: true,
} satisfies Partial<Options>;
const qualityOptionsKey = "desklink.quality";

export function loadQualityOptions(): Options {
  let options = defaults;
  let legacy = false;
  try {
    const { version, ...saved } = JSON.parse(localStorage.getItem(qualityOptionsKey) || "{}");
    options = { ...defaults, ...saved };
    legacy = version === undefined;
  } catch {
    // Start with default quality when storage is unavailable.
  }
  if (iPadViewer && options.resolution === defaults.resolution && options.fps === defaults.fps &&
      options.mbps === defaults.mbps && options.preset === defaults.preset && options.adaptive === defaults.adaptive) {
    return { ...options, ...fullQualityProfile };
  }
  // Restore the full-quality preset for iPads that saved its old ceiling.
  if (iPadViewer && legacy && options.mbps === 36 && options.resolution === fullQualityProfile.resolution &&
      options.fps === fullQualityProfile.fps && options.preset === fullQualityProfile.preset && options.adaptive) {
    return { ...options, mbps: maxBitrateMbps };
  }
  return options;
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
