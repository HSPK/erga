import { createComputed, createEffect, createSignal, on, onCleanup } from "solid-js";
import { cancelDisclosure } from "../../components/disclosure.ts";
import { revealInventoryItem } from "../../components/inventory-disclosure.ts";

interface Issue { id: number; parentId?: number; status: string }
interface Filtered {
  scope: object;
  byId: Map<number, Issue>;
  matching: Set<number>;
  visible: Set<number>;
}

export function transferFocus(group: HTMLElement, targets: HTMLElement[]) {
  const active = document.activeElement;
  const listbox = active?.closest('[role="listbox"]');
  const owner = listbox && group.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(listbox.id)}"]`);
  const source = owner || active;
  const exiting = targets.find(target => target.contains(source));
  if (!exiting) return;
  const controls = Array.from(group.querySelectorAll<HTMLElement>(".quick-issue-status button"));
  const candidates = controls.filter(button => !button.closest("[inert]") &&
    !targets.some(target => target.contains(button)));
  const next = candidates.find(button => exiting.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)
    ?? candidates.at(-1) ?? (exiting !== group ? group.querySelector<HTMLElement>(".project-toggle") : null)
    ?? document.getElementById("sessions-tab");
  queueMicrotask(() => {
    const focused = document.activeElement;
    if (focused === document.body || focused === active || exiting.contains(focused)) next?.focus({ preventScroll: true });
  });
}

export function createIssueExits<T extends Filtered>(filtered: () => T) {
  // Publish membership and exits together so a row never unmounts before its collapse.
  const [presentation, setPresentation] = createSignal({ current: filtered(), leaving: [] as number[] });
  createComputed(on(filtered, next => {
    const { current: previous, leaving } = presentation();
    if (previous.scope !== next.scope || !next.visible.size) {
      setPresentation({ current: next, leaving: [] });
      return;
    }
    const ids = leaving.filter(id => next.byId.has(id) && !next.visible.has(id));
    // Keep only status-driven exits mounted. Typing a search or changing filters stays instant.
    for (const id of previous.matching) {
      const row = next.byId.get(id);
      if (!row || next.visible.has(id) || row.status === previous.byId.get(id)?.status) continue;
      ids.push(id);
    }
    setPresentation({ current: next, leaving: ids });
  }, { defer: true }));

  function finish(ids: Set<number>) {
    setPresentation(state => ({ current: state.current, leaving: state.leaving.filter(id => !ids.has(id)) }));
  }

  function mount(group: HTMLElement) {
    // Each branch owns its exit. A second completion must not restart the first.
    const running = new Map<HTMLElement, Set<number>>();
    function cancel(target: HTMLElement) {
      running.delete(target);
      cancelDisclosure(target);
      target.inert = false;
    }
    onCleanup(() => { for (const target of running.keys()) cancel(target); });
    createEffect(on(presentation, ({ current: { visible, byId }, leaving }) => {
      if (!visible.size) return;
      const targets = new Map<HTMLElement, Set<number>>();
      const missing = new Set<number>();
      for (const id of leaving) {
        // Collapse the highest disappearing ancestor, never a still-needed context row.
        let root = id;
        let parent = byId.get(root)?.parentId;
        while (parent && !visible.has(parent)) {
          root = parent;
          parent = byId.get(root)?.parentId;
        }
        let branch = group.querySelector<HTMLElement>(`[data-issue-order-id="${root}"]`);
        if (!branch) { missing.add(id); continue; }
        // Finishing the last sibling can also remove its group. Let the earlier
        // exit finish inside it rather than restoring that sibling to full height.
        for (const [target, ids] of running) {
          if (ids.has(id) && branch.contains(target)) { branch = target; break; }
        }
        if (!targets.has(branch)) targets.set(branch, new Set());
        targets.get(branch)!.add(id);
      }
      for (const target of running.keys()) if (!targets.has(target)) cancel(target);
      if (targets.size) transferFocus(group, [...targets.keys()]);
      for (const [target, ids] of targets) {
        const active = running.has(target);
        running.set(target, ids);
        if (active) continue;
        revealInventoryItem(target, false, () => finish(running.get(target)!));
      }
      if (missing.size) finish(missing);
    }));
  }
  return { presentation, mount };
}
