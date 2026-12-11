import { useLayoutEffect, useRef, useState } from "react";
import { GlassLayer, followGlass, type GlassOptics } from "./components/liquid-glass/glass-layer";
import { useOpticalControls } from "./glass";
import "./session-notices.css";

const noticeOptics: GlassOptics = {
  bendMode: "bezel", bendDepth: 0.44, refraction: 1.1, dispersion: 0.16, zoom: 1.1,
  tintColor: "#213b53", borderColor: "#c7e6fb", borderAlpha: 0.33,
  rimShine: 0.92, light: 0.85, cursorLight: false,
};
const selectionOptics: GlassOptics = {
  ...noticeOptics, tintColor: undefined, borderAlpha: 0,
  rimShine: 0, light: 0, rim: 0, reflection: 0, fresnel: 0, caustic: 0, shadow: 0,
};
const backdrop = { backdrop: ".stage", except: ".sessionNotices, .sessionDrawer, .menuBackdrop, .menuBall", pull: false };

function KeyboardSwitcher({ first, firstSelected, visible, displaced, optical }: {
  first: string; firstSelected: boolean; visible: boolean; displaced: boolean; optical: boolean;
}) {
  return <div className="sessionNoticePosition" data-visible={visible} data-displaced={displaced} aria-hidden="true">
    <div className="imeSwitcher" data-first={firstSelected}>
      <div className="imeSwitcherTrack sessionNoticeGlass" data-glass-host="">
        {optical && visible && <GlassLayer {...backdrop} tint={0.34} blur={2} swell={false} optics={noticeOptics}/>}
      </div>
      <div className="imeSelectionClip">
        <span className="imeSelection" data-glass-host="">
          {optical && visible && <GlassLayer {...backdrop} tint={0.69} slack={{ x: 47, fixedWidth: true }} swell={false} optics={selectionOptics}/>}
        </span>
      </div>
      <span className="imeLanguage">{first}</span>
      <span className="imeLanguage">A</span>
    </div>
  </div>;
}

export function SessionNotices({ korean, capsLock, keyboard, mouse, disableOptics }: {
  korean: boolean; capsLock: boolean; keyboard: string; mouse: string; disableOptics: boolean;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const optical = useOpticalControls() && !disableOptics;
  const capsNotice = keyboard === "caps-lock";
  const imeNotice = keyboard === "한글 입력" || keyboard === "영문 입력" || keyboard === "한/영 전환";
  const switching = capsNotice || imeNotice;
  const announcement = capsNotice ? (capsLock ? "Caps Lock 켜짐" : "Caps Lock 꺼짐") : keyboard;
  const message = switching ? "" : keyboard || mouse;
  const [lastMessage, setLastMessage] = useState("");
  if (message && message !== lastMessage) setLastMessage(message);

  useLayoutEffect(() => {
    if (optical && layer.current && (switching || message)) followGlass(layer.current);
  }, [capsLock, korean, capsNotice, imeNotice, message, optical]);
  return <>
    <div className="sessionNotices" ref={layer}>
      <KeyboardSwitcher first="한" firstSelected={korean} visible={imeNotice}
        displaced={capsNotice || Boolean(message)} optical={optical}/>
      <KeyboardSwitcher first="a" firstSelected={!capsLock} visible={capsNotice}
        displaced={imeNotice || Boolean(message)} optical={optical}/>
      <div className="sessionNoticePosition sessionMessagePosition" data-visible={Boolean(message)} data-displaced={switching} aria-hidden={!message}>
        <div className="sessionMessage sessionNoticeGlass" data-glass-host="">
          {optical && message && <GlassLayer {...backdrop} tint={0.42} blur={3} swell={false} optics={noticeOptics}/>}
          <span role="status">{message || lastMessage}</span>
        </div>
      </div>
    </div>
    <span className="srOnly" role="status">{switching ? announcement : ""}</span>
  </>;
}
