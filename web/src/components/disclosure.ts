import { motionMs } from "../shared/motion.ts";

function timing(open: boolean) {
  const style = getComputedStyle(document.documentElement);
  return {
    duration: motionMs(style.getPropertyValue(open ? "--fold-open" : "--fold-close")),
    easing: style.getPropertyValue("--ease-out").trim(),
  };
}

const folds = new WeakMap<HTMLElement, () => void>();

export function cancelDisclosure(body: HTMLElement) {
  folds.get(body)?.();
  folds.delete(body);
  body.removeAttribute("data-folding");
}

// In-flow sections resize between measurements. Floating surfaces only fade.
export function animateDisclosure(body: HTMLElement, open: boolean, options: {
  resize?: () => void; immediate?: boolean; settled?: () => void; collapseGap?: number;
}) {
  const { resize, immediate, settled } = options;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const transition = immediate || document.hidden || reduced.matches ? undefined : timing(open);
  if (!transition?.duration) {
    cancelDisclosure(body);
    resize?.();
    settled?.();
    return false;
  }

  // Start a reversal from the current frame, not the previous destination.
  const style = getComputedStyle(body);
  const closed = resize ? { height: "0px", opacity: "0", marginTop: "0px", marginBottom: `${-(options.collapseGap || 0)}px` } : { opacity: "0" };
  const frame = () => resize ? {
    height: `${body.getBoundingClientRect().height}px`, opacity: style.opacity,
    marginTop: style.marginTop, marginBottom: style.marginBottom,
  } : { opacity: style.opacity };
  const previous = folds.get(body);
  const from = open && !previous ? closed : frame();
  previous?.();
  if (resize) {
    body.setAttribute("data-folding", "");
    resize();
  }
  const animation = body.animate([from, open ? frame() : closed], { ...transition, fill: "both" });
  const listeners = new AbortController();
  const cancel = () => {
    listeners.abort();
    animation.cancel();
  };
  folds.set(body, cancel);
  const finish = () => {
    if (folds.get(body) !== cancel) return;
    cancelDisclosure(body);
    settled?.();
  };
  animation.onfinish = finish;
  reduced.addEventListener("change", finish, { signal: listeners.signal });
  document.addEventListener("visibilitychange", finish, { signal: listeners.signal });
  window.addEventListener("resize", finish, { signal: listeners.signal });
  return true;
}

const pendingUnmounts = new WeakMap<HTMLDetailsElement, number>();

// ::details-content transitions aren't exposed by getAnimations() in Chromium.
export function toggleLazyDetails(details: HTMLDetailsElement, mount: (open: boolean) => void) {
  clearTimeout(pendingUnmounts.get(details));
  pendingUnmounts.delete(details);
  const duration = timing(false).duration;
  if (details.open || !duration || matchMedia("(prefers-reduced-motion: reduce)").matches ||
      !CSS.supports("interpolate-size", "allow-keywords") || !CSS.supports("selector(details::details-content)")) {
    mount(details.open);
    return;
  }
  pendingUnmounts.set(details, window.setTimeout(() => {
    pendingUnmounts.delete(details);
    if (!details.open && details.isConnected) mount(false);
  }, duration));
}

const rowFolds = new WeakMap<HTMLElement, () => void>();

export function cancelRowDisclosure(container: HTMLElement) {
  rowFolds.get(container)?.();
}

// Virtual lists must commit their final geometry once. Move only mounted rows
// from their previous screen positions; never animate the measured row height.
export function prepareRowDisclosure(container: HTMLElement, open: boolean) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  if (reduced.matches || document.visibilityState !== "visible" || !container.clientWidth) {
    cancelRowDisclosure(container);
    return;
  }
  const before = new Map<Element, DOMRect>();
  for (const row of container.children) {
    if (!row.hasAttribute("inert")) before.set(row, row.getBoundingClientRect());
  }
  cancelRowDisclosure(container);
  return () => {
    if (!container.isConnected || !container.clientWidth || reduced.matches || document.visibilityState !== "visible") return;
    const options = { ...timing(open), id: "row-disclosure" };
    if (!options.duration) return;
    const animations: Animation[] = [];
    const bounds = container.getBoundingClientRect();
    const scale = bounds.width / container.offsetWidth || 1;
    const rows = Array.from(container.children, row => ({ row, rect: row.getBoundingClientRect(), old: before.get(row) }));
    const shift = (dy: number) => `0 ${dy / scale}px`;
    const clip = (bottom: number) => `inset(0 0 ${bottom / scale}px)`;
    let offset = 0;
    for (let i = 0; i < rows.length;) {
      const { row, rect, old } = rows[i];
      if (old) {
        before.delete(row);
        offset = old.top - rect.top;
        if (Math.abs(offset) >= .5) animations.push(row.animate([{ translate: shift(offset) }, { translate: "0 0" }], options));
        i++;
        continue;
      }
      // Reveal consecutive children as one section, clipped at the moving edge.
      let end = i + 1;
      while (end < rows.length && !rows[end].old) end++;
      const bottom = rows[end - 1].rect.bottom;
      for (; i < end; i++) {
        const child = rows[i];
        animations.push(child.row.animate([
          { translate: shift(offset), opacity: 0, clipPath: clip(child.rect.bottom - rect.top) },
          { translate: "0 0", opacity: 1, clipPath: clip(child.rect.bottom - bottom) },
        ], options));
      }
    }
    // Keep outgoing rows out of the virtual layout and the accessibility tree.
    // Reuse the detached nodes rather than duplicating IDs or loading content.
    let exit: HTMLElement | undefined;
    if (!open && before.size) {
      exit = document.createElement("div");
      exit.className = "fold-exit";
      exit.inert = true;
      let start = Infinity, end = -Infinity;
      for (const [row, rect] of before) {
        if (row.isConnected) continue;
        start = Math.min(start, rect.top);
        end = Math.max(end, rect.bottom);
        const slot = document.createElement("div");
        slot.style.top = `${(rect.top - bounds.top) / scale}px`;
        slot.append(row);
        exit.append(slot);
      }
      if (exit.childElementCount) {
        const preceding = rows.findLast(item => item.old && item.old.bottom <= start + .5);
        const movement = preceding ? preceding.rect.bottom - preceding.old!.bottom : 0;
        container.append(exit);
        animations.push(exit.animate([
          { opacity: 1, translate: "0 0", clipPath: clip(bounds.bottom - end) },
          { opacity: 0, translate: shift(movement), clipPath: clip(bounds.bottom - start) },
        ], options));
      }
    }
    if (!animations.length) return;
    // A suspended page can freeze the exit layer before animation.finished.
    const listeners = new AbortController();
    const stop = () => {
      listeners.abort();
      rowFolds.delete(container);
      exit?.remove();
      exit?.replaceChildren();
      for (const animation of animations) animation.cancel();
    };
    rowFolds.set(container, stop);
    const { signal } = listeners;
    reduced.addEventListener("change", stop, { signal });
    document.addEventListener("visibilitychange", stop, { signal });
    window.addEventListener("pagehide", stop, { signal });
    window.addEventListener("resize", stop, { signal });
    void Promise.allSettled(animations.map(item => item.finished)).then(() => {
      if (rowFolds.get(container) === stop) stop();
    });
  };
}
