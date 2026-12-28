import { batch, createMemo, createSelector, createSignal, onCleanup } from "solid-js";
import { setView, view } from "../../app/state.ts";
import { reorderIds } from "../../domain/project-groups.ts";
import { animateIssueFlip, startIssueDrag } from "../../shared/inventory-reorder.ts";

interface Issue { id: number; parentId?: number }
interface MoveActions {
  canMoveUp: boolean;
  canMoveDown: boolean;
  move(direction: -1 | 1): void;
}

const moves = new WeakMap<Element, () => MoveActions | undefined>();

export function sidebarIssueMoves(target: Element | null) {
  const button = target?.closest("#sidebar-issues [data-issue-key]");
  return button && moves.get(button)?.();
}

export function createIssueOrder<T extends Issue>(project: string, rows: () => T[], priority: (a: T, b: T) => number) {
  const scope = (parent?: number) => `${project}:${parent ?? 0}`;
  const [preview, setPreview] = createSignal<[string, number[]]>();
  const [dragging, setDragging] = createSignal<string | null>(null);
  const isDragging = createSelector(dragging);
  const ranks = createMemo(() => {
    const slots = new Map<string, Map<number, number>>();
    if (view.issueSidebar.sort !== "Manual") return slots;
    const current = preview();
    for (const [key, ids] of current ? [...view.issueOrders, current] : view.issueOrders) {
      if (key.startsWith(`${project}:`)) slots.set(key, new Map(ids.map((id, index) => [id, index])));
    }
    return slots;
  });
  function compare(a: T, b: T) {
    const order = ranks().get(scope(a.parentId));
    return ((order?.get(a.id) ?? Infinity) - (order?.get(b.id) ?? Infinity)) || priority(a, b);
  }
  let suppressClick = false;
  let cancel: (() => void) | undefined;
  onCleanup(() => cancel?.());

  function row(id: number, parent: number | undefined, siblings: () => number[]) {
    const key = scope(parent);
    const visible = () => siblings().map(String);
    let button: HTMLButtonElement;
    const container = () => button.closest<HTMLElement>("[data-issue-order-id]")!.parentElement!;
    function fullOrder() {
      // Give the shared reorder helper all sibling slots, including filtered and paged-out issues.
      const current = preview();
      if (current?.[0] === key) return current[1].map(String);
      return rows().filter(item => item.parentId === parent).sort(compare).map(item => String(item.id));
    }
    function reorder(next: string[]) {
      setPreview([key, next.map(Number)]);
    }
    function commit(changed: boolean) {
      const current = preview();
      batch(() => {
        if (changed && current) setView("issueOrders", orders =>
          [...orders.filter(([name]) => name !== key), current].slice(-100));
        setPreview(undefined);
      });
      if (changed) document.dispatchEvent(new Event("abr:page-state"));
    }
    function move(direction: -1 | 1) {
      if (!button.isConnected || view.issueSidebar.sort !== "Manual") return;
      const ids = visible(), index = ids.indexOf(String(id)), target = ids[index + direction];
      if (index < 0 || !target) return;
      const next = reorderIds(ids, fullOrder(), String(id), target, direction < 0 ? "before" : "after", 2000);
      animateIssueFlip(container(), () => batch(() => { reorder(next); commit(true); }));
    }
    return {
      ref(element: HTMLButtonElement) {
        button = element;
        moves.set(button, () => {
          if (view.issueSidebar.sort !== "Manual") return;
          const ids = siblings(), index = ids.indexOf(id);
          if (index < 0 || ids.length < 2) return;
          return { canMoveUp: index > 0, canMoveDown: index < ids.length - 1, move };
        });
      },
      onKeyDown(event: KeyboardEvent) {
        if (view.issueSidebar.sort !== "Manual" || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        move(event.key === "ArrowUp" ? -1 : 1);
        queueMicrotask(() => button.focus({ preventScroll: true }));
      },
      onPointerDown(event: PointerEvent) {
        if (event.button !== 0 || !event.isPrimary) return;
        suppressClick = false;
        if (view.issueSidebar.sort !== "Manual" || siblings().length < 2) return;
        cancel?.();
        cancel = startIssueDrag({
          event, id: String(id), list: container(), getVisibleIds: visible, getSavedOrder: fullOrder,
          onOrderChange: reorder, onDraggingChange: setDragging,
          onSuppressClick: () => { suppressClick = true; },
          onComplete: changed => { cancel = undefined; commit(changed); },
        });
      },
    };
  }
  return { compare, row, isDragging, suppress: (event: MouseEvent) => event.detail > 0 && suppressClick };
}
