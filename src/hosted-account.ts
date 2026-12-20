import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { offerFor, parseAccount, planDiscounts, type Account, type Offer } from "./benefits.ts";
import { catalogSlug, record, type ChatModel } from "./catalog.ts";

export const hostedUrl = "https://api.experientiallabs.ai/api/v1";
export const accountInterval = 15_000;
const discountInterval = 300_000;

export async function hostedKey(ctx: ExtensionContext) {
  const provider = "experiential";
  if (process.env.PI_OFFLINE !== undefined) return;
  const root = ctx.modelRegistry.getProvider(provider)?.baseUrl;
  if (root?.replace(/\/+$/, "") !== hostedUrl) return;
  const result = await ctx.modelRegistry.getProviderAuth(provider).catch(() => undefined);
  if (result?.auth.baseUrl && result.auth.baseUrl.replace(/\/+$/, "") !== hostedUrl) return;
  return result?.auth.apiKey;
}

export function gatewayScope(root: string, key: string): string {
  return createHash("sha256").update(root).update("\0").update(key).digest("hex");
}

async function read(path: string, key?: string, signal?: AbortSignal): Promise<unknown> {
  try {
    const timeout = AbortSignal.timeout(3000);
    const response = await fetch(new URL(path, hostedUrl).href, {
      headers: { Accept: "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
      redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (response.ok) return await response.json();
  } catch {
    // Optional account metadata must never prevent using a model.
  }
}

export async function keyUsage(key: string, signal?: AbortSignal) {
  return record(record(await read("/api/v1/key", key, signal))?.data);
}

export interface Listing {
  model: ChatModel;
  slug: string;
  zdr: boolean;
  offer?: Offer;
}

// This object is replaced whenever the resolved credential or gateway changes.
// Only the public discount table is shared across accounts.
export class HostedAccount {
  readonly scope: string;
  private host: Hosted;
  account?: Account;
  listings = new Map<string, Listing>();
  checkedAt = 0;
  private catalogAt = 0;
  private pending?: Promise<void>;
  private promos = new Map<string, number>();

  constructor(scope: string, host: Hosted) {
    this.scope = scope;
    this.host = host;
  }

  async refresh(key: string, force = false): Promise<void> {
    if (this.pending) return this.pending;
    const now = Date.now();
    if (!force && now - this.checkedAt < accountInterval && (this.account?.today?.reset ?? Infinity) > now) return;
    this.pending = Promise.all([read("/api/v1/credits", key), this.host.refreshDiscounts()]).then(([body]) => {
      this.account = parseAccount(body);
      this.checkedAt = Date.now();
      this.relabel();
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  get needsCatalog() {
    return !this.listings.size || Date.now() - this.catalogAt >= discountInterval;
  }

  setCatalog(models: ChatModel[], entries: unknown[], promos: Map<string, number>) {
    const slugs = new Map<string, string>();
    for (const value of entries) {
      const row = record(value);
      if (typeof row?.id === "string") slugs.set(row.id, catalogSlug(row.id, row.canonical_slug));
    }
    this.promos = promos;
    this.catalogAt = Date.now();
    this.listings.clear();
    for (const model of models) {
      const slug = slugs.get(model.id);
      if (slug) this.listings.set(model.id, { model, slug, zdr: model.label === "ZDR" });
    }
    this.relabel();
  }

  relabel() {
    const now = Date.now();
    for (const item of this.listings.values()) {
      const { model, slug, zdr } = item;
      item.offer = offerFor(model.id, slug, this.account, this.host.discounts, this.promos, now);
      const label = [item.offer?.label, zdr && "ZDR"].filter(Boolean).join(" · ");
      if (label) model.label = label;
      else delete model.label;
    }
    if (this.host.current === this) this.host.changed();
  }
}

export class Hosted {
  current?: HostedAccount;
  private listeners = new Set<() => void>();
  discounts = planDiscounts(undefined);
  private checkedAt = 0;
  private pending?: Promise<void>;

  use(scope: string | undefined) {
    if (this.current?.scope !== scope) {
      this.current = scope ? new HostedAccount(scope, this) : undefined;
      this.changed();
    }
    return this.current;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed() {
    for (const listener of this.listeners) listener();
  }

  async refreshDiscounts(): Promise<void> {
    if (this.pending) return this.pending;
    if (Date.now() - this.checkedAt < discountInterval) return;
    this.pending = read("/api/plan-discounts").then(body => {
      this.discounts = planDiscounts(body);
      if (this.discounts.size) this.checkedAt = Date.now();
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }
}
