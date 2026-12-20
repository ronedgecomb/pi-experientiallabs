import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { amount, type Account, type Allowance } from "./benefits.ts";
import type { Listing } from "./hosted-account.ts";

export const count = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
export const dollars = (n: number, precision = 6) => n.toLocaleString("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: precision,
});
export const low = (window: Allowance) => window.remaining <= window.limit * 0.1;

function date(time: number, clockOnly = false) {
  return new Date(time).toLocaleString("en-US", {
    ...(!clockOnly && { month: "short", day: "numeric" }),
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  });
}

export function pair(width: number, left: string, right: string) {
  const value = truncateToWidth(right, width);
  const space = width - visibleWidth(value);
  const label = truncateToWidth(left, Math.max(0, space - 1));
  return label + " ".repeat(Math.max(0, space - visibleWidth(label))) + value;
}

export function accountView(theme: Theme, width: number) {
  const muted = (s: string) => theme.fg("muted", s);
  const strong = (s: string) => theme.bold(theme.fg("text", s));
  const section = (s: string) => theme.fg("accent", s);
  const lines: string[] = [];

  function row(label: string, value: string) {
    if (visibleWidth(label) + visibleWidth(value) + 1 <= width) lines.push(pair(width, label, value));
    else lines.push(...wrapTextWithAnsi(label, width), ...wrapTextWithAnsi(value, width));
  }

  function group(title?: string) {
    if (lines.length) lines.push("");
    if (title) lines.push(section(title));
  }

  function allowance(label: string, w: Allowance, meter = false) {
    const color = !w.remaining ? "error" : low(w) ? "warning" : "success";
    const ratio = w.remaining / w.limit;
    const value = theme.fg(color, theme.bold(count(w.remaining))) + muted(" / " + count(w.limit));
    row(label + " " + w.unit + " left", value);
    const reset = muted("Resets " + date(w.reset, meter));
    if (!meter) {
      lines.push(...wrapTextWithAnsi(reset, width));
      return;
    }
    const percent = ratio > 0 && ratio < 0.01 ? "<1%" : ratio > 0.99 && ratio < 1 ? ">99%" : Math.round(ratio * 100) + "%";
    const size = Math.min(38, width - visibleWidth(reset) - percent.length - 4);
    const cells = Math.round(size * ratio);
    const bar = size < 6 ? "" : theme.fg(color, "━".repeat(cells)) + theme.fg("dim", "─".repeat(size - cells)) + " ";
    row(bar + muted(percent), reset);
  }

  function balance(wallet: NonNullable<Account["wallet"]>, overview = false) {
    const credits = wallet.total - wallet.used;
    const usd = dollars(credits / 100, 2);
    const label = overview ? "Account balance" : "Balance";
    const units = count(credits) + " credits · ";
    const showUnits = !overview || label.length + units.length + usd.length < width;
    row(label, (showUnits ? muted(units) : "") + (credits > 0 ? strong(usd) : theme.fg("error", usd)));
  }

  function rates(item: Listing) {
    const { model, offer } = item;
    const { input, output } = model.cost;
    const only = offer?.kind === "only";
    if (!input && !output && !only) {
      lines.push(muted("Token rates unavailable"));
      return;
    }
    const price = (rate: number, reduced: boolean) => {
      if (only) return "$0.00";
      if (!rate) return "—";
      return dollars(reduced && offer ? rate * (1 - offer.percent / 100) : rate);
    };
    const compare = offer && !only;
    const standard = [price(input, false), price(output, false)];
    const estimate = [price(input, true), price(output, true)];
    const cell = Math.max(8, ...[...standard, ...estimate].map(value => value.length)) + 2;
    const title = "Per 1M tokens";
    if (width < title.length + 2 * cell) {
      lines.push(muted(compare ? "Est. per 1M tokens" : title));
      for (const [i, label] of ["Input", "Output"].entries()) {
        row(label, compare && estimate[i] !== "—" ? muted(standard[i] + " → ") + theme.fg("success", estimate[i]) : estimate[i]);
      }
      return;
    }
    const columns = ([a, b]: string[]) => a.padStart(cell) + b.padStart(cell);
    lines.push(muted(pair(width, title, columns(["Input", "Output"]))));
    if (compare) lines.push(pair(width, muted("Standard"), muted(columns(standard))));
    row(compare ? "Your estimate" : only ? "Free only" : "Standard",
      compare ? theme.fg("success", columns(estimate)) : columns(estimate));
  }

  function modelInfo(item: Listing, account: Account | undefined, detail: boolean, current: boolean) {
    const { model, offer } = item;
    const name = replaceControlCharacters(model.name);
    const id = replaceControlCharacters(model.id);
    const label = offer?.kind === "included" ? "Included" : offer?.label;
    group(current ? "Current model" : undefined);
    if (label) row(strong(name), theme.fg("success", label));
    else lines.push(...wrapTextWithAnsi(strong(name), width));
    if (name !== id && (detail || width >= 44)) lines.push(...wrapTextWithAnsi(muted(id), width));
    rates(item);
    if (offer?.end) row("Benefit ends", date(offer.end));
    if (offer?.kind === "only") lines.push(...wrapTextWithAnsi(muted("Requests stop when free access runs out."), width));
    if (!detail) return;
    for (const w of account?.included.get(item.slug) ?? []) {
      if (w !== account?.today && w.reset > Date.now()) allowance("Included", w);
    }
    group();
    row("Input budget", count(model.contextWindow) + " tokens");
    row("Max output", count(model.maxTokens) + " tokens");
    const thinking = model.reasoning && getSupportedThinkingLevels(model).join(" · ");
    if (thinking) row("Thinking", thinking);
    if (item.zdr) row("Data policy", "Zero data retention");
  }

  function overview(account: Account | undefined, current: Listing | undefined, loading: boolean) {
    if (account?.today && account.today.reset > Date.now()) allowance("Daily", account.today, true);
    if (account?.wallet) balance(account.wallet, true);
    else if (!lines.length && loading) lines.push(muted("Loading account…"));
    else if (account) lines.push(muted("Balance unavailable"));
    if (current) modelInfo(current, account, false, true);
  }

  function usage(account: Account | undefined, key: Record<string, unknown> | undefined, loading: boolean) {
    if (account?.wallet) {
      group("Account");
      balance(account.wallet);
      row("Lifetime credits used", count(account.wallet.used) + muted(" / " + count(account.wallet.total) + " granted"));
    }
    const { today, cycle, continueOnCredits } = account ?? {};
    const now = Date.now();
    if ((today && today.reset > now) || (cycle && cycle.reset > now) || continueOnCredits !== undefined) {
      group("Plan");
      if (today && today.reset > now) allowance("Daily", today);
      if (cycle && cycle.reset > now) allowance("Billing cycle", cycle);
      if (continueOnCredits !== undefined) row("Continue on credits", continueOnCredits ? "On" : "Off");
    }
    group("This API key");
    const start = lines.length;
    for (const [label, field] of [
      ["Spent today", "usage_daily"], ["This week", "usage_weekly"], ["This month", "usage_monthly"],
      ["Budget left", "limit_remaining"],
    ]) {
      const value = amount(key?.[field]);
      if (value !== undefined) row(label, value > 0 && value < 0.01 ? "<$0.01" : dollars(value, 2));
    }
    const reset = key?.limit_reset;
    if (reset === "daily" || reset === "weekly" || reset === "monthly") row("Budget resets", reset);
    if (lines.length === start) lines.push(muted(loading ? "Loading usage…" : "Key usage unavailable"));
  }

  return { lines, overview, usage, modelInfo };
}
