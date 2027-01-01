import { createComputed, createSignal, on, onCleanup } from "solid-js";
import { view } from "../../app/state.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import type { sidebarProjects } from "./sidebar-projects.ts";

interface Spacer { rows: number; gaps: number }
const batchRows = 20;

export function searchMounts(viewport: () => HTMLElement | undefined, groups: () => ReturnType<typeof sidebarProjects>,
  drafts: () => Map<string, readonly unknown[]>) {
  const [items, setItems] = createSignal<(string | Spacer)[]>([], { equals: sameOrder });
  const mounted = new Map<string, number>();
  createComputed(on([groups, drafts, () => view.registry.filtered], ([projects, pending, filtered]) => {
    const port = viewport();
    if (!port || !filtered || !projects.size || view.issueSidebar.active || document.activeElement?.id !== "session-search") {
      mounted.clear();
      setItems([...projects.keys()]);
      return;
    }

    const blocks = Array.from(projects, ([id, group]) => ({
      id, rows: 1 + group.sessions.length + (pending.get(id)?.length ?? 0),
    }));
    const homeRows = pending.get("")?.length ?? 0;
    const totalRows = blocks.reduce((total, block) => total + block.rows, homeRows);
    // Reuse individual groups, never the entire prefix up to a surviving match.
    for (const id of mounted.keys()) if (!projects.has(id)) mounted.delete(id);
    for (const { id, rows } of blocks) if (mounted.get(id) !== rows) mounted.delete(id);
    function publish() {
      const slots: (string | Spacer)[] = [];
      let spacer: Spacer | undefined;
      for (const { id, rows } of blocks) {
        if (mounted.has(id)) {
          slots.push(id);
          spacer = undefined;
        } else {
          if (!spacer) {
            spacer = { rows: 0, gaps: -1 };
            slots.push(spacer);
          }
          spacer.rows += rows;
          spacer.gaps++;
        }
      }
      // Only the last project lacks the extra bottom gap between expanded groups.
      if (spacer) spacer.gaps--;
      setItems(slots);
      if (mounted.size === blocks.length) stop();
    }

    const reveal = () => {
      const style = getComputedStyle(port);
      const gap = parseFloat(style.getPropertyValue("--row-gap"));
      const step = parseFloat(style.getPropertyValue("--sidebar-row-height")) + gap;
      // Before layout the old scrollport may be only one row tall or scrolled
      // beyond the new results. Cover the clamped viewport in the same update.
      const height = Math.max(port.clientHeight, window.innerHeight);
      const extent = totalRows * step + (blocks.length - 2) * gap;
      const top = Math.min(port.scrollTop, Math.max(0, extent - height));
      let y = homeRows * step;
      for (const { id, rows } of blocks) {
        if (y > top + height) break;
        y += rows * step + gap;
        if (y >= top) mounted.set(id, rows);
      }
    };
    const onViewportChange = () => {
      const before = mounted.size;
      reveal();
      if (before !== mounted.size) publish();
    };

    let frame = 0;
    const resize = new ResizeObserver(onViewportChange);
    const stop = () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      port.removeEventListener("scroll", onViewportChange);
    };
    onCleanup(stop);
    let cursor = 0;
    function more() {
      let budget = batchRows;
      while (cursor < blocks.length && budget > 0) {
        const { id, rows } = blocks[cursor++];
        if (mounted.has(id)) continue;
        mounted.set(id, rows);
        budget -= rows;
      }
      publish();
      if (cursor < blocks.length && mounted.size < blocks.length) frame = requestAnimationFrame(more);
    }
    port.addEventListener("scroll", onViewportChange, { passive: true });
    resize.observe(port);
    reveal();
    publish();
    if (mounted.size < blocks.length) frame = requestAnimationFrame(() => { frame = requestAnimationFrame(more); });
  }));
  return items;
}
