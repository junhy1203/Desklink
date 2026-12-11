import { DockDetails, ScrubField, Segments, SlidingToggle } from "./dock-ui";

export type InputOptions = {
  mode: "auto" | "direct" | "game" | "view";
  reverse: boolean;
  sensitivity: number;
  layout: "physical" | "local";
};
export const inputDefaults: InputOptions = {
  mode: "auto",
  reverse: false,
  sensitivity: 1.25,
  layout: "physical",
};
export function InputPanel({
  value,
  change,
  cursorVisible,
  cursorLabel,
  cursorLocked,
  changeCursor,
}: {
  value: InputOptions;
  change: (o: InputOptions) => void;
  cursorVisible: boolean;
  cursorLabel: string;
  cursorLocked: boolean;
  changeCursor: (visible: boolean) => void;
}) {
  return <>
    <Segments label="포인터 모드" value={value.mode} options={[["auto","Auto"],["direct","터치"],["game","게임"],["view","보기 전용"]]} change={mode => change({...value,mode})}/>
    <SlidingToggle label={cursorLabel} checked={cursorVisible} disabled={cursorLocked} change={changeCursor}/>
    {value.mode === "game" && <ScrubField label="터치 시점 감도" unit="%" value={Math.round(value.sensitivity * 100)} min={50} max={300} step={5}
      change={percent => change({...value,sensitivity:percent / 100})}/>}
    <DockDetails title="고급 입력 설정" iconOnly>
      <div inert={value.mode === "view"}><Segments label="키보드 레이아웃" value={value.layout}
        options={[["physical","물리 키"],["local","문자 입력"]]} change={layout => change({...value,layout})}/></div>
      <SlidingToggle label="휠 방향 반전" disabled={value.mode === "view"} checked={value.reverse} change={reverse => change({...value, reverse})}/>
    </DockDetails>
  </>;
}
