import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  getSelectPageIndex, Input, matchesKey, replaceControlCharacters, sliceByColumn, truncateToWidth, visibleWidth,
} from "@earendil-works/pi-tui";
import { accountView, pair } from "./account-view.ts";
import { tierName, type Offer } from "./benefits.ts";
import { gatewayScope, Hosted, hostedKey, hostedUrl, keyUsage, type Listing } from "./hosted-account.ts";

const provider = "experiential";
const tabs = ["Overview", "Benefits", "Usage"] as const;
type Benefit = Listing & { offer: Offer };

// Preserve the suffix that distinguishes variants of a long model name.
function modelColumn(name: string, width: number) {
  const text = replaceControlCharacters(name);
  const size = visibleWidth(text);
  if (size <= width || width < 8) return truncateToWidth(text, width, "…", true);
  const tail = Math.floor(width / 3);
  return truncateToWidth(text, width - tail, "…", true) + sliceByColumn(text, size - tail, tail, true);
}

export async function showAccount(pi: ExtensionAPI, ctx: ExtensionContext, host: Hosted) {
  const key = await hostedKey(ctx) ?? "";
  if (!key) {
    ctx.ui.notify("Account details require an online Experiential Labs login. Use /login experiential.", "warning");
    return;
  }
  const data = host.use(gatewayScope(hostedUrl, key))!;
  data.relabel();

  await ctx.ui.custom<void>((tui, theme, kb, done) => {
    const controller = new AbortController();
    const { signal } = controller;
    const muted = (s: string) => theme.fg("muted", s);
    const accent = (s: string) => theme.fg("accent", s);
    const search = new Input({ prompt: "/ ", placeholder: "Model, benefit or ZDR", placeholderStyle: muted });
    const current = ctx.model?.provider === provider ? ctx.model.id : undefined;
    let tab: typeof tabs[number] = "Overview";
    let editing = false;
    let detail = false;
    let loading = false;
    let switching = false;
    let error = "";
    let catalogError = false;
    let usage: Record<string, unknown> | undefined;
    let benefits: Benefit[] = [];
    let matches: Benefit[] = [];
    let selected = 0;
    let scroll = 0;
    let maxScroll = 0;
    let page = 1;

    function filter(id?: string) {
      const terms = search.getValue().toLowerCase().trim().split(/\s+/);
      matches = benefits.filter(({ model, offer, zdr }) => {
        const fields = [model.name, model.id, offer.label, offer.kind === "included" ? "included" : "", zdr ? "ZDR" : ""];
        return terms.every(term => fields.some(field => field.toLowerCase().includes(term)));
      });
      const index = matches.findIndex(item => item.model.id === id);
      selected = Math.max(0, index);
      if (detail && index < 0) {
        detail = false;
        error = "This benefit is no longer available.";
      }
    }

    function update() {
      if (signal.aborted) return;
      if (host.current !== data) return done();
      benefits = [...data.listings.values()].filter((item): item is Benefit => !!item.offer)
        .sort((a, b) => b.offer.percent - a.offer.percent || a.model.name.localeCompare(b.model.name));
      filter(matches[selected]?.model.id);
      tui.requestRender();
    }

    async function refresh(force: boolean) {
      if (loading) return;
      loading = true;
      error = "";
      try {
        if (force && await hostedKey(ctx) !== key && !signal.aborted) return done();
        if (signal.aborted || host.current !== data) return;
        const reload = force || data.needsCatalog;
        const [result, stats] = await Promise.all([
          reload ? ctx.modelRegistry.refresh({ providers: [provider], force: true, signal }) : data.refresh(key),
          keyUsage(key, signal),
        ]);
        if (signal.aborted) return;
        catalogError = reload && (!result || result.aborted || result.errors.has(provider));
        usage = stats;
      } catch {
        catalogError = true;
      } finally {
        loading = false;
        update();
      }
    }

    function inScope(id: string) {
      return !ctx.scopedModels.length || ctx.scopedModels.some(({ model }) => model.provider === provider && model.id === id);
    }

    async function switchModel(id: string) {
      if (id === current || switching) return;
      if (!inScope(id)) {
        error = "Outside the session’s model scope.";
        return;
      }
      switching = true;
      try {
        const activeKey = await hostedKey(ctx);
        if (signal.aborted) return;
        if (activeKey !== key || host.current !== data) return done();
        const model = ctx.modelRegistry.find(provider, id);
        if (model && data.listings.get(id)?.offer && await pi.setModel(model)) return done();
        error = "Model unavailable. Refresh to check access.";
      } catch {
        error = "Couldn’t switch models. Check /login experiential.";
      } finally {
        switching = false;
        if (!signal.aborted) tui.requestRender();
      }
    }

    function handleInput(input: string) {
      if (switching || signal.aborted) return;
      const list = tab === "Benefits" && !detail;
      const item = matches[selected];
      error = "";
      if (kb.matches(input, "tui.select.cancel")) {
        if (detail) detail = false;
        else if (list && (editing || search.getValue())) {
          editing = false;
          search.setValue("");
          filter(item?.model.id);
        } else return done();
        scroll = 0;
      } else if (kb.matches(input, "tui.input.tab") || matchesKey(input, "shift+tab")) {
        tab = tabs[(tabs.indexOf(tab) + (matchesKey(input, "shift+tab") ? -1 : 1) + tabs.length) % tabs.length];
        detail = editing = false;
        scroll = 0;
      } else if (editing && !kb.matches(input, "tui.select.up") && !kb.matches(input, "tui.select.down")) {
        if (kb.matches(input, "tui.select.confirm")) editing = false;
        else {
          search.handleInput(input);
          filter();
        }
      } else if (matchesKey(input, "r")) void refresh(true);
      else if (list && matchesKey(input, "/")) editing = true;
      else if (item && tab === "Benefits" && (matchesKey(input, "ctrl+enter") || (detail && matchesKey(input, "s")))) {
        void switchModel(item.model.id);
      } else if (list && item && kb.matches(input, "tui.select.confirm")) {
        detail = true;
        scroll = 0;
      } else {
        const index = list ? selected : scroll;
        const limit = list ? Math.max(0, matches.length - 1) : maxScroll;
        const delta = kb.matches(input, "tui.select.up") ? -1 : kb.matches(input, "tui.select.down") ? 1 : 0;
        const next = getSelectPageIndex(kb, input, index, limit + 1, page) ?? Math.max(0, Math.min(limit, index + delta));
        if (list) {
          editing = false;
          selected = next;
        } else scroll = next;
      }
      tui.requestRender();
    }

    function listRows(width: number, height: number) {
      const rows: string[] = [];
      if (editing) rows.push(search.render(width)[0]);
      else if (search.getValue() && height > 1) rows.push(muted("/ " + replaceControlCharacters(search.getValue())));
      if (!matches.length) {
        rows.push(muted(search.getValue() ? "No matching models" : loading ? "Loading benefits…" : "No active benefits"));
        return rows;
      }
      const policy = width >= 50 && matches.some(item => item.zdr);
      function label({ offer }: Benefit) {
        if (width < 44 && offer.kind === "included") return "Included";
        if (width < 44 && offer.kind === "promo" && offer.percent < 100) return offer.percent + "% promo";
        return offer.label;
      }
      const offerWidth = Math.min(Math.floor(width / 2), Math.max(7, ...matches.map(i => visibleWidth(label(i)))));
      const modelWidth = width - offerWidth - (policy ? 10 : 4);
      if (height - rows.length > 2) {
        rows.push(muted("  " + "Model".padEnd(modelWidth) + "  " + "Benefit".padStart(offerWidth) + (policy ? "   ZDR" : "")));
      }
      page = Math.max(1, height - rows.length);
      const start = Math.max(0, Math.min(selected - Math.floor(page / 2), matches.length - page));
      for (const [i, item] of matches.slice(start, start + page).entries()) {
        const active = start + i === selected;
        const name = modelColumn(item.model.name, modelWidth);
        const benefit = theme.fg("success", truncateToWidth(label(item), offerWidth, "…").padStart(offerWidth));
        const zdr = policy ? (item.zdr ? accent("    ✓ ") : "      ") : "";
        const line = (active ? accent("› ") + theme.bold(name) : "  " + name) + "  " + benefit + zdr;
        rows.push(active ? theme.bg("selectedBg", line) : line);
      }
      return rows;
    }

    function controls(width: number, list: boolean) {
      const hints: string[] = [];
      const gap = width < 55 ? "  " : "   ";
      const short = width < 44;
      const cancel = kb.getKeys("tui.select.cancel")[0] ?? "escape";
      const confirm = kb.getKeys("tui.select.confirm")[0] ?? "enter";
      const enter = confirm === "enter" ? "Enter" : confirm;
      const next = kb.getKeys("tui.input.tab")[0] ?? "tab";
      const item = matches[selected];
      function hint(key: string, action: string) {
        const text = accent(key) + (action ? muted(" " + action) : "");
        if (visibleWidth([...hints, text].join(gap)) <= width) hints.push(text);
      }
      if (editing) hint(enter, "apply");
      if (list && !editing) {
        hint("/", short ? "find" : "search");
        if (item) hint(enter, short ? "view" : "details");
      }
      if (detail && item && current !== item.model.id && inScope(item.model.id)) hint("s", "switch");
      if (!list && maxScroll) hint("↑↓", "scroll");
      const back = detail ? "back" : list && (editing || search.getValue()) ? "clear" : "close";
      hint(cancel === "escape" ? "Esc" : cancel, short && list && !editing && back === "close" ? "" : back);
      if (!editing && !detail) hint(next === "tab" ? "Tab" : next, short && list ? "" : "next");
      if (!editing && !loading) hint("r", "refresh");
      if (!editing && list && matches.length > 1) hint("↑↓", "move");
      const range = !list && maxScroll ? (scroll + 1) + "–" + (scroll + page) + "/" + (maxScroll + page) : "";
      const help = hints.join(gap);
      return range && visibleWidth(help) + range.length + 1 < width ? pair(width, help, muted(range)) : help;
    }

    function render(columns: number) {
      const height = Math.max(1, tui.terminal.rows - 2);
      if (columns < 24 || height < 6) return [truncateToWidth("Enlarge terminal · Esc", columns)];
      const width = columns - 4;
      const compact = height < 14;
      const border = (s: string) => theme.fg("borderMuted", s);
      const rule = border("├" + "─".repeat(columns - 2) + "┤");
      const frame = (s: string) => border("│ ") + truncateToWidth(s, width, "…", true) + border(" │");
      const header = [border("╭" + "─".repeat(columns - 2) + "╮")];
      const plan = data.account?.tier ? tierName(data.account.tier) + " plan" : "";
      if (!compact) header.push(frame(pair(width, theme.bold("Experiential Labs"), accent(plan))));
      const nav = tabs.map(name => {
        const label = name === "Benefits" && width >= 36 ? name + " (" + benefits.length + ")" : name;
        return name === tab ? accent(theme.underline(theme.bold(label))) : muted(label);
      }).join(width < 30 ? " " : "   ");
      const list = tab === "Benefits" && !detail;
      const position = list && matches.length > 1 ? (selected + 1) + "/" + matches.length : "";
      const state = switching ? "Switching…" : loading ? "Refreshing…" : position;
      const labels = visibleWidth(nav) <= width ? nav : accent(tab);
      header.push(frame(visibleWidth(labels) + state.length + 1 <= width ? pair(width, labels, muted(state)) : labels));
      if (!compact) header.push(rule);
      const warning = error || (!loading && (catalogError ? "Catalog refresh failed" : !data.account ? "Account unavailable" : ""));
      if (warning && height >= 8) header.push(frame(theme.fg("warning", warning)));
      const item = matches[selected];
      const space = height - header.length - (compact ? 2 : 3);
      let body: string[];
      if (list) body = listRows(width, space);
      else {
        const view = accountView(theme, width);
        if (tab === "Usage") view.usage(data.account, usage, loading);
        else if (detail && item) view.modelInfo(item, data.account, true, current === item.model.id);
        else view.overview(data.account, current ? data.listings.get(current) : undefined, loading);
        const lines = view.lines.length > space ? view.lines.filter(Boolean) : view.lines;
        page = space;
        maxScroll = Math.max(0, lines.length - space);
        scroll = Math.min(scroll, maxScroll);
        body = lines.slice(scroll, scroll + space);
      }

      return [...header, ...body.slice(0, space).map(frame), ...(compact ? [] : [rule]), frame(controls(width, list)),
        border("╰" + "─".repeat(columns - 2) + "╯")];
    }

    const unsubscribe = host.subscribe(update);
    update();
    void refresh(false);
    return {
      render, handleInput,
      get focused() { return search.focused; },
      set focused(value: boolean) { search.focused = value; },
      invalidate() { search.invalidate(); },
      dispose() {
        unsubscribe();
        controller.abort();
      },
    };
  }, { overlay: true, overlayOptions: { anchor: "center", width: 76, margin: 1 } });
}
