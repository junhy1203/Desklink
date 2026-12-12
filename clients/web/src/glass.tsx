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

/** Keep the semantic control and its CSS appearance available while the lens loads. */
export function Lens({ backdrop, video, disabled = false, optics }: {
  backdrop: string; video?: RefObject<HTMLVideoElement | null>; disabled?: boolean; optics?: GlassOptics;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [strained, setStrained] = useState(false);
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
    if (!source || !host || disabled || !visible || strained || !source.requestVideoFrameCallback) return;
    const drawer = host.closest(".dockDrawer");
    let lastPaint = 0, sampleStart = performance.now(), late = 0, frames = 0, handle = 0;
    let previousQuality = source.getVideoPlaybackQuality?.();
    let dropWindows = 0;
    const frame: VideoFrameRequestCallback = (now, metadata) => {
      frames++;
      if (now - metadata.expectedDisplayTime > 25) late++;
      if (now - sampleStart >= 1500) {
        const quality = source.getVideoPlaybackQuality?.();
        if (quality && previousQuality) {
          const total = quality.totalVideoFrames - previousQuality.totalVideoFrames;
          const dropped = quality.droppedVideoFrames - previousQuality.droppedVideoFrames;
          dropWindows = total >= 15 && dropped / total > .15 ? dropWindows + 1 : 0;
        }
        previousQuality = quality;
        if ((frames >= 8 && late / frames > .25) || dropWindows >= 2) { setStrained(true); return; }
        frames = late = 0;
        sampleStart = now;
      }
      // Wake the local lens for new video only. Keep the upstream continuous render loop off.
      if (now - lastPaint >= 125 && !drawer?.hasAttribute("data-panel-morphing")) {
        host.dispatchEvent(new Event("glass-measure"));
        lastPaint = now;
      }
      handle = source.requestVideoFrameCallback(frame);
    };
    handle = source.requestVideoFrameCallback(frame);
    return () => source.cancelVideoFrameCallback(handle);
  }, [video, visible, disabled, strained]);
  return <><span aria-hidden="true" className="lensBacking" ref={marker}/>{visible && !disabled && !strained &&
    (!video || video.current?.requestVideoFrameCallback !== undefined) &&
    <GlassLayer material="clear" backdrop={backdrop} swell={false} pull={false} optics={optics}
      except={video ? ".sessionDrawer, .menuBackdrop, .menuBall" : ".appRoutes button, .hostRoutes button, .dockSegments label"}/>}</>;
}
