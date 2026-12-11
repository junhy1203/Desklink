import { defaultCodec, iPadViewer, minBitrateMbps, maxBitrateMbps, maxPlayoutDelayMs, type Options } from "./cloud";
import { DockDetails, ScrubField, Segments } from "./dock-ui";
import type { ReactNode } from "react";

export const transmissionResolutions = [
  ["auto", "수신 기기에 맞춤"], ["native", "호스트 원본"], ["1280x720", "720p"],
  ["1920x1080", "1080p"], ["2360x1640", "2360 × 1640"], ["2560x1440", "1440p"], ["3840x2160", "4K"],
] as const;

export function ResolutionSetting({ value, change }: { value: string; change: (next: string) => void }) {
  return <label className="dockSetting">전송 해상도<select value={value} onChange={event => change(event.target.value)}>
    {transmissionResolutions.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
  </select></label>;
}

export function QualityPanel({ value, onChange, showResolution = true, children }: {
  value: Options; onChange: (v: Options) => void; showResolution?: boolean; children?: ReactNode;
}) {
  const codecs = iPadViewer ? [["auto","자동"],["h264","H.264"],["h265","H.265"],["av1","AV1"]] as const
    : [["auto","자동"],["h264","H.264"],["av1","AV1"]] as const;
  return <>
    {showResolution && <ResolutionSetting value={value.resolution} change={resolution => onChange({...value, resolution})}/>}
    <div className="dockNumbers">
      <ScrubField label="프레임 상한" unit="FPS" value={value.fps} min={15} max={120} step={5} change={fps => onChange({...value, fps})}/>
      <ScrubField label="목표 비트레이트" unit="Mbps" value={value.mbps} min={minBitrateMbps} max={maxBitrateMbps} step={10} change={mbps => onChange({...value, mbps})}/>
    </div>
    {children}
    <DockDetails title="고급 영상 설정" iconOnly>
      <ScrubField label="재생 지연 상한" unit="ms" value={value.playoutDelayMs} min={0} max={maxPlayoutDelayMs} step={10}
        change={playoutDelayMs => onChange({...value, playoutDelayMs})}/>
      <Segments label="코덱 · 다음 연결부터 적용" options={codecs} value={value.codec ?? defaultCodec(value)}
        change={codec => onChange({...value, codec, preferHEVC:codec === "auto" || codec === "h265", preferAV1:codec === "av1"})}/>
      <ScrubField label="인코더 프리셋" unit="" min={1} max={3} value={value.preset}
        stops={["P1 · 속도","P2 · 균형","P3 · 화질"]} change={preset => onChange({...value, preset})}/>
    </DockDetails>
  </>;
}
