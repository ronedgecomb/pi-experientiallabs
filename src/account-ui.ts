import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { showAccount } from "./account-overlay.ts";
import { count, dollars, low } from "./account-view.ts";
import { tierName, type Allowance } from "./benefits.ts";
import { accountInterval, gatewayScope, Hosted, hostedKey, hostedUrl, type HostedAccount } from "./hosted-account.ts";

const provider = "experiential";

function countdown(reset: number) {
  const minutes = Math.ceil((reset - Date.now()) / 60_000);
  return minutes >= 60 ? Math.floor(minutes / 60) + "h " + minutes % 60 + "m" : minutes + "m";
}

function remaining(window: Allowance, daily = false) {
  const unit = daily ? "daily " + window.unit : window.unit;
  return count(window.remaining) + "/" + count(window.limit) + " " + unit;
}

function status(theme: Theme, data: HostedAccount, id: string) {
  const account = data.account;
  const today = account?.today;
  const benefit = data.listings.get(id)?.offer;
  const parts = [];
  if (benefit) parts.push(theme.fg("success", benefit.kind === "included" ? "Included" : benefit.label));
  if (today && today.reset > Date.now()) {
    const text = today.remaining ? remaining(today, true) + " left" : "Daily " + today.unit + " exhausted";
    const color = !today.remaining ? "error" : low(today) ? "warning" : "muted";
    parts.push(theme.fg(color, text + (low(today) ? " · Resets in " + countdown(today.reset) : "")));
  }
  if (account?.wallet) {
    const { used, total } = account.wallet;
    const balance = (total - used) / 100;
    parts.push(theme.fg(balance <= 0 ? "error" : "muted", dollars(balance, 2) + " balance"));
  }
  if (!parts.length) return;
  if (account?.tier) parts.unshift(theme.fg("muted", tierName(account.tier)));
  return parts.join(theme.fg("dim", " · "));
}

export function registerAccountUI(pi: ExtensionAPI, host: Hosted) {
  let generation = 0;
  let unsubscribe: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let trailing: NodeJS.Timeout | undefined;
  function clear() {
    generation++;
    clearTimeout(timer);
    clearTimeout(trailing);
    unsubscribe?.();
    unsubscribe = undefined;
  }

  function update(ctx: ExtensionContext, model = ctx.model, afterRun = false) {
    clear();
    if (ctx.mode !== "tui") return;
    if (model?.provider !== provider) {
      ctx.ui.setStatus(provider, undefined);
      return;
    }
    const current = generation;
    const render = () => {
      clearTimeout(timer);
      const data = host.current;
      ctx.ui.setStatus(provider, data && status(ctx.ui.theme, data, model.id));
      const account = data?.account;
      const today = account?.today;
      if (!data || !account || !today) return;
      const now = Date.now();
      if (today.reset <= now) return;
      let reset = today.reset;
      for (const windows of account.included.values()) {
        for (const w of windows) if (w.reset > now) reset = Math.min(reset, w.reset);
      }
      let next = Math.min(reset, now + (low(today) ? 60_000 : 86_400_000));
      for (const { end } of account.retiring.values()) {
        if (end > now) next = Math.min(next, end);
      }
      // Countdown ticks and expiring benefits are local. Fetch again at reset.
      timer = setTimeout(() => {
        data.relabel();
        if (reset <= Date.now()) update(ctx, model);
      }, next - now + 1).unref();
    };
    void hostedKey(ctx).then(key => {
      if (current !== generation) return;
      const data = host.use(key ? gatewayScope(hostedUrl, key) : undefined);
      unsubscribe = host.subscribe(render);
      render();
      if (!key || !data) return;
      const delay = accountInterval - (Date.now() - data.checkedAt);
      if (afterRun && delay > 0) {
        trailing = setTimeout(() => update(ctx, model), delay + 1).unref();
      } else void data.refresh(key);
    });
  }

  pi.on("session_start", (_event, ctx) => update(ctx));
  pi.on("model_select", (event, ctx) => update(ctx, event.model));
  pi.on("agent_end", (_event, ctx) => update(ctx, ctx.model, true));
  pi.on("session_shutdown", (_event, ctx) => {
    clear();
    if (ctx.mode === "tui") ctx.ui.setStatus(provider, undefined);
  });
  pi.registerCommand(provider, {
    description: "Show Experiential Labs balances, model prices and plan benefits",
    async handler(_args, ctx) {
      if (ctx.mode === "tui") await showAccount(pi, ctx, host);
      else ctx.ui.notify("Use /experiential in Pi's interactive terminal.", "info");
    },
  });
}
