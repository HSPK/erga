import type { TimelineItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { VirtualList } from "./virtual-list.ts";

export function visibleActivity(list: VirtualList<TimelineItem>) {
  return (key: string, members: readonly TimelineItem[]) => {
    // A group already in the list belongs to the user's explicit open/close state.
    if (list.positions.has(key)) return false;
    return members.some(member => {
      if (!list.mounted.has(member.key)) return false;
      const row = list.cache.get(member.key)?.wrapper;
      if (!row) return false;
      const bounds = row.getBoundingClientRect(), viewport = list.viewport.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    });
  };
}

// A preview opened mid-stream can start thousands of characters into the
// committed body. Its row offset alone cannot identify the paragraph in view.
function clippedReadingLine(list: VirtualList<TimelineItem>, from: string, to: string) {
  const body = list.cache.get(from)?.element?.querySelector(".markdown");
  if (!body || list.layoutAnchor()?.key !== from) return;
  const viewport = list.viewport.getBoundingClientRect();
  const middle = viewport.top + viewport.height / 2;
  const block = Array.from(body.children).find(child => child.getBoundingClientRect().bottom >= middle);
  if (!block?.textContent) return;
  const offset = block.getBoundingClientRect().top - body.getBoundingClientRect().top;
  return () => {
    const anchor = list.lastAnchor;
    const full = list.cache.get(to)?.element?.querySelector(".markdown");
    if (!full || list.following || anchor?.key !== to) return;
    const matches = Array.from(full.children).filter(child => child.isEqualNode(block));
    if (matches.length !== 1) return;
    const delta = matches[0].getBoundingClientRect().top - full.getBoundingClientRect().top - offset;
    const next = { ...anchor, offset: anchor.offset + delta * list.viewport.offsetHeight / viewport.height };
    list.draw(list.offset(next, false), 0, false, next);
  };
}

export function preserveStreamReading(t: TimelineController, rows: TimelineItem[]) {
  const { session, list } = t;
  if (!session || (session.adapter !== "codex" && session.adapter !== "claude")) return;
  const replacements = new Map<string, TimelineItem>();
  const previous = new Map<number, TimelineItem>();
  for (const key of list.mounted) {
    const index = list.positions.get(key);
    const item = index === undefined ? undefined : list.items[index];
    if (item?.event.type !== "assistant.message" || !item.messageText || item.replyGroup || item.speakerHeader) continue;
    if (session.adapter === "codex" || key.startsWith("preview:")) previous.set(item.sequence, item);
  }
  if (!previous.size) return;
  const preview = previous.get(0);
  const newest = preview ? list.items.findLast(item => item.sequence > 0 && !item.localCommandId)?.sequence ?? 0 : 0;
  let restore: (() => void) | undefined;
  for (const [index, item] of rows.entries()) {
    if (preview && item.isUserMessage && item.sequence > newest) break;
    if (item.event.type !== "assistant.message" || !item.messageText || item.replyGroup || item.speakerHeader) continue;
    const old = preview && item.sequence > newest ? preview : previous.get(item.sequence);
    if (!old?.messageText || old.event.sessionId !== item.event.sessionId || old.event.data.agentId !== item.event.data.agentId) continue;
    if (old.key === item.key) {
      // Keep one bounded preview while its leading text rolls off the stream.
      // Returning to the tail publishes the newest window instead.
      if (old === preview && old.event.generation === session.generation &&
          (item.event.data.contentOffset ?? 0) > (old.event.data.contentOffset ?? 0)) rows[index] = old;
      continue;
    }
    const offset = old === preview ? old.event.data.contentOffset ?? 0 : 0;
    const priorText = offset ? old.messageText.slice(1) : old.messageText;
    const nextText = item.messageText.slice(offset);
    const compact = item.event.data.contentTruncated && !item.messageDetailLoaded && !item.detailError;
    if (old === preview) {
      if (item.sequence <= newest || t.preview || old.event.generation !== session.generation) continue;
      // Preview IDs are not journal IDs. Match the text at its source offset.
      if (!nextText.startsWith(priorText) && !(compact && priorText.startsWith(nextText))) continue;
    } else if (old.event.generation !== item.event.generation) continue;

    // A compact revision can arrive before its full body. Avoid temporarily
    // shrinking a long reply to its first few lines during that read.
    if (compact && priorText.startsWith(nextText) && priorText.length > nextText.length) {
      t.messageRecovery.ensureItem(item);
      rows[index] = old;
      if (old === preview) break;
      continue;
    }
    if (offset) restore = clippedReadingLine(list, old.key, item.key);
    replacements.set(old.key, item);
    if (old === preview) break;
  }
  if (replacements.size) list.reconcileKeys(replacements);
  return restore;
}
