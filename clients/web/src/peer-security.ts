const utf8 = new TextEncoder();
export type ViewerKey = { key: CryptoKey; pin: string; proof: string };
const invalid = () => Error("직접 연결 검증에 실패했습니다. 호스트 초대 코드와 버전을 확인하세요.");

function encode(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function decode(text: string) {
  if (!/^[\w-]+$/.test(text)) throw invalid();
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
}
const importKey = (bytes: ArrayBuffer) => crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);

export async function directKey(invite: string): Promise<ViewerKey> {
  const [key, proof] = await Promise.all([
    crypto.subtle.digest("SHA-256", utf8.encode(invite)).then(importKey),
    crypto.subtle.digest("SHA-256", utf8.encode("desklink-upgrade-v1\0" + invite)),
  ]);
  return { key, pin: "local", proof: "proof." + encode(new Uint8Array(proof)) };
}
export async function secureOffer(peer: ViewerKey, device: string, view: boolean, sdp: string, quality: object, trickle: boolean) {
  const context = (role: string, nonce: string) => utf8.encode(["desklink-signal-v1", role, device,
    view ? "view" : "control", peer.pin, nonce].join("\n"));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: context("offer", "") }, peer.key,
    utf8.encode(JSON.stringify({ sdp, quality, trickle, time: Date.now() })));
  const nonce = encode(iv);
  const wire = ["DL1", peer.pin, nonce, encode(new Uint8Array(ciphertext))].join(".");
  if (wire.length > 120000) throw Error("연결 협상 데이터가 너무 큽니다.");
  return {
    SDP: { type: "offer" as const, sdp: wire },
    async answer(desc: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit> {
      try {
        if (desc.type !== "answer" || !desc.sdp || desc.sdp.length > 120000) throw invalid();
        const fields = desc.sdp.split(".");
        if (fields.length !== 4 || fields[0] !== "DL1" || fields[1] !== peer.pin || fields[2].length !== 16) throw invalid();
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(fields[2]), additionalData: context("answer", nonce) },
          peer.key, decode(fields[3]));
        const { sdp } = JSON.parse(new TextDecoder().decode(plain));
        // Check every fingerprint, including media-level overrides, before handing SDP to the browser.
        const fingerprints = String(sdp).split(/\r?\n/).filter(line => /^a=fingerprint:/i.test(line));
        if (!fingerprints.length || !fingerprints.every(line => {
          const match = /^a=fingerprint:sha-256 ((?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/i.exec(line);
          return match && (peer.pin === "local" || encode(Uint8Array.from(match[1].split(":"), x => parseInt(x,16))) === peer.pin);
        })) throw invalid();
        return { type: "answer", sdp };
      } catch { throw invalid(); }
    },
  };
}
