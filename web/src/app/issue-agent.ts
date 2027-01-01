import { batch, createEffect, on } from "solid-js";
import { projectKey } from "../../../src/protocol/favorites.ts";
import { issueSession, type Project } from "../../../src/protocol/projects.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import { isNetworkConstrained } from "../shared/network-profile.ts";
import type { RuntimeState, SessionTarget } from "./runtime-state.ts";
import { issueAgentOpen, isConversationPage, pendingIssueConversation, setView, view, type IssueConversation } from "./state.ts";

export function createIssueAgent(context: {
  state: RuntimeState;
  timeline: TimelineController;
  select(id: string, restored?: SessionTarget): void;
  refresh(): void;
}) {
  const { state } = context;
  let previous: SessionTarget | null = null;
  let cancelPreviewRead: (() => void) | undefined;
  let loadedProject: (() => Project | undefined) | undefined;

  function bindProject(read: () => Project | undefined) {
    loadedProject = read;
    return () => { if (loadedProject === read) loadedProject = undefined; };
  }

  function savedConversation(projectId: string, issueId: number) {
    return view.openIssueConversations.find(item => item.projectId === projectId && item.issueId === issueId);
  }

  function saveConversation(projectId: string, issueId: number, target: Omit<IssueConversation, "projectId" | "issueId"> | null) {
    setView("openIssueConversations", conversations => {
      const last = conversations.at(-1);
      if (target && last?.projectId === projectId && last.issueId === issueId && last.id === target.id &&
          last.generation === target.generation && last.panel === target.panel) return conversations;
      const next = conversations.filter(item => item.projectId !== projectId || item.issueId !== issueId);
      if (target) next.push({ projectId, issueId, ...target });
      else if (next.length === conversations.length) return conversations;
      return next.slice(-24);
    });
  }

  createEffect(() => {
    const agent = view.issueAgent;
    if (!agent || !issueAgentOpen() || !agent.generation || agent.status === "linking") return;
    const { projectId, issueId, id, generation } = agent;
    saveConversation(projectId, issueId, { id, generation, panel: view.sessionPanel });
  });

  // Never select a session from a cached link before project confirmation.
  function preview(target: IssueConversation) {
    cancelPreviewRead?.();
    const session = state.sessions.find(row => row.id === target.id && row.generation === target.generation &&
      projectKey(row.machineId, row.cwd) === target.projectId);
    cancelPreviewRead = session && state.authenticated && state.viewVisible && !state.signingOut && !isNetworkConstrained()
      ? context.timeline.prepareSelection(session) : undefined;
    if (view.pendingIssueConversation) setView("pendingIssueConversation", null);
    setView("pendingIssueConversation", { ...target });
    const pending = view.pendingIssueConversation;
    return () => {
      if (view.pendingIssueConversation !== pending) return false;
      setView("pendingIssueConversation", null);
      // Allow the confirming render or save callback to select the session first.
      if (cancelPreviewRead) queueMicrotask(cancelPreviewRead);
      cancelPreviewRead = undefined;
      return true;
    };
  }

  function dismissPreview() {
    const pending = pendingIssueConversation();
    if (!pending) return;
    cancelPreviewRead?.();
    cancelPreviewRead = undefined;
    saveConversation(pending.projectId, pending.issueId, null);
    setView("pendingIssueConversation", null);
  }

  function restore(projectId: string, issueId: number, project?: Project) {
    if (issueAgentOpen() || view.projectId !== projectId || view.projectRoute !== `/i/${issueId}`) return;
    const saved = savedConversation(projectId, issueId);
    if (!saved) return;
    if (!project) return preview(saved);
    if (!view.projectSessions.some(row => row.id === saved.id && row.generation === saved.generation) ||
        !project.plan?.issues.find(issue => issue.id === issueId)?.sessionIds.includes(saved.id)) {
      saveConversation(projectId, issueId, null);
      return;
    }
    open(issueId, saved.id, saved.generation, saved.panel);
  }

  function switchConversation(projectId: string, issueId: number, sessionId: string) {
    if (view.projectId !== projectId || view.projectRoute !== `/i/${issueId}`) return;
    const session = state.sessions.find(row => row.id === sessionId && projectKey(row.machineId, row.cwd) === projectId);
    if (!session) return;
    const saved = savedConversation(projectId, issueId);
    const panel = saved?.id === session.id && saved.generation === session.generation ? saved.panel ?? "" : "";
    // Hand off directly only within the confirmed project. Otherwise wait for normal restore.
    const project = loadedProject?.();
    if (view.issueAgent?.projectId === projectId && view.issueAgent.issueId !== issueId &&
        project && projectKey(project.machineId, project.cwd) === projectId &&
        issueSession(project.plan?.issues.find(issue => issue.id === issueId)) === sessionId &&
        view.projectSessions.some(row => row.id === sessionId && row.generation === session.generation)) {
      open(issueId, sessionId, session.generation, panel);
      return;
    }
    saveConversation(projectId, issueId, { id: session.id, generation: session.generation, panel });
  }

  function close() {
    const agent = view.issueAgent;
    if (!agent) return;
    const restore = previous;
    previous = null;
    batch(() => {
      if (issueAgentOpen()) saveConversation(agent.projectId, agent.issueId, null);
      setView("issueAgent", null);
      if (state.page !== "project" || !state.authenticated) return;
      state.revision++;
      setView("composerPanel", "");
      if (view.activeCreation === agent.id) setView("activeCreation", "");
      if (restore && state.selection?.id !== restore.id &&
          state.sessions.some(s => s.id === restore.id && s.generation === restore.generation)) {
        context.select(restore.id, restore);
      }
      context.refresh();
    });
  }

  createEffect(on(() => {
    const agent = view.issueAgent;
    return agent && (!issueAgentOpen() || !!agent.generation && (!isConversationPage(state.page) ||
      !view.projectSessions.some(row => row.id === agent.id && row.generation === agent.generation)));
  }, invalid => { if (invalid) close(); }));

  function open(issueId: number, id: string, generation: string, panel: IssueConversation["panel"] = "") {
    if (issueAgentOpen() && view.issueAgent?.id === id && view.issueAgent.generation === generation) return;
    if (state.page !== "project" || view.projectRoute !== `/i/${issueId}` ||
        generation && !state.sessions.some(s => s.id === id && s.generation === generation &&
          projectKey(s.machineId, s.cwd) === view.projectId)) return;
    if (!view.issueAgent) previous = state.selection;
    batch(() => {
      setView("pendingIssueConversation", null);
      setView("issueAgent", null);
      setView("issueAgent", { projectId: view.projectId, issueId, id, generation,
        status: generation ? "ready" : "draft" });
      if (generation) {
        context.select(id);
        setView("sessionPanel", panel);
      }
    });
  }

  function registered(draftId: string, target: SessionTarget) {
    if (!issueAgentOpen() || view.issueAgent?.id !== draftId || view.issueAgent.generation) return;
    batch(() => {
      setView("issueAgent", { id: target.id, generation: target.generation, status: "ready" });
      context.select(target.id);
      setView("sessionPanel", "");
    });
  }

  function returnToIssue() {
    close();
    const detail = document.getElementById("issue-detail");
    (detail?.querySelector<HTMLElement>(".issue-session-pill:enabled") ?? detail)?.focus({ preventScroll: true });
  }

  return { open, close, returnToIssue, preview, dismissPreview, restore, switchConversation, bindProject, registered };
}
