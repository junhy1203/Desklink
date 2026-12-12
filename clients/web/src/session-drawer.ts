import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export const sessionTabs = [["display", "출력", "computer"], ["control", "입력", "keyboard"], ["network", "연결", "link"]] as const;
type ToolPage = typeof sessionTabs[number][0];
export const sessionEase = "ease-in-out";
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function useAnchoredPanelMotion(open: boolean, closing: boolean, button: RefObject<HTMLButtonElement | null>,
  setClosing: (closing: boolean) => void) {
  const drawer = useRef<HTMLElement>(null);
  const motion = useRef<Animation | null>(null);
  const sizing = useRef<ResizeObserver | null>(null);
  const lastAnchor = useRef<DOMRect>(null);

  useLayoutEffect(() => () => {
    motion.current?.cancel();
    sizing.current?.disconnect();
  }, []);
  useLayoutEffect(() => {
    const panel = drawer.current;
    const lens = button.current?.querySelector(".sessionLens")?.getBoundingClientRect();
    if (lens && lens.width > 0 && lens.height > 0) lastAnchor.current = lens;
    const collapseTo = lastAnchor.current;
    const stage = panel?.offsetParent;
    if (!panel || !collapseTo || !stage || reduceMotion() || (!open && !closing)) {
      motion.current?.cancel();
      motion.current = null;
      sizing.current?.disconnect();
      panel?.removeAttribute("data-panel-morphing");
      if (closing) setClosing(false);
      return;
    }

    const finish = (animation: Animation) => {
      animation.onfinish = () => {
        if (motion.current !== animation) return;
        sizing.current?.disconnect();
        if (open) {
          motion.current = null;
          animation.cancel();
          panel.removeAttribute("data-panel-morphing");
        } else {
          setClosing(false);
        }
      };
    };

    const rate = open ? -1 : 1.2;
    const current = motion.current;
    if (current?.playState === "running") {
      finish(current);
      current.updatePlaybackRate(rate);
      return;
    }
    current?.cancel();
    sizing.current?.disconnect();

    const measure = () => {
      const { left, top, width, height } = panel.getBoundingClientRect();
      const cssTransform = getComputedStyle(panel).transform;
      if (cssTransform === "none") return { left, top, width, height };
      const transform = new DOMMatrixReadOnly(cssTransform);
      return { left: left - transform.m41, top: top - transform.m42,
        width: width / transform.a, height: height / transform.d };
    };
    function frames(box: ReturnType<typeof measure>, anchor: DOMRect): Keyframe[] {
      const scale = Math.min(1, anchor.width / box.width, anchor.height / box.height);
      const x = anchor.left + (anchor.width - box.width * scale) / 2 - box.left;
      const y = anchor.top + (anchor.height - box.height * scale) / 2 - box.top;
      return [
        { transform: "translate(0px, 0px) scale(1)", opacity: 1 },
        { transform: `translate(${x}px, ${y}px) scale(${scale})`, opacity: 0 },
      ];
    }
    // Keep layout, clipping, and backdrop painting out of the animation.
    const duration = 290;
    panel.setAttribute("data-panel-morphing", "");
    let box = measure();
    const animation = panel.animate(frames(box, collapseTo), {
      duration, easing: "cubic-bezier(.55, 0, .76, .34)", fill: "both",
    });
    motion.current = animation;
    animation.playbackRate = rate;
    if (open) {
      animation.currentTime = duration;
    }
    sizing.current = new ResizeObserver(() => {
      if (motion.current !== animation || !(animation.effect instanceof KeyframeEffect)) return;
      const next = measure();
      if (Math.abs(next.width - box.width) < .5 && Math.abs(next.height - box.height) < .5) return;
      box = next;
      animation.effect.setKeyframes(frames(box, collapseTo));
    });
    sizing.current.observe(panel);
    finish(animation);
  }, [open, closing, button, setClosing]);

  return drawer;
}

export function useDrawerPages(open: boolean) {
  return useSlidingPages<ToolPage>(open, "display", sessionTabs, "dockPage", "drawer");
}

export function useSlidingPages<Page extends string>(open: boolean, initial: Page, tabs: readonly (readonly [Page, ...unknown[]])[],
  className: string, scrolling: "drawer" | "window") {
  const [page, setPage] = useState(initial);
  const [slide, setSlide] = useState<{ from: Page; direction: number; height: string; scroll: number }>();
  const body = useRef<HTMLDivElement>(null);

  function select(next: Page, animate = true) {
    if (next === page) return;
    const scroller = body.current;
    if (animate && open && scroller && !reduceMotion()) {
      const index = (key: Page) => tabs.findIndex(([tab]) => tab === key);
      const scroll = scrolling === "window" ? window.scrollY : scroller.scrollTop;
      setSlide({ from: page, direction: Math.sign(index(next) - index(page)), height: getComputedStyle(scroller).height, scroll });
    } else {
      setSlide(undefined);
      if (scrolling === "window") window.scrollTo(0, 0);
      else scroller?.scrollTo(0, 0);
    }
    setPage(next);
  }

  useLayoutEffect(() => {
    const scroller = body.current;
    if (!open || !slide || !scroller) {
      if (!open && slide) setSlide(undefined);
      return;
    }
    const incoming = scroller.querySelector<HTMLElement>(`.${className}:not([data-leaving])`);
    const outgoing = scroller.querySelector<HTMLElement>(`.${className}[data-leaving]`);
    if (scrolling === "window") window.scrollTo(0, 0);
    else scroller.scrollTop = 0;
    if (!incoming || !outgoing) {
      setSlide(undefined);
      return;
    }
    const options = { duration: 255, easing: sessionEase, fill: "both" } as const;
    const distance = slide.direction * 32;
    const enter = incoming.animate([{ transform: `translateX(${distance}%)`, opacity: 0 }, { transform: "none", opacity: 1 }], options);
    const leave = outgoing.animate([{ transform: "none", opacity: 1 }, { transform: `translateX(${-distance}%)`, opacity: 0 }], options);
    let resize: Animation | undefined;
    let observer: ResizeObserver | undefined;
    if (scrolling === "drawer") {
      const animateHeight = (from: string, duration: number) =>
        scroller.animate([{ height: from }, { height: getComputedStyle(scroller).height }], { ...options, duration });
      resize = animateHeight(slide.height, options.duration);
      let contentHeight = incoming.offsetHeight;
      // A monitor query or a lazy control can change the incoming page while it slides in.
      observer = new ResizeObserver(() => {
        if (incoming.offsetHeight === contentHeight) return;
        contentHeight = incoming.offsetHeight;
        const from = getComputedStyle(scroller).height;
        resize?.cancel();
        resize = animateHeight(from, Math.max(0, options.duration - Number(enter.currentTime)));
      });
      observer.observe(incoming);
    }
    enter.onfinish = () => setSlide(undefined);
    return () => {
      observer?.disconnect();
      enter.cancel();
      leave.cancel();
      resize?.cancel();
    };
  }, [open, page, slide, className, scrolling]);

  function pageProps(key: Page) {
    const leaving = slide?.from === key;
    return {
      className,
      "data-leaving": leaving || undefined,
      "aria-hidden": leaving || undefined,
      inert: leaving || undefined,
      style: leaving ? { top: -slide.scroll } : undefined,
    };
  }

  return { body, page, select, shows: (key: Page) => key === page || key === slide?.from, pageProps };
}
