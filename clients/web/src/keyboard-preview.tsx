import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Icon, Logo } from "./design";
import { FloatingControl } from "./floating-control";
import { closedKeyboard, KeyboardLauncher, modifierNames, VirtualKeyboard, type KeyboardPanelState, type KeyboardPlacement, type VirtualStroke } from "./virtual-keyboard";
import "./keyboard-preview.css";

export function KeyboardPreview() {
  const stage = useRef<HTMLElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const keyboardButton = useRef<HTMLButtonElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [capsLock, setCapsLock] = useState(false);
  const [korean, setKorean] = useState(false);
  const [settings, setSettings] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [panel, setPanel] = useState<KeyboardPanelState>(closedKeyboard);
  const [lastKey, setLastKey] = useState("");
  const [point, setPoint] = useState<{ x: number; y: number; type: string; count: number }>();

  useEffect(() => { document.title = "Desklink · 가상 키보드 테스트"; }, []);

  function choose(placement: KeyboardPlacement) {
    setPanel({ placement, open: true });
    setChoosing(false);
    keyboardButton.current?.focus();
  }

  function close() {
    setPanel(current => ({ ...current, open: false }));
    keyboardButton.current?.focus();
  }

  function touch(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.round((event.clientX - rect.left) / rect.width * 100);
    const y = Math.round((event.clientY - rect.top) / rect.height * 100);
    const type = event.pointerType === "touch" ? "터치" : event.pointerType === "pen" ? "펜" : "클릭";
    setPoint(previous => ({ x, y, type, count: (previous?.count ?? 0) + 1 }));
  }

  function input(stroke: VirtualStroke) {
    const area = editor.current;
    if (!area) return;
    const { code, modifiers, text } = stroke;
    if (code === "Lang1") {
      setKorean(!korean);
      setLastKey(korean ? "영문 입력" : "한글 입력");
      return;
    }
    if (code === "CapsLock") {
      setCapsLock(!capsLock);
      setLastKey(capsLock ? "Caps Lock 꺼짐" : "Caps Lock 켜짐");
      return;
    }
    const label = code === "Space" ? "Space" : text ?? code;
    const held = modifiers.map(modifier => modifierNames[modifier]);
    if (code === "Escape" && held.includes("Ctrl") && held.includes("Shift")) {
      setLastKey("작업 관리자 · Ctrl + Shift + Esc");
      return;
    }
    setLastKey([...held, label].join(" + "));
    if (held.includes("Ctrl")) {
      if (code === "KeyA") area.select();
      return;
    }
    if (held.includes("Alt") || held.includes("Win")) return;
    const { selectionStart: start, selectionEnd: end } = area;
    if (code === "Backspace") area.setRangeText("", start === end ? Math.max(0, start - 1) : start, end, "end");
    if (code === "Enter" || code === "Tab") area.setRangeText(code === "Enter" ? "\n" : "\t", start, end, "end");
    if (text !== undefined) area.setRangeText(text, start, end, "end");
  }

  return <main ref={stage} className="stage keyboardPreview" data-keyboard-controls="true"
    data-keyboard-docked={panel.open && panel.placement === "docked"}>
    <div className="sessionVideoSurface previewDesktop" onPointerDown={touch} aria-label="모의 Windows 화면">
      <header className="keyboardPreviewBar"><Logo size={24}/>Desklink</header>
      <section className="keyboardPreviewEditor" aria-label="Windows 입력 테스트">
        <header><Icon name="windows" size={17}/> Windows 입력 테스트</header>
        <textarea ref={editor} aria-label="키보드 입력 결과" readOnly placeholder="가상 키보드로 입력해 보세요." />
        <footer>
          <output aria-label="마지막 키">{lastKey ? "마지막 키 · " + lastKey : "키 입력 대기"}</output>
          <output aria-label="화면 터치">{point ? `${point.type} ${point.count}회 · ${point.x}%, ${point.y}%` : "화면 터치 대기"}</output>
        </footer>
      </section>
      {point && <i aria-hidden="true" className="previewTouchMark" style={{left: point.x + "%", top: point.y + "%"}} key={point.count}/>}
    </div>
    <FloatingControl stage={stage} control={settingsButton} video={video} expanded={settings}
      optical={false} toggle={() => {
        setPanel(current => ({ ...current, open: false }));
        setChoosing(false);
        setSettings(true);
      }}/>
    <KeyboardLauncher trigger={keyboardButton} optical={false} hidden={settings} choosing={choosing} state={panel}
      onToggle={() => setChoosing(!choosing)} onChoose={choose} onDismiss={() => setChoosing(false)}/>
    <VirtualKeyboard stage={stage} state={panel} korean={korean} capsLock={capsLock} onKey={input} onClose={close}/>
    {settings && <aside id="session-tools" className="keyboardPreviewSettings" aria-label="세션 설정" onKeyDown={e => {
      if (e.key === "Escape") setSettings(false);
    }}>
      <div>세션 설정<button className="deskIcon" aria-label="설정 닫기" onClick={() => setSettings(false)} autoFocus><Icon name="close"/></button></div>
      <button className="deskButton" onClick={() => {
        if (editor.current) editor.current.value = "";
        setLastKey("");
        setPoint(undefined);
      }}>테스트 입력 지우기</button>
    </aside>}
  </main>;
}
