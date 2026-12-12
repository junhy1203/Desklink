import { useEffect, useRef, useState, type RefObject } from "react";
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

// The playback watchdog already sees each presented frame. Wake just the
// visible surfaces from that callback, sharing one engine wakeup per sample.
type SessionLenses = { hosts: Set<HTMLElement>; nextPaint: number };
const sessionLenses = new WeakMap<HTMLVideoElement, SessionLenses>();

export function presentSessionGlass(video: HTMLVideoElement, now: number) {
  const lenses = sessionLenses.get(video);
  if (!lenses || now < lenses.nextPaint || document.hidden) return;
  lenses.nextPaint = now + 125;
  for (const host of lenses.hosts) {
    if (!host.closest("[data-panel-morphing]")) host.dispatchEvent(new Event("glass-measure"));
  }
}

/** Keep the semantic control and its CSS appearance available while the lens loads. */
export function Lens({ backdrop, video, disabled = false, optics }: {
  backdrop: string; video?: RefObject<HTMLVideoElement | null>; disabled?: boolean; optics?: GlassOptics;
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
  useEffect(() => {
    const source = video?.current;
    const host = marker.current?.parentElement;
    if (!source || !host || disabled || !visible || !source.requestVideoFrameCallback) return;
    let lenses = sessionLenses.get(source);
    if (!lenses) {
      lenses = { hosts: new Set(), nextPaint: 0 };
      sessionLenses.set(source, lenses);
    }
    lenses.hosts.add(host);
    return () => {
      lenses.hosts.delete(host);
      if (!lenses.hosts.size) sessionLenses.delete(source);
    };
  }, [video, visible, disabled]);
  return <><span aria-hidden="true" className="lensBacking" ref={marker}/>{visible && !disabled &&
    (!video || video.current?.requestVideoFrameCallback !== undefined) &&
    <GlassLayer material="clear" backdrop={backdrop} swell={false} pull={false} optics={optics}
      except={video ? ".sessionDrawer, .menuBackdrop, .menuBall" : ".appRoutes button, .hostRoutes button, .dockSegments label"}/>}</>;
}
