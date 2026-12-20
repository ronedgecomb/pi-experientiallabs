import { record } from "./catalog.ts";

type Row = Record<string, unknown>;
export type Tier = "free" | "pro" | "max" | "ultra";
export interface Allowance {
  remaining: number;
  limit: number;
  reset: number;
  unit: "credits" | "tokens";
}
export interface Account {
  tier?: Tier;
  wallet?: { used: number; total: number };
  today?: Allowance;
  cycle?: Allowance;
  continueOnCredits?: boolean;
  included: Map<string, Allowance[]>;
  retiring: Map<string, { percent: number; end: number }>;
}
export interface Offer {
  kind: "only" | "core" | "included" | "discount" | "promo";
  label: string;
  percent: number;
  end?: number;
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(record).filter((row): row is Row => !!row) : [];
}

export function amount(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
}

function percent(value: unknown): number {
  const n = amount(value);
  return n && n <= 100 ? n : 0;
}

function timestamp(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

function allowance(value: unknown, unit: Allowance["unit"]): Allowance | undefined {
  const window = record(value);
  const remaining = amount(window?.["remaining_" + unit]);
  const limit = amount(window?.["limit_" + unit]);
  const reset = timestamp(window?.resets_at);
  if (remaining !== undefined && limit && remaining <= limit && Number.isFinite(reset)) {
    return { remaining, limit, reset, unit };
  }
}

function tokenWindows(value: unknown): Allowance[] {
  return rows(value).map(row => allowance(row, "tokens")).filter((w): w is Allowance => !!w);
}

export function parseAccount(body: unknown): Account | undefined {
  const data = record(record(body)?.data);
  const plan = record(data?.plan);
  const tier = plan?.tier;
  const total = amount(data?.total_credits);
  const used = amount(data?.total_usage);
  const account: Account = { included: new Map(), retiring: new Map() };
  // The wallet is in USD. The allowance counters are already in credits or tokens.
  if (total !== undefined && used !== undefined) account.wallet = { used: used * 100, total: total * 100 };
  if (tier !== "free" && tier !== "pro" && tier !== "max" && tier !== "ultra") {
    return account.wallet !== undefined ? account : undefined;
  }
  account.tier = tier;
  if (tier === "free") {
    const core = record(plan?.free_core);
    account.today = allowance(core?.today, "tokens");
    if (typeof core?.continue_on_credits === "boolean") account.continueOnCredits = core.continue_on_credits;
    for (const model of rows(core?.models)) {
      if (typeof model.slug === "string" && account.today) account.included.set(model.slug, [account.today]);
    }
  } else {
    const limits = record(plan?.allowance);
    account.today = allowance(limits?.today, "credits");
    account.cycle = allowance(limits?.billing_cycle, "credits");
    const shared = tokenWindows(plan?.org_wide);
    for (const model of rows(plan?.included_models)) {
      if (typeof model.slug === "string") account.included.set(model.slug, [...shared, ...tokenWindows(model.windows)]);
    }
  }
  for (const row of rows(plan?.retiring_benefits)) {
    const end = timestamp(row.ends_at);
    if (row.plan === tier && typeof row.slug === "string" && Number.isFinite(end)) {
      account.retiring.set(row.slug, { percent: percent(row.percent_off), end });
    }
  }
  return account;
}

export function planDiscounts(body: unknown): Map<string, Row> {
  const result = new Map<string, Row>();
  for (const row of rows(record(body)?.models)) {
    if (typeof row.slug === "string") result.set(row.slug, row);
  }
  return result;
}

export function promotions(page: Row): Map<string, number> {
  const result = new Map<string, number>();
  const eligible = page.payment_eligible_promotion_ids;
  for (const promo of rows(page.promotions)) {
    if (promo.display_only || promo.free_only_via_suffix) continue;
    if ((promo.requires_payment || promo.requires_payment_method) &&
      (typeof promo.id !== "string" || !Array.isArray(eligible) || !eligible.includes(promo.id))) continue;
    const slugs = promo.listed_slugs ?? promo.slugs;
    if (!Array.isArray(slugs)) continue;
    const discount = promo.free === true ? 100 : percent(promo.percent_off);
    for (const slug of slugs) {
      if (typeof slug === "string" && discount > (result.get(slug) ?? 0)) result.set(slug, discount);
    }
  }
  return result;
}

export function tierName(tier: Tier): string {
  return tier[0].toUpperCase() + tier.slice(1);
}

export function offerFor(id: string, slug: string, account: Account | undefined, discounts: Map<string, Row>,
  promos: Map<string, number>, now: number): Offer | undefined {
  // Only the explicit free-only spelling guarantees refusal instead of charging.
  if (id.endsWith(":free")) return { kind: "only", label: "Free only", percent: 100 };
  if (/:[^/:]+$/.test(id)) return;
  const promo = promos.get(slug) ?? 0;
  const tier = account?.tier;
  let plan = 0;
  let end: number | undefined;
  if (tier && account) {
    const daily = account.today;
    const active = daily && daily.remaining > 0 && daily.reset > now;
    if (active || tier === "free") {
      plan = percent(discounts.get(slug)?.[tier]);
      const retiring = account.retiring.get(slug);
      if (retiring && retiring.end > now && retiring.percent > plan) {
        plan = retiring.percent;
        end = retiring.end;
      }
    }
    const windows = account.included.get(slug);
    if (windows?.length) {
      if (windows.every(w => w.remaining > 0 && w.reset > now) && (tier === "free" || active)) plan = 100;
      else plan = 0;
    }
  }
  if (promo > plan) return { kind: "promo", label: promo === 100 ? "Free promo" : promo + "% off · Promo", percent: promo };
  if (plan && tier) {
    if (plan === 100 && tier === "free" && account?.included.has(slug)) return { kind: "core", label: "Free core", percent: plan };
    if (plan < 100 || tier === "free") return { kind: "discount", label: plan + "% off", percent: plan, end };
    return { kind: "included", label: "Free on " + tierName(tier), percent: plan, end };
  }
}
