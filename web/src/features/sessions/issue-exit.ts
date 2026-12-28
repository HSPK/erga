import { createComputed, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { animateDisclosure, cancelDisclosure } from "../../components/disclosure.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";

interface Issue { id: number; parentId?: number; status: string }
interface Filtered {
  byId: Map<number, Issue>;
  matching: Set<number>;
  visible: Set<number>;
}

export function createIssueExits<T extends Filtered>(filtered: () => T) {
  // Publish membership and exits together so a row never unmounts before its collapse.
  const [presentation, setPresentation] = createSignal({ current: filtered(), leaving: [] as number[] });
  const leaving = createMemo(() => presentation().leaving, [], { equals: sameOrder });
  createComputed(on(filtered, next => {
    const { current: previous, leaving } = presentation();
    const ids = leaving.filter(id => next.byId.has(id) && !next.visible.has(id));
    // Keep only status-driven exits mounted. Typing a search or changing filters stays instant.
    for (const id of previous.matching) {
      const row = next.byId.get(id);
      if (!row || next.visible.has(id) || row.status === previous.byId.get(id)?.status) continue;
      ids.push(id);
    }
    setPresentation({ current: next, leaving: ids });
  }, { defer: true }));

  function finish() {
    setPresentation(state => ({ current: state.current, leaving: [] }));
  }

  function mount(group: HTMLElement) {
    createEffect(on(leaving, ids => {
      if (!ids.length) return;
      const { visible, byId } = presentation().current;
      const targets = new Set<HTMLElement>();
      if (!visible.size) targets.add(group);
      else for (const id of ids) {
        // Collapse the highest disappearing ancestor, never a still-needed context row.
        let root = id;
        let parent = byId.get(root)?.parentId;
        while (parent && !visible.has(parent)) {
          root = parent;
          parent = byId.get(root)?.parentId;
        }
        const branch = group.querySelector<HTMLElement>(`[data-issue-order-id="${root}"]`);
        if (branch) targets.add(branch);
      }
      let remaining = targets.size;
      if (!remaining) { finish(); return; }
      for (const target of targets) {
        const parent = target.parentElement!;
        const gap = parent.childElementCount > 1 ? parseFloat(getComputedStyle(parent).rowGap) :
          parent.classList.contains("issue-branch") ? parseFloat(getComputedStyle(parent).marginTop) : 0;
        animateDisclosure(target, false, {
          immediate: document.hidden || !target.offsetHeight,
          resize: () => { target.inert = true; },
          collapseGap: gap,
          settled: () => { if (!--remaining) finish(); },
        });
        onCleanup(() => { cancelDisclosure(target); target.inert = false; });
      }
    }));
  }
  return { presentation, mount };
}
