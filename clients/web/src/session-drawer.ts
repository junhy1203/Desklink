import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export const sessionTabs = [["display", "출력"], ["control", "입력"], ["network", "연결"]] as const;
type ToolPage = typeof sessionTabs[number][0];
export const sessionEase = "ease-in-out";
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function useDrawerMotion(open: boolean, closing: boolean, button: RefObject<HTMLButtonElement | null>,
  setClosing: (closing: boolean) => void) {
  const drawer = useRef<HTMLElement>(null);
  const motion = useRef<Animation | null>(null);

  useLayoutEffect(() => () => motion.current?.cancel(), []);
  useLayoutEffect(() => {
    const panel = drawer.current;
    const lens = button.current?.firstElementChild;
    const stage = panel?.offsetParent;
    if (!panel || !lens || !stage || reduceMotion()) {
      motion.current?.cancel();
      motion.current = null;
      if (closing) setClosing(false);
      return;
    }

    const collapseTo = lens.getBoundingClientRect();
    const origin = stage.getBoundingClientRect();
    const insetX = (panel.offsetWidth - collapseTo.width) / 2;
    const insetY = (panel.offsetHeight - collapseTo.height) / 2;
    const x = collapseTo.left - origin.left - panel.offsetLeft - insetX;
    const y = collapseTo.top - origin.top - panel.offsetTop - insetY;
    // Reveal the drawer without scaling the controls that measure their resting geometry on mount.
    const collapsed = {
      transform: `translate(${x}px, ${y}px)`,
      clipPath: `inset(${insetY}px ${insetX}px round ${Math.min(collapseTo.width, collapseTo.height) / 2}px)`,
      opacity: .12,
    };
    const expanded = { transform: "none", clipPath: "inset(-36px round 18px)", opacity: 1 };
    const style = getComputedStyle(panel);
    const start = motion.current
      ? { transform: style.transform, clipPath: style.clipPath, opacity: style.opacity }
      : open ? collapsed : expanded;
    motion.current?.cancel();
    const keyframes = open ? [
      { ...start, easing: sessionEase },
      { ...expanded, clipPath: "inset(0px round 18px)", offset: .8, easing: sessionEase },
      expanded,
    ] : [start, collapsed];
    const animation = panel.animate(keyframes, { duration: open ? 410 : 270, easing: open ? "linear" : sessionEase, fill: "both" });
    motion.current = animation;
    animation.onfinish = () => {
      if (motion.current !== animation) return;
      motion.current = null;
      if (!open) setClosing(false);
      else animation.cancel();
    };
  }, [open, closing, button, setClosing]);

  return drawer;
}

export function useDrawerPages(open: boolean) {
  const [page, setPage] = useState<ToolPage>("display");
  const [slide, setSlide] = useState<{ from: ToolPage; direction: number; height: string; scroll: number }>();
  const body = useRef<HTMLDivElement>(null);

  function select(next: ToolPage) {
    if (next === page) return;
    const scroller = body.current;
    if (open && scroller && !reduceMotion()) {
      const index = (key: ToolPage) => sessionTabs.findIndex(([tab]) => tab === key);
      setSlide({ from: page, direction: Math.sign(index(next) - index(page)), height: getComputedStyle(scroller).height, scroll: scroller.scrollTop });
    } else {
      setSlide(undefined);
      scroller?.scrollTo(0, 0);
    }
    setPage(next);
  }

  useLayoutEffect(() => {
    const scroller = body.current;
    if (!open || !slide || !scroller) {
      if (!open && slide) setSlide(undefined);
      return;
    }
    const incoming = scroller.querySelector<HTMLElement>(".dockPage:not([data-leaving])");
    const outgoing = scroller.querySelector<HTMLElement>(".dockPage[data-leaving]");
    scroller.scrollTop = 0;
    if (!incoming || !outgoing) {
      setSlide(undefined);
      return;
    }
    const options = { duration: 255, easing: sessionEase, fill: "both" } as const;
    const distance = slide.direction * 32;
    const enter = incoming.animate([{ transform: `translateX(${distance}%)`, opacity: 0 }, { transform: "none", opacity: 1 }], options);
    const leave = outgoing.animate([{ transform: "none", opacity: 1 }, { transform: `translateX(${-distance}%)`, opacity: 0 }], options);
    const animateHeight = (from: string, duration: number) =>
      scroller.animate([{ height: from }, { height: getComputedStyle(scroller).height }], { ...options, duration });
    let resize = animateHeight(slide.height, options.duration);
    let contentHeight = incoming.offsetHeight;
    // A monitor query or a lazy control can change the incoming page while it slides in.
    const observer = new ResizeObserver(() => {
      if (incoming.offsetHeight === contentHeight) return;
      contentHeight = incoming.offsetHeight;
      const from = getComputedStyle(scroller).height;
      resize.cancel();
      resize = animateHeight(from, Math.max(0, options.duration - Number(enter.currentTime)));
    });
    observer.observe(incoming);
    enter.onfinish = () => setSlide(undefined);
    return () => {
      observer.disconnect();
      enter.cancel();
      leave.cancel();
      resize.cancel();
    };
  }, [open, page, slide]);

  function pageProps(key: ToolPage) {
    const leaving = slide?.from === key;
    return {
      className: "dockPage",
      "data-leaving": leaving || undefined,
      "aria-hidden": leaving || undefined,
      inert: leaving || undefined,
      style: leaving ? { top: -slide.scroll } : undefined,
    };
  }

  return { body, page, select, shows: (key: ToolPage) => key === page || key === slide?.from, pageProps };
}
