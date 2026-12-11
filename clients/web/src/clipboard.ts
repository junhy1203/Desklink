import { useEffect, useRef, useState } from "react";
import type { Session } from "./session";

type ClipboardSession = Pick<Session, "tool">;

const limit = 8192;
type Operation = "revision" | "read" | "write";
type ClipboardAccess = (action: Operation, text?: string) => Promise<string | null>;
type Transfer = "from-host" | "to-host" | "device-to-host";
const nativeIOS = () => (window as Window & {
  webkit?: { messageHandlers?: {
    desklinkClipboard?: { postMessage: (message: object) => Promise<string | null> };
  } };
}).webkit?.messageHandlers?.desklinkClipboard;
const nativeAndroid = navigator.userAgent.includes("DesklinkClipboard/1");
let androidPort: Promise<MessagePort> | undefined;

function connectAndroid(): Promise<MessagePort> {
  return androidPort ??= new Promise<MessagePort>((resolve, reject) => {
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
    const receive = (event: MessageEvent) => {
      if (event.data !== `desklink:clipboard:${nonce}` || event.ports.length !== 1) return;
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      resolve(event.ports[0]);
    };
    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", receive);
      androidPort = undefined;
      reject(Error("Android 클립보드를 연결할 수 없습니다."));
    }, 2000);
    window.addEventListener("message", receive);
    location.assign(`desklink-app://clipboard?nonce=${nonce}`);
  });
}

let requestID = 0;
const android: ClipboardAccess = async (action, text) => {
  const connection = connectAndroid();
  const port = await connection;
  const id = ++requestID;
  return new Promise((resolve, reject) => {
    const clear = () => {
      clearTimeout(timer);
      port.removeEventListener("message", receive);
    };
    const receive = (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      const reply = JSON.parse(event.data);
      if (reply.id !== id) return;
      clear();
      if (reply.ok) resolve(reply.value);
      else reject(Error(reply.message || "Android 클립보드에 접근할 수 없습니다."));
    };
    const timer = window.setTimeout(() => {
      clear();
      if (androidPort === connection) {
        androidPort = undefined;
        port.close();
      }
      reject(Error("Android 클립보드 응답 시간이 초과되었습니다."));
    }, 2000);
    port.addEventListener("message", receive);
    port.start();
    port.postMessage(JSON.stringify({ id, action, text }));
  });
};

const browser: ClipboardAccess = async (action, text) => {
  if (action === "read") return navigator.clipboard.readText();
  if (action === "write") await navigator.clipboard.writeText(text ?? "");
  return null;
};

function normalize(text: string) {
  return text.replace(/\r\n/g, "\n");
}

function sendText(session: ClipboardSession, text: string) {
  if (text.length > limit) throw Error("클립보드 텍스트가 너무 깁니다. 최대 8,192자까지 지원합니다.");
  if (text.includes("\0")) throw Error("클립보드 텍스트에 지원되지 않는 문자가 있습니다.");
  return session.tool("paste", false, text);
}

export function useClipboardSync(session: ClipboardSession | null, available: boolean) {
  const [choice, setChoice] = useState<{ session: ClipboardSession; active: boolean }>();
  const enabled = !!session && (choice?.session !== session || choice.active);
  const [status, setStatus] = useState("");
  const [text, setText] = useState("");
  const [working, setWorking] = useState(false);
  const manual = useRef(false);
  const manualVersion = useRef(0);
  const pollCursor = useRef<{ localText: string } | null>(null);
  const generation = useRef(0);
  const current = useRef(session);
  current.current = session;
  const provider = () => {
    const ios = nativeIOS();
    return ios ? ((action, text) => ios.postMessage({ action, text: text ?? "" })) as ClipboardAccess
      : nativeAndroid ? android : undefined;
  };

  function toggle(active: boolean) {
    setStatus("");
    if (!session || (active && !available)) return;
    setChoice({ session, active });
    if (active && !provider() && navigator.clipboard) {
      // Chromium can grant read permission from this user gesture.
      void navigator.clipboard.readText().catch(() => {});
    }
  }

  useEffect(() => {
    setText("");
  }, [session]);

  useEffect(() => {
    generation.current++;
    setStatus("");
    setWorking(false);
    manual.current = false;
  }, [session, available]);

  useEffect(() => {
    if (!enabled || !available || !session) return;
    const native = provider();
    const api = native ?? browser;
    let stopped = false, timer = 0, polling = false;
    let localRevision: string | null = null, remoteRevision: string | undefined;
    let pollError = "";
    const showPollError = (message: string) => { pollError = message; setStatus(message); };
    const cursor = { localText: "" };
    pollCursor.current = cursor;
    const poll = async () => {
      if (stopped || polling) return;
      polling = true;
      clearTimeout(timer);
      let delay = 1200;
      const version = manualVersion.current;
      const currentPoll = () => !stopped && !manual.current && manualVersion.current === version && current.current === session;
      try {
        if (!currentPoll() || document.hidden || (!native && !document.hasFocus())) return;
        if (!native && !navigator.clipboard?.readText) {
          if (currentPoll()) showPollError("이 브라우저에서 자동 클립보드 접근을 사용할 수 없습니다.");
          delay = 3000;
          return;
        }
        if (!currentPoll()) return;
        const [local, remote] = await Promise.all([
          api(native ? "revision" : "read"),
          session.tool("clipboard-version"),
        ]);
        if (!currentPoll()) return;
        const first = remoteRevision === undefined;
        const localChanged = native ? localRevision !== local : cursor.localText !== normalize(local ?? "");
        let sent = false;
        if (!first && localChanged) {
          const latest = normalize((native ? await api("read") : local) ?? "");
          if (!currentPoll()) return;
          if (latest && latest !== cursor.localText) {
            await sendText(session, latest);
            if (!currentPoll()) return;
            sent = true;
          }
          cursor.localText = latest;
          localRevision = local;
        }
        if (first) {
          localRevision = local;
          if (!native) cursor.localText = normalize(local ?? "");
        }
        if (!sent && remote !== remoteRevision) {
          const latest = normalize(await session.tool("copy"));
          if (!currentPoll()) return;
          // A local edit during the remote read is sent on the next poll.
          if (native ? await api("revision") !== local : normalize(await api("read") ?? "") !== normalize(local ?? "")) {
            if (first) remoteRevision = remote;
            return;
          }
          if (!currentPoll()) return;
          if (latest && latest !== cursor.localText) {
            const writtenRevision = await api("write", latest);
            if (!currentPoll()) return;
            cursor.localText = latest;
            if (native && writtenRevision !== null) localRevision = writtenRevision;
          }
        }
        remoteRevision = remote;
        if (pollError) {
          const resolved = pollError;
          pollError = "";
          setStatus(current => current === resolved ? "" : current);
        }
      } catch (error) {
        if (currentPoll()) showPollError(error instanceof DOMException && error.name === "NotAllowedError"
          ? "이 사이트의 클립보드 접근을 허용하세요. Safari 웹에서는 복사·붙여넣기에 사용자 동작이 필요합니다."
          : error instanceof Error ? error.message : "클립보드에 접근할 수 없습니다.");
        delay = 3000;
      } finally {
        polling = false;
        if (!stopped) timer = window.setTimeout(poll, delay);
      }
    };
    void poll();
    const resume = () => { if (!document.hidden) void poll(); };
    window.addEventListener("focus", resume);
    window.addEventListener("desklink:clipboard-resume", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      stopped = true;
      window.removeEventListener("focus", resume);
      window.removeEventListener("desklink:clipboard-resume", resume);
      document.removeEventListener("visibilitychange", resume);
      pollCursor.current = null;
      clearTimeout(timer);
    };
  }, [available, enabled, session]);

  async function transfer(direction: Transfer) {
    if (!available || !session || manual.current) return;
    const started = generation.current;
    const stillCurrent = () => current.current === session && generation.current === started;
    manual.current = true;
    manualVersion.current++;
    setWorking(true);
    try {
      const native = provider();
      if (direction !== "from-host") {
        const fromDevice = direction === "device-to-host";
        const value = normalize((fromDevice ? await (native ?? browser)("read") : text) ?? "");
        if (!stillCurrent()) return;
        if (!value) {
          setStatus("이 기기의 클립보드에 텍스트가 없습니다.");
          return;
        }
        await sendText(session, value);
        if (stillCurrent()) {
          if (fromDevice && pollCursor.current) pollCursor.current.localText = value;
          setStatus("Windows 클립보드에 보냈습니다.");
        }
        return;
      }
      const remote = session.tool("copy");
      // WebKit requires starting the write inside the user gesture, before the host replies.
      const browserWrite = !native && typeof navigator.clipboard?.write === "function" && typeof ClipboardItem !== "undefined"
        ? navigator.clipboard.write([new ClipboardItem({
          "text/plain": remote.then(value => {
            if (!value || !stillCurrent()) throw Error("클립보드에 텍스트가 없습니다.");
            return new Blob([value], { type: "text/plain" });
          }),
        })]).then(() => true, () => false)
        : Promise.resolve(false);
      const value = await remote;
      if (!stillCurrent()) return;
      if (!value) {
        setStatus("Windows 클립보드에 텍스트가 없습니다.");
        return;
      }
      setText(value);
      if (native) await native("write", value);
      const copied = native || await browserWrite;
      if (stillCurrent()) {
        if (copied && pollCursor.current) pollCursor.current.localText = normalize(value);
        setStatus(copied ? "이 기기의 클립보드에 복사했습니다." : "텍스트를 선택해 복사하세요.");
      }
    } catch (error) {
      if (stillCurrent()) setStatus(error instanceof DOMException && error.name === "NotAllowedError"
        ? "클립보드 접근을 허용하거나 전송 칸에 직접 붙여넣으세요."
        : error instanceof Error ? error.message : "텍스트를 전송할 수 없습니다.");
    } finally {
      if (stillCurrent()) {
        manual.current = false;
        setWorking(false);
      }
    }
  }

  return { enabled, status: enabled && !available ? "클립보드 동기화 일시 중지" : status, text, working, toggle, setText, transfer,
    canReadDevice: Boolean(provider() || navigator.clipboard?.readText) };
}
