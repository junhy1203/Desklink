import { useEffect, useRef, useState } from "react";
import { GlassLayer, type GlassOptics } from "./components/liquid-glass/glass-layer";
const reduced = matchMedia("(prefers-reduced-transparency: reduce), (forced-colors: active), (prefers-contrast: more)");
let hardware: boolean | undefined;
function supportsOptics() {
  if (hardware === undefined) {
    const probe = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
    hardware = Boolean(probe);
    probe?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return hardware;
}

export function prepareSessionGlass() {
  if (reduced.matches || !supportsOptics()) return;
  void Promise.allSettled([
    import("./components/liquid-glass/engine").then(({ getGlassEngine }) => getGlassEngine()),
    import("./components/liquid-glass/controls/glass/runtime").then(({ getGlassRuntime }) => getGlassRuntime()),
  ]);
}

export function useOpticalControls() {
  const [available, setAvailable] = useState(() => !reduced.matches && hardware === true);
  useEffect(() => {
    const sync = () => setAvailable(!reduced.matches && supportsOptics());
    sync();
    reduced.addEventListener("change", sync);
    return () => reduced.removeEventListener("change", sync);
  }, []);
  return available;
}

/** Keep the semantic control and its CSS appearance available while the lens loads. */
export function Lens({ backdrop, disabled = false, optics }: {
  backdrop: string; disabled?: boolean; optics?: GlassOptics;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const host = marker.current?.parentElement;
    if (!host || disabled) return;
    const drawer = host.closest(".dockDrawer");
    let onScreen = false;
    const sync = () => setVisible(onScreen && !drawer?.hasAttribute("data-panel-morphing") &&
      !document.hidden && !reduced.matches && supportsOptics());
    const observer = new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; sync(); });
    observer.observe(host);
    const motion = drawer && new MutationObserver(sync);
    if (drawer && motion) motion.observe(drawer, { attributeFilter: ["data-panel-morphing"] });
    reduced.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      motion?.disconnect();
      reduced.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [disabled]);
  return <><span aria-hidden="true" className="lensBacking" ref={marker}/>{visible && !disabled &&
    <GlassLayer material="clear" backdrop={backdrop} swell={false} pull={false} optics={optics}
      except={backdrop === ".stage" ? ".sessionDrawer, .menuBackdrop, .menuBall" : ".appRoutes button, .hostRoutes button, .dockSegments label"}/>}</>;
}
