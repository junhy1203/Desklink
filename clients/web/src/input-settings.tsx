export type InputOptions = {
  mode: "direct" | "pad" | "view";
  keyboard: boolean;
  reverse: boolean;
  sensitivity: number;
  layout: "physical" | "local";
  shortcut: {
    key: string;
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    win: boolean;
  };
};
export const inputDefaults: InputOptions = {
  mode: "direct",
  keyboard: true,
  reverse: false,
  sensitivity: 1.25,
  layout: "physical",
  shortcut: { key: "KeyD", ctrl: false, alt: false, shift: false, win: true },
};
export function InputPanel({
  value,
  change,
}: {
  value: InputOptions;
  change: (o: InputOptions) => void;
}) {
  return (
    <details className="settings inputSettings">
      <summary>입력 설정</summary>
      <div className="settingsGrid">
        <label>
          포인터 모드
          <select
            value={value.mode}
            onChange={(e) =>
              change({ ...value, mode: e.target.value as InputOptions["mode"] })
            }
          >
            <option value="direct">Windows 터치 · 손가락, 펜, 왼쪽 클릭</option>
            <option value="pad">마우스 커서 · 터치패드</option>
            <option value="view">보기 전용</option>
          </select>
        </label>
        {value.mode === "pad" && (
          <>
            <label>
              포인터 감도 · {value.sensitivity}×
              <input
                type="range"
                min=".5"
                max="3"
                step=".25"
                value={value.sensitivity}
                onChange={(e) =>
                  change({ ...value, sensitivity: Number(e.target.value) })
                }
              />
            </label>
            <p>손가락으로 포인터를 이동하고 한 번 탭해 클릭하세요.</p>
          </>
        )}
        <label className="switch">
          <input
            type="checkbox"
            disabled={value.mode === "view"}
            checked={value.keyboard}
            onChange={(e) => change({ ...value, keyboard: e.target.checked })}
          />
          키보드 입력 전달
        </label>
        <label>
          키보드 레이아웃
          <select
            value={value.layout}
            disabled={!value.keyboard || value.mode === "view"}
            onChange={(e) =>
              change({
                ...value,
                layout: e.target.value as InputOptions["layout"],
              })
            }
          >
            <option value="physical">호스트 자판 · 물리 키</option>
            <option value="local">수신 기기 자판 · 문자</option>
          </select>
        </label>
        <label className="switch">
          <input
            type="checkbox"
            disabled={value.mode === "view"}
            checked={value.reverse}
            onChange={(e) => change({ ...value, reverse: e.target.checked })}
          />
          휠 방향 반전
        </label>
      </div>
    </details>
  );
}
