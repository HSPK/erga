import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import {
  loopbackHost, previewAddress, previewPassword, previewShareList, previewShareTarget, samePreviewTarget,
  type PreviewShare, type PreviewShareRequest,
} from "../../../../src/protocol/browser-preview.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { closeDialog, openDialog, view } from "../../app/state.ts";
import { Button, DialogActions, EmptyState, Icon, LoadingPlaceholder, Modal } from "../../components/index.ts";
import { InventoryRow } from "../../components/inventory.tsx";
import { createCopyFeedback } from "../../shared/copy-feedback.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import "./share-dialog.css";

const dialogId = "preview-share-dialog";
type ShareTarget = PreviewShare["target"];
const [selection, setSelection] = createSignal<{ target: ShareTarget; path: string }>();
type Props = { request: ApplicationActions["previewShares"] };

export function shareableAddress(href?: string) {
  return href && loopbackHost.safeParse(previewAddress(href)?.hostname).success ? href : undefined;
}

export function openPreviewShares(machineId?: string, href?: string) {
  if (machineId && href) {
    const url = previewAddress(href);
    const target = url && previewShareTarget.safeParse({ machineId, host: url.hostname, port: Number(url.port || 80) });
    if (!url || !target?.success) return;
    setSelection({ target: target.data, path: url.pathname.slice(1) + url.search + url.hash });
  } else setSelection(undefined);
  openDialog(dialogId);
}

function label(target: ShareTarget) {
  const machine = view.machine.all.find(item => item.id === target.machineId);
  return `${machine?.alias || machine?.hostname || target.machineId} · ${target.host}:${target.port}`;
}

function generate() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(15)))).replaceAll("+", "-").replaceAll("/", "_");
}

function CopyField(props: { label: string; value: string }) {
  const feedback = createCopyFeedback();
  return <div class="share-field">
    <input aria-label={props.label} autocomplete="off" readonly value={props.value} onFocus={event => event.currentTarget.select()} />
    <Button type="button" class="button secondary" onClick={() => void feedback.copy(props.value)}>
      {feedback.state() === "copied" ? "Copied" : feedback.state() === "failed" ? "Retry copy" : `Copy ${props.label.toLowerCase()}`}
    </Button>
  </div>;
}

export function PreviewShareDialog(props: Props) {
  return <Modal id={dialogId} title={selection() ? "Share preview" : "Shared previews"} class="form-dialog"
    closeId="preview-share-close" initialFocus="preview-share-close">
    <Show when={view.signedIn && view.dialogs[dialogId]}><ShareForm request={props.request} /></Show>
  </Modal>;
}

function ShareForm(props: Props) {
  const initial = selection();
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const [target, setTarget] = createSignal(initial?.target);
  const [items, setItems] = createSignal<PreviewShare[]>();
  const [password, setPassword] = createSignal("");
  const [editing, setEditing] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const current = () => items()?.find(item => target() && samePreviewTarget(item.target, target()!));
  const close = () => closeDialog(dialogId);
  function edit() { setPassword(generate()); setEditing(true); setError(""); }
  async function send(query: PreviewShareRequest) {
    if (busy()) return;
    setBusy(true); setError("");
    try {
      const result = previewShareList.safeParse(await props.request(query));
      if (disposed) return;
      if (!result.success) throw new RequestFailure("protocol");
      setItems(result.data.shares);
      if (query.operation === "list" && target() && !current()) edit();
      if (query.operation === "create" || query.operation === "change") setEditing(false);
      if (query.operation === "stop") {
        setPassword("");
        if (initial) close();
        else setTarget(undefined);
      }
    } catch (cause) {
      setError(cause instanceof RequestFailure && cause.sourceMessage || failureMessage(cause));
    } finally { setBusy(false); }
  }
  onMount(() => void send({ operation: "list" }));
  function save() {
    const item = current(), selected = target();
    if (!selected || busy() || !editing()) return;
    if (!previewPassword.safeParse(password()).success) { setError("Use 12 to 128 characters."); return; }
    void send(item ? { operation: "change", id: item.id, revision: item.revision, password: password() }
      : { operation: "create", target: selected, password: password() });
  }
  function cancel() {
    if (busy()) return;
    if (!current()) { close(); return; }
    setPassword(""); setEditing(false); setError("");
  }
  return <form class="modal-form preview-share-form" autocomplete="off" aria-busy={busy()}
    onSubmit={event => { event.preventDefault(); save(); }}>
    <Show when={items()} fallback={<Show when={busy()} fallback={
      <Button type="button" class="button secondary" onClick={() => void send({ operation: "list" })}>Retry</Button>
    }><LoadingPlaceholder label="Loading shared previews" /></Show>}>
      <Show when={target()} fallback={
        <Show when={items()?.length} fallback={<EmptyState layout="inline" message="No shared previews" />}>
          <div class="inventory-list">
            <For each={items()}>{item =>
              <InventoryRow type="button" title={label(item.target)} leading={<Icon name="link" />}
                onClick={() => setTarget(item.target)} />
            }</For>
          </div>
        </Show>
      }>{selected => <>
        <strong class="share-target">{label(selected())}</strong>
        <Show when={editing()} fallback={
          <Show when={current()}>{item => <>
            <Show when={item().url} fallback={<p class="field-help">Preview domain disabled.</p>}>{url =>
              <CopyField label="Link" value={url() + (initial?.path ?? "")} />
            }</Show>
            <Show when={password()}>
              <CopyField label="Password" value={password()} />
              <p class="field-help">Copy the password before closing. It won’t be shown again.</p>
            </Show>
            <div class="dialog-actions">
              <Button type="button" class="button destructive" disabled={busy()}
                onClick={() => void send({ operation: "stop", id: item().id, revision: item().revision })}>Stop sharing</Button>
              <Button type="button" class="button secondary" disabled={busy()} onClick={edit}>Change password</Button>
            </div>
          </>}</Show>
        }>
          <div class="form-field">
            <label for="new-share-password">Share password</label>
            <div class="share-field">
              <input id="new-share-password" type="text" maxlength="128" autocomplete="off" autocapitalize="off" spellcheck={false}
                disabled={busy()} value={password()} onInput={event => setPassword(event.currentTarget.value)} />
              <Button class="button secondary" type="button" disabled={busy()} onClick={() => setPassword(generate())}>Generate</Button>
            </div>
          </div>
          <p class="field-help">{current() ? "Changing the password disconnects all visitors. The link stays the same." :
            "Anyone with the link and password can use the entire service on this port, including making changes, until you stop sharing."}</p>
          <DialogActions onSecondary={cancel} primaryType="submit" primaryLabel={current() ? "Save password" : "Create link"}
            primaryDisabled={busy()} />
        </Show>
      </>}</Show>
    </Show>
    <Show when={error()}><p class="field-help" role="alert">{error()}</p></Show>
  </form>;
}
