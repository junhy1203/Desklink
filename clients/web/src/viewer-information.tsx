import { useEffect, useRef, useState } from "react";
import { Icon } from "./design";
import { GlassButton } from "./components/liquid-glass/glass-button";
import { GlassControlButton } from "./glass-control-button";
import { clientVersion, nativePlatform, nativeVersion } from "./version";

const repository = "https://github.com/junhy1203/Desklink";
const githubMark = <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
  <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656"/>
</svg>;
const releaseAPI = "https://api.github.com/repos/junhy1203/Desklink/releases?per_page=30";
const downloads = [
  ["ios", "iOS", "미서명 IPA", "Desklink-iPadOS-unsigned.ipa"],
  ["android", "Android", "APK", "Desklink-Android.apk"],
  ["pc", "PC", "Windows MSI", "Desklink-Windows.msi"],
] as const;
const files = [["web", "Desklink-Web.zip"], ...downloads.map(([platform, , , file]) => [platform, file] as const)] as const;
type Platform = typeof files[number][0];
type PublicRelease = { version: string; tag: string };
type PublicVersions = Partial<Record<Platform, PublicRelease>>;

function latestVersions(value: unknown): PublicVersions {
  if (!Array.isArray(value)) throw Error("Invalid release list");
  const versions: PublicVersions = {};
  for (const release of value) {
    if (release?.draft || release?.prerelease || typeof release?.tag_name !== "string" || !Array.isArray(release.assets)) continue;
    const tag = release.tag_name;
    const version = /^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
    if (!version) continue;
    const names = new Set(release.assets.map((asset: {name?: string} | null) => asset?.name));
    for (const [platform, file] of files) {
      const previous = versions[platform];
      if (names.has(file) && (!previous || version.localeCompare(previous.version, "en", {numeric: true}) > 0)) {
        versions[platform] = {version, tag};
      }
    }
  }
  if (!Object.keys(versions).length) throw Error("No release assets");
  return versions;
}

export function ViewerInformation() {
  const [latest, setLatest] = useState<PublicVersions>({});
  const [status, setStatus] = useState<"idle" | "checking" | "error">("idle");
  const request = useRef<AbortController>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function refresh() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStatus("checking");
    try {
      const response = await fetch(releaseAPI, {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw Error();
      setLatest(latestVersions(await response.json()));
      setStatus("idle");
    } catch {
      if (!controller.signal.aborted) setStatus("error");
    }
  }

  const iosVersion = latest.ios?.version, androidVersion = latest.android?.version;
  const webVersion = latest.web?.version;
  const appReleases = [["iOS", iosVersion], ["Android", androidVersion]] as const;
  const appVersion = nativePlatform === "Android" ? androidVersion : nativePlatform === "iPadOS" ? iosVersion :
    iosVersion === androidVersion ? iosVersion : undefined;
  const appVersionSummary = !nativePlatform && !appVersion ? appReleases.filter(([, version]) => version)
    .map(([platform, version]) => `${platform} ${version}`).join(" · ") : "";
  const appBadge = appVersion ? `최신 ${appVersion}` : appVersionSummary;
  const webBadge = webVersion ? `최신 ${webVersion}` : status === "error" ? "확인 실패" : "";

  return <div className="viewerInformation">
    <section className="viewerVersionPanel" aria-label="버전">
      <dl className="viewerVersions">
        <div><dt>앱 버전{nativePlatform && <small>{nativePlatform}</small>}</dt>
          <dd className="viewerVersionValue">
            <span>{nativeVersion || (nativePlatform ? "확인 불가" : "해당 없음")}</span>
            <span className="viewerLatestVersion" title={appBadge || undefined}>{appBadge}</span>
          </dd></div>
        <div><dt>웹 버전</dt>
          <dd className="viewerVersionValue">
            <span>{clientVersion}</span>
            <span className="viewerLatestVersion" title={webVersion ? `최신 공개 웹 버전 ${webVersion}` : undefined}>{webBadge}</span>
          </dd></div>
      </dl>
      <GlassControlButton className="deskIcon viewerGlassAction viewerVersionRefresh" aria-label="최신 버전 확인"
        aria-busy={status === "checking"} title="최신 버전 확인" disabled={status === "checking"} onClick={event => {
          if (matchMedia("(prefers-reduced-motion: no-preference)").matches) {
            event.currentTarget.querySelector("svg")?.animate([{ rotate: "0turn" }, { rotate: "1turn" }], {
              duration: 480, easing: "ease-in-out",
            });
          }
          void refresh();
        }}><Icon name="refresh" size={18}/></GlassControlButton>
      <span className="srOnly" role="status">{status === "checking" ? "버전 확인 중" : status === "error" ?
        "공개 버전을 확인할 수 없습니다." : [appBadge && `앱 ${appBadge}`, webVersion && `최신 공개 웹 버전 ${webVersion}`].filter(Boolean).join(", ")}</span>
    </section>
    <section className="viewerDownloads" aria-labelledby="viewer-downloads">
      <div className="viewerDownloadsHeading">
        <h2 id="viewer-downloads">다운로드</h2>
        <GlassButton asChild material="tinted" icon={githubMark} iconPosition="start">
          <a className="deskButton viewerGlassAction" href={repository} target="_blank" rel="noreferrer">GitHub</a>
        </GlassButton>
      </div>
      {downloads.map(([platform, label, format, file]) => <GlassButton key={platform} asChild material="tinted" icon={<Icon name="download" size={17}/>}>
        <a className="deskButton viewerGlassAction viewerDownload" href={latest[platform] ?
          `${repository}/releases/download/${latest[platform].tag}/${file}` : `${repository}/releases/latest/download/${file}`}>
          <span>{label} <small>{format}</small></span>
        </a>
      </GlassButton>)}
    </section>
  </div>;
}
