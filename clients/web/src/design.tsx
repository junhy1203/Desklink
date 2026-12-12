import { useEffect, useState } from "react";

import { GlassLayer } from "./components/liquid-glass/glass-layer";
import { GlassTabs, type GlassTabOption } from "./components/liquid-glass/glass-tabs";
import appIcon from "./app-icon.png";

const paths = {
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M11 11h1v6m-1.5 0h3 M12 7v.5",
  expand: "M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5",
  rotateScreen: "M3 9h9v12H3z M8 4h4a7 7 0 0 1 7 7v3m-3-3 3 3 3-3",
  restoreScreen: "M3 11h12v9H3z M20 15v-4a7 7 0 0 0-7-7h-3m3-3-3 3 3 3",
  speaker: "M3 9h4l5-4v14l-5-4H3z M16 9a4 4 0 0 1 0 6m2.5-8.5a7.5 7.5 0 0 1 0 11",
  speakerOff: "M3 9h4l5-4v14l-5-4H3z m13 1 5 5m0-5-5 5",
  computer: "M3 4h18v13H3z M8 21h8 M12 17v4",
  person: "M20 21v-1a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v1 M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
  windows: "M3 5l18-2v18L3 19z M11 4v16 M3 12h18",
  client: "M5 4h14v12H5z M5 16l-2 4h18l-2-4",
  arrowRight: "M4 12h15m-5-5 5 5-5 5",
  arrowLeft: "M20 12H5m5-5-5 5 5 5",
  home: "m3 10 9-7 9 7v10h-6v-6H9v6H3z",
  star: "m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3L12 17.5l-5.6 2.9 1.1-6.3-4.6-4.5 6.3-.9z",
  add: "M4 3h16v18H4z M12 8v8 M8 12h8",
  plus: "M12 5v14 M5 12h14",
  settings: "m10 3-.8 2.3-2.4 1-2.2-1.1-2 3.5 1.9 1.6v2.7l-1.9 1.6 2 3.5 2.2-1.1 2.4 1 .8 2.3h4l.8-2.3 2.4-1 2.2 1.1 2-3.5-1.9-1.6v-2.7l1.9-1.6-2-3.5-2.2 1.1-2.4-1L14 3z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
  keyboard: "M3 6h18v12H3z M6.5 10h.01 M10 10h.01 M14 10h.01 M17.5 10h.01 M7 14h.01 M10 14h7",
  keyboardDock: "M3 4h18v16H3z M3 13h18 M7 16.5h.01 M10.5 16.5h6.5",
  keyboardPopup: "M3 4h18v16H3z M7 8h10v8H7z M10 12h4",
  taskManager: "M3 5h18v14H3z M6 13h3l2-4 3 6 2-3h2",
  spacebar: "M3 9v6h18V9",
  backspace: "M8 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H8l-6-7z M11 9l6 6m0-6-6 6",
  returnKey: "M20 6v8H5m4-4-4 4 4 4",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z M9 9a3 3 0 1 1 4 2.8c-1 .4-1 1.2-1 2.2 M12 17h.01",
  search: "M15.5 10a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0z M14 14l5.5 5.5",
  refresh: "M20 7v5h-5 M20 12a8 8 0 1 0-2.3 5.7",
  down: "m6 9 6 6 6-6",
  downWide: "m3 10 9 4 9-4",
  next: "m9 6 6 6-6 6",
  bolt: "m13 2-9 12h7l-1 8 10-12h-7z",
  download: "M12 3v12 m-5-5 5 5 5-5 M4 15v5h16v-5",
  phone: "M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z M11 18h2",
  check: "m5 12 4 4L19 6",
  link: "m15 4 4 4-4 4 M19 8H5 m4 4-4 4 4 4 M5 16h14",
  unlink: "m9 15-2 2a3 3 0 0 1-4-4l3-3a3 3 0 0 1 4 0m5-1 2-2a3 3 0 1 1 4 4l-3 3a3 3 0 0 1-4 0M5 4l2 2m10 12 2 2M13 4v3m-2 10v3",
  more: "M12 5h.01 M12 12h.01 M12 19h.01",
  close: "m6 6 12 12 M6 18 18 6",
  power: "M12 3v9 M7 6a8 8 0 1 0 10 0",
  shield: "M12 3 4 6v5c0 5 3.4 8 8 10 4.6-2 8-5 8-10V6z m-3 9 2 2 4-4",
  logs: "M6 3h12v18H6z M9 8h6 M9 12h6 M9 16h4",
  pulse: "M2 12h5l3-7 4 14 3-7h5",
  moon: "M20.8 14a9 9 0 1 1-10.7-10.8A7 7 0 0 0 20.8 14z",
  sun: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0z M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M19 5l-1.4 1.4M6.4 17.6 5 19",
  pointer: "m5 3 15 9-7 1-3 7z",
  touch: "M7 13V6a2 2 0 0 1 4 0v5l1-.6a2 2 0 0 1 2 .1l4 2a2 2 0 0 1 1 2V17a5 5 0 0 1-5 5h-3a4 4 0 0 1-3-1.5l-4-5a2 2 0 0 1 3-2.5z",
  gamepad: "M7 7h10a4 4 0 0 1 4 3.5l1 4a3 3 0 0 1-5 2.5l-2-2H9l-2 2a3 3 0 0 1-5-2.5l1-4A4 4 0 0 1 7 7z M8 9v5m-2.5-2.5h5m5 0h.01m3-1.5h.01",
  eye: "M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12zm10-2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z",
  minus: "M5 12h14",
} as const;

export function Icon({ name, size = 20 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={name === "more" ? 3 : 1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}

export function Logo({ size = 36 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <rect x="2" y="8" width="23" height="18" rx="4" fill="currentColor" opacity=".35"/>
    <rect x="10" y="3.5" width="24" height="18" rx="4" fill="currentColor"/>
    <path d="M15 16.5 22 10h6m-5 0h5v5" stroke="var(--logo-cut, var(--background))" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M8 31h12" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/>
  </svg>;
}

export function AppIcon({ size }: { size: number }) {
  return <img className="deskAppIcon" src={appIcon} width={size} height={size} alt=""/>;
}

export type Theme = "dark" | "light" | "system";

export function useTheme(defaultTheme: Theme = "system") {
  function readTheme(): Theme {
    const stored = localStorage.getItem("desklink.theme");
    return stored === "dark" || stored === "light" || stored === "system" ? stored : defaultTheme;
  }
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    const sync = () => {
      setTheme(readTheme());
    };
    window.addEventListener("desklink:theme-change", sync);
    window.addEventListener("storage", sync);
    return () => { window.removeEventListener("desklink:theme-change", sync); window.removeEventListener("storage", sync); };
  }, [defaultTheme]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("desklink.theme", theme);
    if (navigator.userAgent.includes("DesklinkAndroid/")) location.assign("desklink-app://theme?value=" + theme);
    const system = matchMedia("(prefers-color-scheme: light)");
    const applyAppearance = () => {
      document.documentElement.dataset.appearance = getComputedStyle(document.documentElement).colorScheme === "light" ? "light" : "dark";
    };
    const observer = new MutationObserver(applyAppearance);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-android-scheme"] });
    system.addEventListener("change", applyAppearance);
    applyAppearance();
    return () => { observer.disconnect(); system.removeEventListener("change", applyAppearance); };
  }, [theme]);
  return [theme, (next: Theme) => {
    localStorage.setItem("desklink.theme", next);
    setTheme(next);
    window.dispatchEvent(new Event("desklink:theme-change"));
  }] as const;
}

export function ThemeSetting({ theme, change }: { theme: Theme; change: (theme: Theme) => void }) {
  const themes: readonly GlassTabOption<Theme>[] = [
    { value: "system", label: "시스템" }, { value: "light", label: "라이트" }, { value: "dark", label: "다크" },
  ];
  return <fieldset className="dockChoice viewerTheme">
    <legend>화면 테마</legend>
    <div className="viewerThemeTrack" data-glass-host="">
      <GlassLayer material="tinted" swell={false}/>
      <GlassTabs className="viewerThemeTabs" aria-label="화면 테마" size="lg" value={theme} options={themes} onValueChange={change}/>
    </div>
  </fieldset>;
}
