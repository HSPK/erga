import { Show, batch, createSignal, createUniqueId, onCleanup, onMount, type JSX } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { prepareRowDisclosure } from "../../components/disclosure.ts";
import type { TimelineItem } from "../../domain/model.ts";
import { BoundedCache } from "./state.ts";
import type { VirtualList } from "./virtual-list.ts";
import "./user-message-text.css";

const previewLines = 8;

export function createUserMessageText() {
  const expanded = new BoundedCache<string, boolean>(256);
  const measurements = new WeakMap<Element, (long: boolean) => void>();
  // Read all unclipped heights before adding controls to any virtual row.
  const observer = new ResizeObserver(entries => batch(() => {
    for (const { target, contentRect } of entries) {
      if (!contentRect.width) continue;
      const lineHeight = parseFloat(getComputedStyle(target).lineHeight);
      measurements.get(target)?.(contentRect.height > previewLines * lineHeight + 1);
    }
  }));

  return function UserMessageText(props: {
    entry: TimelineItem; list: VirtualList<TimelineItem>; part: number; children: JSX.Element;
  }) {
    const id = createUniqueId();
    const key = () => JSON.stringify([props.entry.event.sessionId, props.entry.key, props.part]);
    const [open, setOpen] = createSignal(expanded.peek(key()) === true);
    const [long, setLong] = createSignal(false);
    let body!: HTMLPreElement, text!: HTMLSpanElement;
    let followed = false;
    onMount(() => {
      measurements.set(text, setLong);
      observer.observe(text);
      onCleanup(() => {
        observer.unobserve(text);
        measurements.delete(text);
      });
    });

    function toggle() {
      const list = props.list, opening = !open();
      const play = prepareRowDisclosure(list.rows, opening);
      list.prepareLayout();
      if (opening) {
        // Keep the preview in place instead of following the newly revealed end.
        followed = list.following;
        list.following = false;
      } else if (list.pendingAnchor) {
        list.pendingAnchor = { ...list.pendingAnchor, clampToEnd: true };
      }
      if (opening) expanded.set(key(), true);
      else expanded.delete(key());
      setOpen(opening);
      list.refreshLayout();
      if (followed && list.distanceFromEnd <= 1) list.following = true;
      play?.();
    }

    return <>
      <pre ref={body} id={id} class="event-content user-message-text"
        style={{ "max-height": open() ? undefined : `${previewLines}lh` }}
        onFocusIn={event => {
          if (!open() && event.target.getBoundingClientRect().bottom > body.getBoundingClientRect().bottom) toggle();
        }}><span ref={text}>{props.children}</span></pre>
      <Show when={long()}>
        <Button type="button" class="button text-button compact user-message-toggle"
          aria-controls={id} aria-expanded={open()} onClick={toggle}>
          {open() ? "Show less" : "Show more"}<Icon name="chevron" />
        </Button>
      </Show>
    </>;
  };
}
