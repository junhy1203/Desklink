import "./panels.css";
import type { Options } from "./cloud";
import { fullQualityProfile, iPadViewer, maxBitrateMbps } from "./cloud";
const qualityProfiles = [
  { name: "원본 화질 · 60 FPS", ...fullQualityProfile },
  { name: "문서 작업", resolution: "native", fps: 30, mbps: 16, preset: 3 },
  { name: "빠른 조작", resolution: "auto", fps: 60, mbps: 18, preset: 1 },
  { name: "영상 · 9 Mbps / 60 FPS", resolution: "1920x1080", fps: 60, mbps: 9, preset: 2 },
  { name: "데이터 절약", resolution: "1280x720", fps: 30, mbps: 4, preset: 2 },
] as const;
export function QualityPanel({
  value,
  onChange,
  forceHideCursor = false,
}: {
  value: Options;
  onChange: (v: Options) => void;
  forceHideCursor?: boolean;
}) {
  return (
    <details className="settings">
      <summary>화질 및 프레임 설정</summary>
      <div className="profilePicker" aria-label="전송 프로필">
        {qualityProfiles.map(({name, ...profile}) => (
          <button key={name} aria-pressed={value.resolution === profile.resolution && value.fps === profile.fps && value.mbps === profile.mbps && value.preset === profile.preset && (!("adaptive" in profile) || value.adaptive === profile.adaptive)}
            onClick={() => onChange({...value, ...profile})}>{name}</button>
        ))}
      </div>
      <div className="settingsGrid">
        <label>
          전송 해상도
          <select
            value={value.resolution}
            onChange={(e) => onChange({ ...value, resolution: e.target.value })}
          >
            {[
              ["auto", "수신 기기에 맞춤"],
              ["native", "호스트 원본"],
              ["1280x720", "720p"],
              ["1920x1080", "1080p"],
              ["2560x1440", "1440p"],
              ["3840x2160", "4K"],
            ].map(([v, t]) => (
              <option key={v} value={v}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label>
          프레임 제한
          <select
            value={value.fps}
            onChange={(e) => onChange({ ...value, fps: +e.target.value })}
          >
            {[15, 24, 30, 45, 60, 90, 120].map((v) => (
              <option key={v} value={v}>
                {v} FPS
              </option>
            ))}
          </select>
        </label>
        <label>
          {value.adaptive ? "비트레이트 상한" : "목표 비트레이트"} · {value.mbps} Mbps
          <input
            type="range"
            min="1"
            max={maxBitrateMbps}
            value={value.mbps}
            onChange={(e) => onChange({ ...value, mbps: +e.target.value })}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={value.adaptive}
            onChange={(e) => onChange({ ...value, adaptive: e.target.checked })}
          />
          회선 상태에 맞춰 비트레이트 자동 조절
        </label>
        {iPadViewer && (
          <label>
            <input type="checkbox" checked={value.preferHEVC}
              onChange={(e) => onChange({ ...value, preferHEVC: e.target.checked })} />
            H.265 우선 사용 · 다음 연결부터 적용
          </label>
        )}
        <label>
          <input type="checkbox" checked={value.preferAV1}
            onChange={(e) => onChange({ ...value, preferAV1: e.target.checked })} />
          AV1 시험 사용 · 다음 연결부터 적용
        </label>
        <label>
          인코더 프리셋
          <select
            value={value.preset}
            onChange={(e) => onChange({ ...value, preset: +e.target.value })}
          >
            <option value="1">P1 · 속도 우선</option>
            <option value="2">P2 · 균형</option>
            <option value="3">P3 · 화질 우선</option>
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={!forceHideCursor && !value.hideCursor}
            disabled={forceHideCursor}
            onChange={(e) =>
              onChange({ ...value, hideCursor: !e.target.checked })
            }
          />{" "}
          호스트 커서 표시
        </label>
      </div>
    </details>
  );
}
