import { For, Show, createComputed, createMemo, createSelector, createSignal, onCleanup } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import { Button, Icon } from "../../components/index.ts";
import { InventoryRow } from "../../components/inventory.tsx";
import { createInventoryPresence, inventoryDisclosure } from "../../components/inventory-disclosure.ts";
import { view, setView } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { moveProjectId, moveSessionId, sessionIndicator, SESSION_PAGE_SIZE } from "../../domain/model.ts";
import { favoriteKey, projectKey, type FavoriteTarget } from "../../../../src/protocol/favorites.ts";
import { animateProjectFlip, animateSessionFlip, sameOrder, startProjectDrag, startSessionDrag } from "../../shared/inventory-reorder.ts";
import { sidebarProjects } from "./sidebar-projects.ts";
import { searchMounts } from "./search-mounts.ts";
import { savedDrafts } from "./conversation-drafts.ts";
import { projectFolderName } from "../../domain/project-groups.ts";
import { ProjectLeading } from "../projects/identity.tsx";
import { AliasInput, sidebarRename } from "./inventory-aliases.tsx";

export interface SessionActionsProps { actions: Pick<ApplicationActions, "selectSession" | "toggleFavorite" | "openProject"> }
export interface SessionListProps extends SessionActionsProps { selectCreation(id: string): void; projectId?: string; viewport?: HTMLElement }

function sameProject(before: ProjectGroupData, after: ProjectGroupData) {
  // Row fields update through the store, so unchanged projects can skip list reconciliation.
  return before.path === after.path && before.label === after.label && before.machine === after.machine &&
    before.machineId === after.machineId && sameOrder(before.sessions, after.sessions);
}

function sharedNames<T extends { machineId: string }>(items: Iterable<T>, label: (item: T) => string | undefined) {
  const first = new Map<string, string>(), shared = new Set<string>();
  for (const item of items) {
    const name = label(item);
    if (!name) continue;
    if (!first.has(name)) first.set(name, item.machineId);
    else if (first.get(name) !== item.machineId) shared.add(name);
  }
  return shared;
}

function sameNames(before: Set<string>, after: Set<string>) {
  if (before.size !== after.size) return false;
  for (const name of before) if (!after.has(name)) return false;
  return true;
}

function createSessionSelection() {
  // Solid's createSelector scans all subscribed keys. Only notify the two affected rows.
  const rows = new Map<string, { selected: () => boolean; setSelected(value: boolean): void; count: number }>();
  let current = "";
  createComputed(() => {
    const next = view.page === "sessions" ? view.selectedId : "";
    if (next === current) return;
    rows.get(current)?.setSelected(false);
    rows.get(next)?.setSelected(true);
    current = next;
  });
  return (id: string) => {
    // During a project exit the same session may already be live in another group.
    let row = rows.get(id);
    if (!row) {
      const [selected, setSelected] = createSignal(id === current);
      row = { selected, setSelected, count: 0 };
      rows.set(id, row);
    }
    row.count++;
    onCleanup(() => {
      if (!--row.count) rows.delete(id);
    });
    return row.selected;
  };
}

export function SessionList(props: SessionListProps) {
  const groups = createMemo(() => sidebarProjects(props.projectId));
  const selectionFor = createSessionSelection();
  const selectedCreation = createSelector(() => view.activeCreation);
  const selectedProject = createSelector(() => view.page === "project" ? view.projectId : "");
  const drafts = createMemo(() => {
    const buckets = new Map<string, ReturnType<typeof savedDrafts>>();
    for (const draft of savedDrafts()) {
      const key = projectKey(draft.machineId, draft.cwd);
      const id = draft.cwd && groups().has(key) ? key : "";
      if (!buckets.has(id)) buckets.set(id, []);
      buckets.get(id)!.push(draft);
    }
    return buckets;
  });
  // A single visible machine needs no disambiguation or subscriptions to every session title.
  const multipleMachines = createMemo(() => {
    let first: string | undefined;
    for (const { machineId } of groups().values()) {
      first ??= machineId;
      if (machineId !== first) return true;
    }
    return false;
  });
  const emptyNames = new Set<string>();
  const projectNames = createMemo(() => multipleMachines() ? sharedNames(groups().values(), group => group.label) : emptyNames,
    undefined, { equals: sameNames });
  const machineNames = createMemo(() => multipleMachines() ? sharedNames(groups().values(), group => group.machine) : emptyNames,
    undefined, { equals: sameNames });
  const sessionNames = createMemo(() => multipleMachines()
    ? sharedNames(props.projectId ? view.projectSessions : view.registry.sessions, row => row.title) : emptyNames,
    undefined, { equals: sameNames });
  const groupIds = createMemo(() => [...groups().keys()], undefined, { equals: sameOrder });
  const mounted = searchMounts(() => props.viewport, groups, drafts);
  // Paging and search replace a window of results, not the projects themselves.
  const page = createMemo(() => !props.projectId && view.signedIn && !view.issueSidebar.active && !view.registry.filtered &&
    Math.max(1, Math.ceil(view.registry.sessions.length / SESSION_PAGE_SIZE)));
  const presence = createInventoryPresence(mounted, page, element => {
    if (element.contains(document.activeElement)) document.getElementById("sessions-tab")?.focus({ preventScroll: true });
  });
  const expanded = createMemo(() => new Set(view.expandedProjects));
  const [draggingId, setDraggingId] = createSignal<string | null>(null);
  const [draggingSessionId, setDraggingSessionId] = createSignal<string | null>(null);
  const draggingSession = createSelector(draggingSessionId);
  let suppressClick = false;

  function persistOrder() {
    document.dispatchEvent(new Event("abr:page-state"));
  }
  function suppressNextClick() {
    suppressClick = true;
    window.setTimeout(() => { suppressClick = false; }, 0);
  }
  function sessionBucketIds(projectId: string, starred: boolean) {
    const group = groups().get(projectId);
    return group ? group.sessions.filter(item => "generation" in item && item.starred === starred).map(item => item.id) : [];
  }
  function move(id: string, direction: -1 | 1) {
    const next = moveProjectId(groupIds(), view.projectOrder, id, direction);
    animateProjectFlip(document.getElementById("session-list"), () => setView("projectOrder", next));
    persistOrder();
  }
  function moveSession(projectId: string, sessionId: string, starred: boolean, direction: -1 | 1, container: HTMLElement | null) {
    const bucket = sessionBucketIds(projectId, starred);
    const next = moveSessionId(bucket, view.sessionOrder, sessionId, direction);
    animateSessionFlip(container, () => setView("sessionOrder", next));
    persistOrder();
  }
  function beginPointerDrag(id: string, event: PointerEvent) {
    if (view.registry.sort !== "manual") return;
    const list = document.getElementById("session-list");
    if (!list) return;
    startProjectDrag({
      event, id, list,
      getVisibleIds: groupIds,
      getSavedOrder: () => view.projectOrder,
      onOrderChange: next => setView("projectOrder", next),
      onComplete: changed => { if (changed) persistOrder(); },
      onDraggingChange: setDraggingId,
      onSuppressClick: suppressNextClick,
    });
  }
  function beginSessionDrag(projectId: string, sessionId: string, starred: boolean, event: PointerEvent) {
    if (view.registry.sort !== "manual") return;
    const container = (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>(".project-sessions");
    if (!container) return;
    startSessionDrag({
      event, id: sessionId, container,
      getBucketIds: () => sessionBucketIds(projectId, starred),
      getSavedOrder: () => view.sessionOrder,
      onOrderChange: next => setView("sessionOrder", next),
      onComplete: changed => { if (changed) persistOrder(); },
      onDraggingChange: setDraggingSessionId,
      onSuppressClick: suppressNextClick,
    });
  }

  return <>
  <Show when={!props.projectId}><For each={drafts().get("")}>{draft =>
    <InventoryRow class="session-card" data-draft-id={draft.id} title={`Draft · ${draft.cwd ? projectFolderName(draft.cwd) : "Home"}`}
      leading={<Icon name="compose" />} selected={selectedCreation(draft.id) && view.page === "sessions"}
      onClick={() => props.selectCreation(draft.id)} />
  }</For></Show>
  <For each={presence.items()}>{id => {
    if (typeof id !== "string") return <div class="project-group" aria-hidden="true" style={{
      height: `calc(${id.rows} * var(--row-step) + ${id.gaps} * var(--row-gap))`,
    }} />;
    // A removed group's subscriptions can run before its keyed row is disposed.
    const group = createMemo<ProjectGroupData, undefined>(previous => groups().get(id) ?? previous!, undefined, { equals: sameProject });
    const present = createMemo(() => groups().has(id));
    return <ProjectGroup group={group()} present={present()} mount={el => presence.mount(id, el)} projectId={props.projectId}
      collapsed={!props.projectId && !view.registry.filtered && !expanded().has(id)} actions={props.actions} selectCreation={props.selectCreation}
      sharedProject={projectNames().has(group().label)} sharedSessions={sessionNames()} sharedMachine={machineNames().has(group().machine ?? "")}
      drafts={drafts().get(id)} dragging={draggingId() === id}
      draggingSession={draggingSession} selectionFor={selectionFor} selectedCreation={selectedCreation} selectedProject={selectedProject(id)}
      shouldSuppressClick={() => suppressClick}
      onPointerDown={event => beginPointerDrag(id, event)}
      onMove={direction => move(id, direction)}
      onSessionPointerDown={(sessionId, starred, event) => beginSessionDrag(id, sessionId, starred, event)}
      onMoveSession={(sessionId, starred, direction, container) => moveSession(id, sessionId, starred, direction, container)} />;
  }}</For>
  </>;
}

function StarButton(props: { target: FavoriteTarget; label: string; actions: SessionActionsProps["actions"] }) {
  const busy = createMemo(() => view.favoriteBusy.includes(favoriteKey(props.target)));
  return <Button class="favorite-toggle" aria-label={`Unstar ${props.label}`}
    data-session-id={props.target.kind === "session" ? props.target.sessionId : undefined}
    aria-pressed="true" aria-busy={busy()} disabled={busy()}
    onClick={event => { event.stopPropagation(); void props.actions.toggleFavorite(props.target); }}>
    <Icon name="star" />
  </Button>;
}

type ProjectGroupData = ReturnType<typeof sidebarProjects> extends Map<string, infer Group> ? Group : never;
interface ProjectGroupProps extends SessionListProps {
  mount(element: HTMLElement): void;
  present: boolean;
  drafts: ReturnType<typeof savedDrafts> | undefined;
  group: ProjectGroupData;
  sharedProject: boolean;
  sharedSessions: Set<string>;
  sharedMachine: boolean;
  collapsed: boolean;
  dragging: boolean;
  draggingSession(id: string): boolean;
  selectionFor(id: string): () => boolean;
  selectedCreation(id: string): boolean;
  selectedProject: boolean;
  shouldSuppressClick: () => boolean;
  onPointerDown: (event: PointerEvent) => void;
  onMove: (direction: -1 | 1) => void;
  onSessionPointerDown: (sessionId: string, starred: boolean, event: PointerEvent) => void;
  onMoveSession: (sessionId: string, starred: boolean, direction: -1 | 1, container: HTMLElement | null) => void;
}
function ProjectGroup(props: ProjectGroupProps) {
  const collapsed = createMemo(() => props.collapsed);
  const rename = () => sidebarRename("project", props.group.id);
  const machine = () => props.group.machine || props.group.machineId;
  const identity = createMemo(() => props.sharedMachine
    ? props.group.sessions.find(row => "generation" in row)?.shortMachine ?? props.group.machineId
    : machine());
  const machineLabel = () => <span class="card-machine" title={`${machine()} · ${props.group.machineId}`}>
    <span class={props.sharedMachine ? "card-machine-id" : "card-machine-name"}>{identity()}</span>
  </span>;
  const disclosure = inventoryDisclosure(() => !collapsed(), () => !!view.registry.filtered);
  const toggle = () => {
    if (props.shouldSuppressClick() || view.registry.filtered) return;
    setView("expandedProjects", collapsed()
      ? [...view.expandedProjects, props.group.id].slice(-1000) : view.expandedProjects.filter(id => id !== props.group.id));
    document.dispatchEvent(new Event("abr:page-state"));
  };
  return <section ref={props.mount} class="project-group" data-project={props.group.path} data-machine-id={props.group.machineId}
    data-project-key={props.group.id} data-dragging={props.dragging || undefined}>
    <Show when={!props.projectId}>
    <div class="project-heading inventory-row-shell" onPointerDown={event => { if (!rename()) props.onPointerDown(event); }}
      data-selected={props.selectedProject || undefined}
        onKeyDown={event => {
          if (rename() || view.registry.sort !== "manual" || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
          event.preventDefault();
          props.onMove(event.key === "ArrowUp" ? -1 : 1);
          const trigger = event.target.closest("button");
          queueMicrotask(() => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }); });
        }}>
      <Button class="inventory-row project-toggle" aria-expanded={!collapsed()} aria-disabled={view.registry.filtered}
        aria-label={`${collapsed() ? "Expand" : "Collapse"} ${props.group.label}${props.sharedProject ? ` on ${identity()}` : ""}`} onClick={toggle}>
        <ProjectLeading id={props.group.id} /><Icon name="caret" />
      </Button>
      <Show keyed when={rename()} fallback={
        <Button class="inventory-row project-open" aria-current={props.selectedProject ? "page" : undefined}
          onClick={() => { if (!props.shouldSuppressClick()) props.actions.openProject(props.group.id); }}>
          <span class="project-name" ref={el => textHint(el, () => props.group.path)}>{props.group.label}</span>
          <Show when={props.sharedProject}>{machineLabel()}</Show>
        </Button>
      }>{edit => <div class="project-rename">
        <AliasInput controller={edit.controller} target={{ kind: "project", machineId: props.group.machineId, cwd: props.group.path }}
          title={props.group.label} sidebar={edit} />
      </div>}</Show>
    </div>
    </Show>
    <div ref={disclosure} class="inventory-list project-sessions fold-body">
    <For each={props.drafts}>{draft =>
      <InventoryRow class="session-card" data-draft-id={draft.id} title="Draft" leading={<Icon name="compose" />}
        selected={props.selectedCreation(draft.id) && view.page === "sessions"} onClick={() => props.selectCreation(draft.id)} />
    }</For>
    <For each={props.group.sessions}>{session => {
      if (!("generation" in session)) return <InventoryRow class="session-card" data-creating-id={session.id} title="New session"
        tooltip={session.cwd} indicator={{ state: "creating", label: "Creating" }} selected={props.selectedCreation(session.draftId ?? session.id)}
        onClick={() => props.selectCreation(session.draftId ?? session.id)} />;
      const selected = props.selectionFor(session.id);
      const sharedTitle = createMemo(() => props.sharedSessions.size > 0 && props.sharedSessions.has(session.title));
      // InventoryRow reads the action both for spacing and for the button itself.
      const action = createMemo(() => session.starred
        ? <StarButton target={{ kind: "session", sessionId: session.id }} label={`session ${session.title}`} actions={props.actions} />
        : undefined);
      return <InventoryRow class="session-card" data-session-id={props.present ? session.id : undefined} data-generation={session.generation}
        data-draft-state={session.draftState} selected={selected()}
        onClick={() => { if (!props.shouldSuppressClick()) props.actions.selectSession(session.id); }}
        onKeyDown={event => {
          if (view.registry.sort !== "manual" || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
          event.preventDefault();
          const trigger = event.currentTarget;
          props.onMoveSession(session.id, Boolean(session.starred), event.key === "ArrowUp" ? -1 : 1, trigger.closest<HTMLElement>(".project-sessions"));
          queueMicrotask(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }); });
        }}
        shellProps={{
          "data-session-key": session.id,
          get "data-dragging"() { return props.draggingSession(session.id) || undefined; },
          onPointerDown: event => props.onSessionPointerDown(session.id, Boolean(session.starred), event),
        }}
        title={session.title} indicator={sessionIndicator(session)}
        meta={sharedTitle() ? machineLabel() : undefined}
        data-starred={session.starred} data-state={session.statusTone}
        action={action()} />;
    }}</For></div>
  </section>;
}
