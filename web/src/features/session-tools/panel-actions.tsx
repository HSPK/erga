import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Show, createEffect, createSignal, on } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import type { BrowserTabActions } from "../browser/local-browser.tsx";
import { sessionToolsView, setTools } from "./controller.ts";
import { view } from "../../app/state.ts";

export interface PanelWindow {
  maximized: boolean;
  toggle(): void;
  close(): void;
}

export function PanelActions(props: {
  window?: PanelWindow;
  browser?: BrowserTabActions;
  search: boolean;
  searching: boolean;
  toggleSearch(): void;
  refreshable: boolean;
  refreshing: boolean;
  refreshDisabled: boolean;
  refresh(): void;
  collapse(): void;
}) {
  const [open, setOpen] = createSignal(false);
  const browser = () => view.sessionPanel === "browser";
  const expand = () => browser() && (sessionToolsView.stacked || sessionToolsView.browserExpanded);
  const collapseIcon = () => sessionToolsView.stacked ? "panel-top-close" :
    view.sessionPanelSide === "left" ? "panel-left-close" : "panel-right-close";
  const more = () => !!props.window || (browser()
    ? expand() || sessionToolsView.singlePanel || props.browser?.canClose
    : props.search && props.refreshable && !sessionToolsView.singlePanel);
  let focusSearch = false;
  createEffect(on(() => [view.page, view.sessionPanel, sessionToolsView.binding, view.projectRoute], () => setOpen(false)));
  return <>
    <Show when={more()} fallback={<>
      <Show when={props.search}>
        <Button id="session-tools-search-toggle" class="button icon-button" aria-label="Search session tools"
          aria-expanded={props.searching} aria-controls="session-tools-searchbar" data-active={props.searching}
          onClick={props.toggleSearch}><Icon name="search" /></Button>
      </Show>
      <Show when={props.refreshable}>
        <Button class="button icon-button" aria-label="Refresh session tools" disabled={props.refreshDisabled}
          aria-busy={props.refreshing} onClick={props.refresh}><Icon name="refresh" /></Button>
      </Show>
    </>}>
      <DropdownMenu modal={false} placement="bottom-end" gutter={4} open={open()} onOpenChange={setOpen}>
        <DropdownMenu.Trigger id="session-panel-actions" class="button icon-button" aria-label="Panel actions">
          <Icon name="ellipsis" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content class="context-menu" aria-label="Panel actions" ref={stabilizeMenuPointer}
            onEscapeKeyDown={event => event.stopPropagation()} onCloseAutoFocus={event => {
              if (!focusSearch) return;
              focusSearch = false;
              event.preventDefault();
              document.getElementById("session-tools-search")?.focus({ preventScroll: true });
            }}>
            <Show when={browser() && props.browser}>{tabs => <>
              <Show when={tabs().share}>{share =>
                <DropdownMenu.Item class="context-item" onSelect={() => share()()}>
                  <Icon name="link" />Share preview
                </DropdownMenu.Item>
              }</Show>
              <Show when={tabs().canAdd}>
                <DropdownMenu.Item class="context-item" onSelect={() => tabs().add()}>
                  <Icon name="plus" />New browser tab
                </DropdownMenu.Item>
              </Show>
              <Show when={tabs().canClose}>
                <DropdownMenu.Item class="context-item" onSelect={() => tabs().close()}>
                  <Icon name="close" />Close tab
                </DropdownMenu.Item>
              </Show>
            </>}</Show>
            <Show when={props.search}>
              <DropdownMenu.Item id="session-tools-search-toggle" class="context-item" aria-label="Search session tools"
                onSelect={() => { focusSearch = !props.searching; props.toggleSearch(); }}>
                <Icon name="search" />{props.searching ? "Hide search" : "Search"}
              </DropdownMenu.Item>
            </Show>
            <Show when={props.refreshable}>
              <DropdownMenu.Item class="context-item" aria-label="Refresh session tools" disabled={props.refreshDisabled}
                onSelect={props.refresh}><Icon name="refresh" />Refresh</DropdownMenu.Item>
            </Show>
            <Show when={expand()}>
              <DropdownMenu.Item class="context-item" onSelect={() => setTools("browserExpanded", expanded => !expanded)}>
                <Icon name={sessionToolsView.browserExpanded ? "shrink" : "expand"} />
                {sessionToolsView.browserExpanded ? "Restore split view" : "Expand browser"}
              </DropdownMenu.Item>
            </Show>
            <Show when={props.window || sessionToolsView.singlePanel}>
              <DropdownMenu.Item class="context-item" aria-label="Close session tools" onSelect={props.collapse}>
                <Icon name={collapseIcon()} />Hide panel
              </DropdownMenu.Item>
            </Show>
            <Show when={props.window}>{agent =>
              <DropdownMenu.Item class="context-item" onSelect={() => agent().toggle()}>
                <Icon name={agent().maximized ? "shrink" : "expand"} />
                {agent().maximized ? "Restore session window" : "Maximize session window"}
              </DropdownMenu.Item>
            }</Show>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </Show>
    <Show when={props.window} fallback={
      <Show when={!sessionToolsView.singlePanel}>
        <Button class="button icon-button" aria-label="Close session tools" onClick={props.collapse}>
          <Icon name={collapseIcon()} />
        </Button>
      </Show>
    }>{agent =>
      <Button class="button icon-button" aria-label="Close agent" onClick={() => agent().close()}><Icon name="close" /></Button>
    }</Show>
  </>;
}
