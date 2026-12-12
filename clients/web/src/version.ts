/// <reference types="vite/client" />

import releaseVersion from "../../../server/VERSION?raw";

export const clientVersion = releaseVersion.trim();
const agent = navigator.userAgent;
export const nativePlatform = agent.includes("DesklinkiPad/") ? "iPadOS" : agent.includes("DesklinkAndroid/") ? "Android" : "";
export const nativeVersion = /(?:^|\s)DesklinkNativeVersion\/(\d+\.\d+\.\d+)(?=\s|$)/.exec(agent)?.[1];

export const clientVersionLabel = nativePlatform
  ? `${nativePlatform} ${nativeVersion ? "앱 " + nativeVersion : "앱 버전 확인 불가"} · 웹 ${clientVersion}`
  : `웹 클라이언트 ${clientVersion}`;
