import { useEffect, useState } from "react";

const paths = {
  computer: "M3 4h18v13H3z M8 21h8 M12 17v4",
  home: "m3 10 9-7 9 7v10h-6v-6H9v6H3z",
  star: "m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3L12 17.5l-5.6 2.9 1.1-6.3-4.6-4.5 6.3-.9z",
  add: "M4 3h16v18H4z M12 8v8 M8 12h8",
  plus: "M12 5v14 M5 12h14",
  settings: "m10 3-.8 2.3-2.4 1-2.2-1.1-2 3.5 1.9 1.6v2.7l-1.9 1.6 2 3.5 2.2-1.1 2.4 1 .8 2.3h4l.8-2.3 2.4-1 2.2 1.1 2-3.5-1.9-1.6v-2.7l1.9-1.6-2-3.5-2.2 1.1-2.4-1L14 3z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z M9 9a3 3 0 1 1 4 2.8c-1 .4-1 1.2-1 2.2 M12 17h.01",
  search: "M15.5 10a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0z M14 14l5.5 5.5",
  refresh: "M20 7v5h-5 M20 12a8 8 0 1 0-2.3 5.7",
  down: "m6 9 6 6 6-6",
  next: "m9 6 6 6-6 6",
  bolt: "m13 2-9 12h7l-1 8 10-12h-7z",
  download: "M12 3v12 m-5-5 5 5 5-5 M4 15v5h16v-5",
  phone: "M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z M11 18h2",
  check: "m5 12 4 4L19 6",
  link: "m15 4 4 4-4 4 M19 8H5 m4 4-4 4 4 4 M5 16h14",
  more: "M12 5h.01 M12 12h.01 M12 19h.01",
  close: "m6 6 12 12 M6 18 18 6",
  power: "M12 3v9 M7 6a8 8 0 1 0 10 0",
  shield: "M12 3 4 6v5c0 5 3.4 8 8 10 4.6-2 8-5 8-10V6z m-3 9 2 2 4-4",
  logs: "M6 3h12v18H6z M9 8h6 M9 12h6 M9 16h4",
  pulse: "M2 12h5l3-7 4 14 3-7h5",
} as const;

export function Icon({ name, size = 20 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={name === "more" ? 3 : 1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}

export function Logo({ size = 36 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <rect width="36" height="36" rx="10" fill="#2679ED" />
    <path d="M10 10.5h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM14 28h8m-4-4.5V28" stroke="white" strokeWidth="1.8" strokeLinecap="round" />
  </svg>;
}

export type Theme = "dark" | "light" | "system";

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = localStorage.getItem("desklink.theme");
    return stored === "light" || stored === "system" ? stored : "dark";
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("desklink.theme", theme);
    if (navigator.userAgent.includes("DesklinkAndroid/")) location.assign("desklink-app://theme?value=" + theme);
  }, [theme]);
  return [theme, setTheme] as const;
}

export function ThemeSetting({ theme, change }: { theme: Theme; change: (theme: Theme) => void }) {
  return <label className="themeSetting">화면 테마
    <select value={theme} onChange={(event) => change(event.target.value as Theme)}>
      <option value="dark">다크</option><option value="light">라이트</option><option value="system">시스템 설정</option>
    </select>
  </label>;
}
