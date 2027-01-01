import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { claudeCallback, type AgentLoginQuery, type LoginState } from "../../../../src/protocol/agent-login.ts";
import type { AgentSettings } from "../../../../src/protocol/agent-settings.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { PickerPopover } from "../../components/select-control.tsx";
import { commandId } from "../../shared/command-id.ts";
import { createCopyFeedback } from "../../shared/copy-feedback.ts";
import { machineError } from "../machines/types.ts";

const providers = { copilot: "GitHub", codex: "OpenAI", claude: "Claude" };
const failures = {
  expired: "Sign-in expired. Try again.",
  unavailable: "Could not start the CLI on this machine. Check its installation.",
  unsupported: "The CLI did not provide a supported sign-in link. Check its version and sign-in settings.",
  rejected: "The CLI could not complete sign-in. Check authorization and the machine’s credential store.",
};

export function AgentAccounts(props: {
  settings: AgentSettings; machineId: string; actions: ApplicationActions; online: boolean; disabled: boolean;
  active(value: boolean): void; complete(): void;
}) {
  const { agent } = props.settings;
  const machineId = props.machineId;
  const [state, setState] = createSignal<LoginState>();
  const [error, setError] = createSignal("");
  const label = () => props.settings.signedIn ? "Switch account" : "Sign in";
  const challenge = () => {
    const value = state();
    return value?.phase === "device" || value?.phase === "browser" ? value : undefined;
  };
  let attempt: { id: string; controller: AbortController } | undefined;
  let timer: number | undefined;
  function stop(cancel = true, message = "") {
    const previous = attempt;
    attempt = undefined;
    clearTimeout(timer);
    previous?.controller.abort();
    setError(message);
    setState(undefined);
    props.active(false);
    if (previous && cancel) {
      void props.actions.machineRequest(machineId, { operation: "agent-login", agent, id: previous.id, action: "cancel" })
        .catch(() => props.actions.notify("Could not confirm sign-in cancellation on the machine."));
    }
  }
  onCleanup(() => stop());
  createEffect(() => { if (!props.online) stop(); });

  async function request(action: AgentLoginQuery["action"], code?: string) {
    if (!props.online) return;
    if (action === "start") {
      if (attempt || props.disabled) return;
      attempt = { id: commandId(), controller: new AbortController() };
      setState({ phase: "starting" });
      setError("");
      props.active(true);
    }
    const current = attempt;
    if (!current) return;
    clearTimeout(timer);
    if (action === "submit") {
      current.controller.abort();
      current.controller = new AbortController();
      setState({ phase: "finishing" });
    }
    const { signal } = current.controller;
    try {
      const reply = await props.actions.machineRequest(machineId, {
        operation: "agent-login", agent, id: current.id, action, ...(code && { code }),
      }, signal);
      if (signal.aborted || attempt !== current) return;
      if (reply.operation !== "agent-login" || reply.agent !== agent || reply.id !== current.id) throw new Error();
      const next = reply.state;
      if (next.phase === "complete" || next.phase === "failed" || next.phase === "cancelled") {
        stop(false, next.phase === "failed" ? failures[next.reason] : "");
        if (next.phase === "complete") props.complete();
        return;
      }
      setState(next);
      timer = window.setTimeout(() => void request("status"), next.phase === "starting" ? 500 : 2000);
    } catch (failure) {
      if (signal.aborted || attempt !== current) return;
      stop(true, machineError(failure));
    }
  }
  return <section class="agent-accounts" aria-label="Accounts">
    <div class="agent-account-heading">
      <div class="preference-copy">
        <h3 class="preference-label">Accounts</h3>
        <Show when={!props.settings.accounts?.length}>
          <p class="field-help" role="status">{props.settings.apiAuth ? "Using an API key" :
            props.settings.signedIn === true ? "Signed in" : props.settings.signedIn === false ? "Not signed in" : "Account status unavailable"}</p>
        </Show>
      </div>
      <Show when={props.settings.access === "account"}>
        <PickerPopover label={label()} trigger={label()} class="button secondary" placement="bottom-end"
          contentLabel={`${providers[agent]} sign-in`} contentClass="context-menu agent-sign-in"
          open={!!state() || !!error()} disabled={props.disabled || !props.online}
          onOpenChange={open => open ? void request("start") : stop()}>
          {close => <Show when={challenge()} fallback={<>
            <Show when={error()} fallback={
              <LoadingPlaceholder label={state()?.phase === "starting" ? "Starting sign-in" : "Waiting for confirmation"} />
            }>{message => <p class="field-help" role="alert">{message()}</p>}</Show>
            <div class="agent-authorization-actions">
              <CancelSignIn close={close} />
              <Show when={error()}>
                <Button class="button primary" type="button" onClick={() => void request("start")}>Try again</Button>
              </Show>
            </div>
          </>}>{value => <SignInChallenge provider={providers[agent]} challenge={value()} close={close}
            submit={code => void request("submit", code)} />}</Show>}
        </PickerPopover>
      </Show>
    </div>
    <Show when={props.settings.accounts?.length}>
      <ul class="agent-account-list" aria-label="Signed-in accounts">
        <For each={props.settings.accounts}>{account =>
          <li class="agent-account">
            <Icon name="user" />
            <div class="agent-identity">
              <span>{account.login}</span>
              <Show when={account.host}><span class="field-help">{account.host}</span></Show>
            </div>
            <Show when={account.active}><span class="agent-current"><Icon name="check" />Current</span></Show>
          </li>
        }</For>
      </ul>
    </Show>
  </section>;
}

function CancelSignIn(props: { close(): void }) {
  return <Button class="button secondary" type="button" aria-label="Cancel sign-in" onClick={props.close}>Cancel</Button>;
}

function SignInChallenge(props: {
  provider: string; challenge: Extract<LoginState, { phase: "device" | "browser" }>; close(): void; submit(code: string): void;
}) {
  const copy = createCopyFeedback();
  const deviceCode = () => props.challenge.phase === "device" ? props.challenge.code : undefined;
  const manual = () => props.challenge.phase === "browser" && claudeCallback(props.challenge.url) === "manual";
  let input!: HTMLInputElement;
  function submit() {
    const code = input.value.trim();
    if (!code) return;
    input.value = "";
    props.submit(code);
  }
  return <>
    <div class="agent-authorization-intro">
      <p class="field-help" role="status">{deviceCode() ? `Enter this code on ${props.provider}.`
        : manual() ? "Authorize in your browser, then paste the code below." : "Open this link on the selected machine to finish sign-in."}</p>
      <Show when={deviceCode()}>{code => <>
        <Button type="button" class="button secondary" aria-label="Copy sign-in code" onClick={() => void copy.copy(code())}>
          <code>{code()}</code><Icon name={copy.state() === "copied" ? "check" : "copy"} />
        </Button>
      </>}</Show>
    </div>
    <Show when={copy.state() === "failed"}><span class="field-help" role="alert">Copy failed. Enter the code manually.</span></Show>
    <div class="agent-authorization-actions">
      <CancelSignIn close={props.close} />
      <a class="button primary" href={props.challenge.url} rel="noopener noreferrer" target="_blank">
        Open {props.provider}<Icon name="external-link" />
      </a>
    </div>
    <Show when={manual()}>
      <div class="agent-authorization-actions form-field">
        <input ref={input} type="password" aria-label="Authorization code" placeholder="Authorization code" autocomplete="off"
          maxlength={769} spellcheck={false} onKeyDown={event => {
            if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); submit(); }
          }} />
        <Button class="button secondary" type="button" onClick={submit}>Continue</Button>
      </div>
    </Show>
  </>;
}
