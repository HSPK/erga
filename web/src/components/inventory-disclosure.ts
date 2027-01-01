import { createComputed, createEffect, createSignal, on, onCleanup } from "solid-js";
import { animateDisclosure, cancelDisclosure } from "./disclosure.ts";

function transition(body: HTMLElement, open: boolean, options: {
  change?: () => void; immediate?: boolean; settled?: () => void; collapseGap?: number;
}) {
  return animateDisclosure(body, open, {
    resize: options.change ?? (() => { body.inert = !open; }),
    immediate: options.immediate || !!body.parentElement?.closest("[inert]"),
    collapseGap: options.collapseGap,
    settled: options.settled,
  });
}

export function toggleInventorySection(body: HTMLElement, event: MouseEvent, change: () => void, settled?: () => void) {
  transition(body, body.inert, { change, immediate: !event.detail, settled });
}

// Keep lazy children mounted through the exit frame, including a mid-fold reversal.
export function createInventoryFold(expanded: () => boolean, change: (open: boolean) => void) {
  const [closing, setClosing] = createSignal(false);
  let body!: HTMLElement;
  return {
    ref: (element: HTMLElement) => { body = element; },
    mounted: () => expanded() || closing(),
    toggle(event: MouseEvent) {
      toggleInventorySection(body, event, () => {
        const open = !expanded();
        if (!open) setClosing(true);
        change(open);
        if (open) setClosing(false);
      }, () => setClosing(false));
    },
  };
}

// A removed list item consumes a parent gap as well as its own height.
export function revealInventoryItem(item: HTMLElement, open: boolean, settled?: () => void) {
  const parent = item.parentElement;
  const gap = parent && parent.childElementCount > 1 ? parseFloat(getComputedStyle(parent).rowGap) :
    parent?.classList.contains("fold-body") ? parseFloat(getComputedStyle(parent).marginTop) : 0;
  return transition(item, open, {
    immediate: !item.offsetHeight && !item.hasAttribute("data-folding"),
    collapseGap: gap, settled,
  });
}

// The logical list changes immediately. Retain only exiting keys in their old
// slots, so a reappearing item can reverse the same element's animation.
export function createInventoryPresence<T>(source: () => T[], scope: () => unknown, beforeExit: (element: HTMLElement) => void) {
  const [items, setItems] = createSignal<T[]>([]);
  const elements = new Map<T, HTMLElement>();
  const leaving = new Set<T>();
  const entering = new Set<T>();
  const opening = new Set<T>();
  let ready = false;

  function mount(key: T, element: HTMLElement) {
    elements.set(key, element);
    onCleanup(() => {
      cancelDisclosure(element);
      opening.delete(key);
      elements.delete(key);
    });
  }

  createComputed(on([source, scope], ([next, current], previous) => {
    const animate = ready && current !== false && current === previous?.[1] && !document.hidden;
    ready ||= next.length > 0;
    entering.clear();
    if (!animate) {
      for (const key of opening) {
        const element = elements.get(key);
        if (element) cancelDisclosure(element);
      }
      opening.clear();
      for (const key of leaving) {
        const element = elements.get(key);
        if (element) {
          cancelDisclosure(element);
          element.inert = false;
        }
      }
      leaving.clear();
      setItems(next);
      return;
    }

    const active = new Set(next);
    for (const key of next) {
      if (leaving.delete(key) || !elements.has(key)) entering.add(key);
    }
    const result = next.slice();
    const old = items();
    for (let i = 0; i < old.length; i++) {
      const key = old[i], element = elements.get(key);
      if (active.has(key) || !element) continue;
      if (!leaving.has(key)) {
        opening.delete(key);
        leaving.add(key);
        beforeExit(element);
        revealInventoryItem(element, false, () => {
          if (leaving.delete(key)) setItems(rows => rows.filter(row => row !== key));
        });
      }
      if (leaving.has(key)) result.splice(i, 0, key);
    }
    setItems(result);
  }));
  createEffect(on(items, () => {
    for (const key of entering) {
      const element = elements.get(key);
      if (!element) continue;
      opening.add(key);
      revealInventoryItem(element, true, () => opening.delete(key));
    }
    entering.clear();
  }));
  return { items, mount };
}

// The same fold runs for explicit toggles and for projects opened by a new
// session or issue. Restores and search-forced visibility are not user folds.
export function inventoryDisclosure(expanded: () => boolean, forced: () => boolean) {
  return (body: HTMLElement) => {
    body.inert = !expanded();
    createEffect(on([expanded, forced], ([open, filtered], previous) => {
      if (body.inert === !open && (!filtered || !body.hasAttribute("data-folding"))) return;
      transition(body, open, { immediate: filtered || previous?.[1] });
    }, { defer: true }));
    onCleanup(() => cancelDisclosure(body));
  };
}
