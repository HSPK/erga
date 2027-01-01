import { createEffect, createSignal, on, onCleanup, Show } from "solid-js";
import { agentSettingsQuery, type Agent, type AgentSettings } from "../../../../src/protocol/agent-settings.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view, type MachineRow, type ModelOption } from "../../app/state.ts";
import { Button, LoadingPlaceholder, PreferenceRow } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { machineError } from "../machines/types.ts";
import { AgentAccounts } from "./agent-accounts.tsx";
import { SessionLaunchSettingsPanel } from "../sessions/launch-settings.tsx";

const protocols = {
  copilot: [{ value: "responses", label: "OpenAI Responses" }, { value: "completions", label: "Chat Completions" },
    { value: "anthropic", label: "Anthropic Messages" }],
  codex: [{ value: "responses", label: "OpenAI Responses" }],
  claude: [{ value: "anthropic", label: "Anthropic API key" }, { value: "bearer", label: "Bearer token" }],
};

export type AgentDraft = Pick<AgentSettings, "revision" | "access" | "baseUrl" | "model" | "protocol">;

function AgentSettingsLoading(props: { agent: Agent }) {
  return <>
    <div class="agent-accounts">
      <div class="agent-account-heading">
        <div class="preference-copy">
          <span class="preference-label">Accounts</span>
          <div class="agent-status-placeholder">
            <LoadingPlaceholder class="agent-status-progress" variant="overlay" label="Checking accounts" />
          </div>
        </div>
        <span class="agent-action-placeholder" />
      </div>
    </div>
    <div aria-hidden="true">
      <PreferenceRow label="Connection"><span class="agent-field-placeholder" /></PreferenceRow>
      <PreferenceRow label={props.agent === "copilot" ? "Copilot launch model" : "Default model"}
        description={props.agent !== "copilot" && <p class="field-help">CLI and new sessions</p>}>
        <span class="agent-field-placeholder" />
      </PreferenceRow>
    </div>
  </>;
}

export function AgentSettingsPanel(props: {
  agent: Agent; machine: MachineRow; actions: ApplicationActions;
  drafts: Map<string, AgentDraft>; models: ModelOption[]; modelsLoading: boolean; modelHint: string;
}) {
  const draftId = `${props.machine.id}:${props.agent}`;
  const [target, setTarget] = createSignal<{ machineId: string; agent: Agent }>();
  const [saved, setSaved] = createSignal<AgentSettings>();
  const [launchRevision, setLaunchRevision] = createSignal<string>();
  const [model, setModel] = createSignal("");
  const [access, setAccess] = createSignal<"account" | "api">("account");
  const [protocol, setProtocol] = createSignal<AgentSettings["protocol"]>("responses");
  const [url, setUrl] = createSignal("");
  const [remove, setRemove] = createSignal(false);
  const [enteredKey, setEnteredKey] = createSignal(false);
  const [testedModels, setTestedModels] = createSignal<string[]>([]);
  const [testError, setTestError] = createSignal("");
  const [testing, setTesting] = createSignal(false);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [signingIn, setSigningIn] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  let key: HTMLInputElement | undefined;
  let controller: AbortController | undefined;
  const current = () => target()?.machineId === props.machine.id && props.machine.connected && view.signedIn;
  const agent = () => props.agent;
  const copilotAccount = () => agent() === "copilot" && access() === "account";
  const needsTest = () => agent() !== "copilot" && access() === "api";
  const validModel = () => !needsTest() || testedModels().includes(model());
  const clearKey = () => { if (key) key.value = ""; setEnteredKey(false); };
  function resetTest() {
    setTestedModels([]);
    setTestError("");
  }
  const dirty = () => {
    const original = saved();
    return !!original && (model() !== original.model || access() !== original.access ||
      access() === "api" && (url() !== original.baseUrl || protocol() !== original.protocol || enteredKey() || remove()));
  };
  onCleanup(() => {
    controller?.abort();
    keepDraft();
    clearKey();
    setTarget(undefined);
  });
  createEffect(on(() => props.machine.connected, connected => {
    if (connected && !saved()) void load();
  }));

  function keepDraft() {
    const original = saved();
    if (!original || busy() || !dirty()) return;
    // Only non-secret edits can follow navigation within this settings page.
    props.drafts.set(draftId, { revision: launchRevision() ?? original.revision, access: access(), model: model(),
      baseUrl: url(), protocol: protocol() });
  }
  function display(value: AgentSettings) {
    clearKey(); resetTest(); setRemove(false); setError("");
    setModel(value.model); setUrl(value.baseUrl); setProtocol(value.protocol); setAccess(value.access);
    setSaved(value);
  }
  async function refreshRevision() {
    const binding = target(), original = saved();
    if (!binding || !original || !current()) return;
    // Copilot's settings revision includes the launch file, even for a later switch to Custom API.
    try {
      const reply = await props.actions.machineRequest(binding.machineId, { operation: "agent-settings", agent: "copilot" }, controller?.signal);
      if (target() === binding && saved() === original && reply.operation === "agent-settings" &&
          reply.agent === "copilot" && reply.access === original.access && reply.model === original.model &&
          reply.baseUrl === original.baseUrl && reply.hasKey === original.hasKey && reply.protocol === original.protocol) {
        setLaunchRevision(reply.revision);
      }
    } catch { /* Keep the last confirmed revision; a conflicting save will require a reload. */ }
  }
  async function testApi() {
    const binding = target(), original = saved();
    if (!binding || !original || !current() || busy() || access() !== "api") return;
    resetTest();
    const parsed = agentSettingsQuery.safeParse({ operation: "agent-settings", agent: binding.agent, test: {
      revision: original.revision, protocol: protocol(), baseUrl: url().trim(),
      ...(remove() ? { clearKey: true } : key?.value ? { apiKey: key.value } : {}),
    } });
    if (!parsed.success) { setTestError("Enter an HTTPS or loopback API URL."); return; }
    if (original.hasKey && !remove() && !key?.value && original.baseUrl !== url().trim()) {
      setTestError("Enter a new API key or remove the saved key before changing the endpoint."); return;
    }
    setBusy(true); setTesting(true);
    try {
      const reply = await props.actions.machineRequest(binding.machineId, parsed.data, controller?.signal);
      if (target() !== binding || !current()) return;
      if (reply.operation !== "agent-settings" || reply.agent !== binding.agent || reply.revision !== original.revision ||
          !reply.models?.length) { setTestError("No models available. Check the API settings."); return; }
      setTestedModels(reply.models);
      if (!reply.models.includes(model()) || original.access !== "api" || original.baseUrl !== parsed.data.test?.baseUrl ||
          original.protocol !== protocol()) setModel("");
    } catch (failure) {
      if (target() === binding) setTestError(machineError(failure));
    } finally {
      if (target() === binding) { setBusy(false); setTesting(false); }
    }
  }

  async function load(refresh = false) {
    controller?.abort();
    const signal = (controller = new AbortController()).signal;
    const machineId = props.machine.id, agent = props.agent;
    setTarget({ machineId, agent });
    clearKey();
    if (!refresh) setSaved(undefined);
    setRefreshing(refresh);
    setLaunchRevision(undefined); setRemove(false); setError(""); setBusy(false);
    try {
      const reply = await props.actions.machineRequest(machineId, { operation: "agent-settings", agent }, signal);
      if (signal.aborted) return;
      if (reply.operation !== "agent-settings" || reply.agent !== agent) { setError("Agent settings unavailable."); return; }
      display(reply);
      const draft = props.drafts.get(draftId);
      props.drafts.delete(draftId);
      if (draft?.revision === reply.revision) {
        setModel(draft.model); setUrl(draft.baseUrl); setProtocol(draft.protocol); setAccess(draft.access);
      }
    } catch (failure) {
      if (!signal.aborted) setError(machineError(failure));
    } finally { if (!signal.aborted) setRefreshing(false); }
  }
  async function save() {
    const binding = target(), original = saved();
    if (!binding || !original || !current() || busy() || signingIn() || !dirty() || !validModel()) return;
    const api = access() === "api";
    const change = {
      revision: launchRevision() ?? original.revision, model: model().trim(), access: access(), protocol: protocol(),
      baseUrl: api ? url().trim() : "",
      ...(api && remove() ? { clearKey: true } : api && key?.value ? { apiKey: key.value } : {}),
    };
    const parsed = agentSettingsQuery.safeParse({ operation: "agent-settings", agent: binding.agent, change });
    if (!parsed.success) {
      setError(api ? "Enter a model ID and an HTTPS or loopback API URL without credentials or query parameters." : "Enter a valid model ID.");
      return;
    }
    if (api && original.hasKey && original.baseUrl !== change.baseUrl && !parsed.data.change?.apiKey && !remove()) {
      setError("Enter a new key or remove the saved key before changing the endpoint."); return;
    }
    setBusy(true); setError(""); clearKey(); resetTest();
    try {
      const reply = await props.actions.machineRequest(binding.machineId, parsed.data);
      if (target() !== binding) return;
      if (reply.operation !== "agent-settings" || reply.agent !== binding.agent) { setError("Reload to confirm the changes."); return; }
      setLaunchRevision(undefined);
      display({ ...original, ...reply });
      if (reply.access === "account" && original.access === "api") await load();
    } catch (failure) {
      if (target() === binding) setError(machineError(failure));
    } finally { if (target() === binding) setBusy(false); }
  }

  return <div class="agent-settings">
    <Show when={!props.machine.connected}><p role="status" class="field-help">Machine is offline.</p></Show>
    <Show when={refreshing()}><LoadingPlaceholder variant="overlay" label="Refreshing accounts" /></Show>
    <form class="agent-form" autocomplete="off" inert={refreshing()} onSubmit={event => { event.preventDefault(); void save(); }}>
      <Show when={saved()} keyed fallback={
        <Show when={!error() && props.machine.connected}><AgentSettingsLoading agent={props.agent} /></Show>
      }>
        {settings => <>
          <AgentAccounts settings={settings} actions={props.actions} machineId={props.machine.id} online={current()}
            disabled={busy() || access() !== "account"} active={setSigningIn}
            complete={() => { keepDraft(); void load(true); }} />
          <PreferenceRow label="Connection" for="agent-access">
            <SelectControl id="agent-access" label="Connection" value={access()} disabled={busy() || signingIn()} contentClass="form-select-menu"
              options={[{ value: "account", label: "Official account" }, { value: "api", label: "Custom API" }]}
              onChange={value => {
                clearKey(); resetTest(); setRemove(false); setError("");
                if (value === "account" && settings.access === "api" && model() === settings.model) setModel("");
                if (value === "api" && agent() !== "copilot") setModel(settings.access === "api" ? settings.model : "");
                else if (value === "api" && settings.access === "api" && !model()) setModel(settings.model);
                setAccess(value === "api" ? "api" : "account");
              }} />
          </PreferenceRow>
          <Show when={access() === "api"}>
            <Show when={protocols[agent()].length > 1}>
              <PreferenceRow label="API format" for="agent-protocol">
                <SelectControl id="agent-protocol" label="API format" value={protocol()} disabled={busy()} contentClass="form-select-menu"
                  options={protocols[agent()]} onChange={value => { resetTest(); if (value) setProtocol(value as AgentSettings["protocol"]); }} />
              </PreferenceRow>
            </Show>
            <PreferenceRow label="Base URL" for="agent-url">
              <input id="agent-url" type="url" value={url()} placeholder={agent() === "claude" ? "https://example.com" : "https://example.com/v1"}
                onInput={e => { resetTest(); setUrl(e.currentTarget.value); }} spellcheck={false} disabled={busy()} required />
            </PreferenceRow>
            <PreferenceRow label="API key" for="agent-key">
              <input id="agent-key" type="password" ref={key} disabled={remove() || busy()} spellcheck={false}
                onInput={event => { resetTest(); setEnteredKey(!!event.currentTarget.value); }}
                placeholder={settings.hasKey && !remove() ? "Saved · leave blank to keep" : "Optional for local providers"} />
            </PreferenceRow>
            <Show when={settings.hasKey}><PreferenceRow label="Remove saved key" for="agent-remove-key">
              <input id="agent-remove-key" type="checkbox" role="switch" checked={remove()} disabled={busy()}
                onChange={event => { clearKey(); resetTest(); setRemove(event.currentTarget.checked); }} />
            </PreferenceRow></Show>
          </Show>
          <Show when={settings.access === "api" && access() === "account"}>
            <p class="field-help">Saving removes the custom endpoint and saved key.</p>
          </Show>
          <Show when={!copilotAccount()} fallback={
            <Show when={settings.access === "account"}>
              <SessionLaunchSettingsPanel modelOnly machineId={props.machine.id} online={props.machine.connected}
                active actions={props.actions} models={props.models} modelsLoading={props.modelsLoading}
                modelHint={props.modelHint} onModelSaved={() => void refreshRevision()} />
            </Show>
          }>
            <PreferenceRow label="Default model" for="agent-model"
              description={<p class="field-help">CLI and new sessions</p>}>
              <Show when={needsTest()} fallback={
                <input type="text" id="agent-model" placeholder="CLI default" value={model()} spellcheck={false}
                  required={access() === "api"} disabled={busy()} onInput={e => setModel(e.currentTarget.value)} />
              }>
                <Button class="button secondary" type="button" disabled={!url().trim() || busy() || !current()}
                  onClick={() => void testApi()}>{testing() ? "Testing…" : "Test API"}</Button>
                <SelectControl id="agent-model" label="Default model" value={model() || undefined}
                  placeholder={testedModels().length ? "Choose a model" : model() || "Test API first"}
                  contentClass="form-select-menu" disabled={busy() || !testedModels().length} required
                  options={testedModels().map(value => ({ value, label: value }))} onChange={value => setModel(value ?? "")} />
              </Show>
              <Show when={testError()}>{message => <span class="field-help" role="alert">{message()}</span>}</Show>
            </PreferenceRow>
          </Show>
        </>}
      </Show>
      <Show when={error()}>
        <div class="agent-feedback">
          <p role="alert" class="field-help">{error()}</p>
          <Button class="button secondary" type="button" disabled={!current() || busy()} onClick={() => void load()}>Reload</Button>
        </div>
      </Show>
      <Show when={(dirty() || busy() && !testing()) && saved()}>{value => <div class="agent-actions">
        <Button type="button" class="button secondary" disabled={!dirty() || busy()} onClick={() => display(value())}>Cancel</Button>
        <Button type="submit" class="button primary" disabled={!dirty() || !current() || busy() || signingIn() || !validModel() || access() === "api" && !model().trim()}>Save</Button>
      </div>}</Show>
    </form>
  </div>;
}
