/// <reference types="vite/client" />

export const clientVersion = import.meta.env.VITE_DESKLINK_VERSION || "1.0.16";
const agent = navigator.userAgent;
const nativePlatform = agent.includes("DesklinkiPad/") ? "iPadOS" : agent.includes("DesklinkAndroid/") ? "Android" : "";
const nativeVersion = /(?:^|\s)DesklinkNativeVersion\/(\d+\.\d+\.\d+)(?=\s|$)/.exec(agent)?.[1];

export const clientVersionLabel = nativePlatform
  ? `${nativePlatform} ${nativeVersion ? "앱 " + nativeVersion : "앱 버전 확인 불가"} · 웹 ${clientVersion}`
  : `웹 클라이언트 ${clientVersion}`;
