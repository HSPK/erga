import { createMemo, onMount, Show } from "solid-js";
import { view } from "../../app/state.ts";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { UsageMeter } from "../../components/usage-meter.tsx";
import { sessionToolsView } from "./controller.ts";
import type { ApplicationActions } from "../../app/contracts.ts";

const number = (value: number) => value > 0 && value < .001 ? "<0.001" : value.toLocaleString(undefined, { maximumFractionDigits: 3 });
const unit = (value?: string) => value && value !== "unknown" ? value.replaceAll("_", " ") : "";
export function QuotaUsage(props: { actions: () => ApplicationActions }) {
  const slot = () => sessionToolsView.slots.quota;
  const data = () => { const value = slot().data; return value?.kind === "quota" ? value : undefined; };
  const available = () => sessionToolsView.available.includes("quota");
  const canRecheck = () => sessionToolsView.adapter === "extension";
  const loading = () => available() ? slot().loading : canRecheck() && Boolean(view.refreshing);
  const offline = () => view.target.statusState === "restarting" ? "Restarting…" : "Offline";
  const refresh = () => props.actions().sessionTools.refresh("quota");
  onMount(() => {
    if (sessionToolsView.online && !available() && canRecheck()) refresh();
  });
  const row = createMemo(() => {
    const rows = data()?.rows.filter(item => item.label === "GitHub Copilot · premium_interactions") ?? [];
    return rows.find(item => item.observation === "account_snapshot") ?? rows[0];
  });
  const usedPercent = createMemo(() => {
    const value = row();
    return value?.quantityKind === "authoritative_budget" && !value.unlimited && value.remainingPercentage !== undefined
      ? Math.max(0, Math.min(100, 100 - value.remainingPercentage)) : undefined;
  });
  return <section class="quota-usage" aria-label="Quota usage">
    <header class="usage-heading"><h3>Quota usage</h3><Button class="button icon-button quota-refresh" aria-label="Refresh quota"
      disabled={!sessionToolsView.online || loading() || !available() && !canRecheck()} aria-busy={loading()} onClick={refresh}><Icon name="refresh" /></Button></header>
    <Show when={!sessionToolsView.online || slot().error && available()}>
      <p class="field-help">{!sessionToolsView.online ? offline() : slot().error}</p>
    </Show>
    <Show when={sessionToolsView.online && loading() && (!available() || !data())}>
      <LoadingPlaceholder variant="inline" label="Loading quota usage" />
    </Show>
    <Show when={sessionToolsView.online && !available() && !loading()}>
      <p class="field-help">Quota is unavailable for this session.</p>
    </Show>
    <Show when={available()}>
      <Show when={data() && !row()}><p class="field-help">Quota not reported</p></Show>
      <Show when={row()}>{value =>
        <Show when={value().acquisition !== "failed" && value().acquisition !== "unavailable"} fallback={<p class="field-help">Unavailable</p>}>
          <Show when={usedPercent() !== undefined}>
            <UsageMeter label="Quota used" value={usedPercent()!} limit={100} />
          </Show>
          <Show when={value().used !== undefined || value().unlimited} fallback={
            <p class="usage-context-values">{value().available !== undefined
              ? `Available: ${number(value().available!)} ${unit(value().unit)}${value().quantityKind === "advisory_balance" ? " · Advisory" : ""}`
              : "Usage not reported"}</p>
          }>
            <p class="usage-context-values">{value().used === undefined ? "" : number(value().used!)}
              {value().unlimited ? `${value().used === undefined ? "" : " used · "}Unlimited` :
                value().limit === undefined ? " used" : ` / ${number(value().limit!)}`} {unit(value().unit)}</p>
          </Show>
          <Show when={value().access === "denied"}><p class="field-help">Access denied</p></Show>
          <Show when={value().resetAt !== undefined}><p class="field-help quota-reset">
            {value().resetEstimated ? "Estimated reset" : "Resets"}: {new Date(value().resetAt!).toLocaleString()}
          </p></Show>
        </Show>
      }</Show>
    </Show>
  </section>;
}
