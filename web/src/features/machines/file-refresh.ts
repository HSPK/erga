// All visible file surfaces share one clock. A quiet resource backs off independently.
export const fileRefreshInterval = 15_000;
interface Watch {
  due: number; backoff: number; pending: boolean;
  interval(): number;
  read(): Promise<boolean | void | undefined>;
}
const watches = new Set<Watch>();
let timer: ReturnType<typeof setTimeout> | undefined;
let hiddenAt: number | undefined;

// Count only foreground time, including for reads that finish while hidden.
function now() { return hiddenAt ?? Date.now(); }

function schedule() {
  clearTimeout(timer);
  if (document.hidden) return;
  let due = Infinity;
  for (const watch of watches) if (!watch.pending) due = Math.min(due, watch.due);
  if (Number.isFinite(due)) timer = setTimeout(tick, Math.max(0, due - Date.now()));
}
function tick() {
  if (!document.hidden) for (const watch of watches) {
    if (watch.pending || watch.due > Date.now()) continue;
    watch.pending = true;
    void watch.read().then(changed => {
      watch.backoff = changed ? 1 : Math.min(4, watch.backoff * 2);
    }).finally(() => {
      watch.pending = false; watch.due = now() + watch.interval() * watch.backoff;
      schedule();
    });
  }
  schedule();
}
function visibilityChanged() {
  if (document.hidden) hiddenAt ??= Date.now();
  else if (hiddenAt !== undefined) {
    const elapsed = Date.now() - hiddenAt;
    for (const watch of watches) watch.due += elapsed;
    hiddenAt = undefined;
  }
  schedule();
}
export function watchFileResource(read: Watch["read"], immediate = false, interval = () => fileRefreshInterval) {
  if (!watches.size) {
    hiddenAt = document.hidden ? Date.now() : undefined;
    document.addEventListener("visibilitychange", visibilityChanged);
  }
  const watch = { read, interval, due: now() + (immediate ? 0 : interval()), backoff: 1, pending: false };
  watches.add(watch); schedule();
  return () => {
    watches.delete(watch);
    if (!watches.size) {
      document.removeEventListener("visibilitychange", visibilityChanged);
    }
    schedule();
  };
}
