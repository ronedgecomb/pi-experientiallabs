import type { ModelsStoreEntry } from "@earendil-works/pi-ai";
import { catalogSlug, positiveInteger, record, thinkingSettings, type ChatModel } from "./catalog.ts";

type Row = Record<string, unknown>;
type List = (url: string) => Promise<unknown>;

function leadRoute(row: Row, ids: unknown[]) {
  const providers = Array.isArray(row.providers) ? row.providers.map(record) : [];
  for (const id of ids) {
    if (typeof id !== "string") return;
    const route = providers.find(provider => provider?.id === id);
    if (!route) return;
    if ((route.status === undefined || route.status === "active") &&
      route.routable !== false && route.available_to_org !== false) {
      return route;
    }
  }
}

async function platformMetadata(url: URL, reasoning: Set<string>, budgets: Set<string>, list: List,
  readBenefits?: (page: Row) => void) {
  const wanted = new Set([...reasoning, ...budgets]);
  const capabilities = new Map<string, Row>();
  const inputs = new Map<string, number>();
  const details: string[] = [];
  const pageUrl = new URL(url);
  pageUrl.searchParams.set("supports", budgets.size || !reasoning.size ? "tools" : "reasoning");
  pageUrl.searchParams.set("limit", "500");
  if (readBenefits) pageUrl.searchParams.set("include_viewer_plan", "true");
  let offset = 0;
  while (wanted.size || (readBenefits && offset === 0)) {
    pageUrl.searchParams.set("offset", String(offset));
    const page = record(await list(pageUrl.href).catch(() => undefined));
    if (page && offset === 0) readBenefits?.(page);
    if (!Array.isArray(page?.models) || !page.models.length) break;
    for (const value of page.models) {
      const row = record(value);
      const model = record(row?.model);
      const slug = model?.slug;
      if (!row || typeof slug !== "string" || !wanted.delete(slug)) continue;
      const input = positiveInteger(model?.max_input_tokens);
      if (input) inputs.set(slug, input);
      if (!reasoning.has(slug)) continue;
      const route = leadRoute(row, Array.isArray(row.default_provider_ids) ? row.default_provider_ids : []);
      const caps = record(route?.capabilities);
      if (caps) capabilities.set(slug, caps);
      else details.push(slug);
    }
    offset += page.models.length;
    if (typeof page.total !== "number" || offset >= page.total) break;
  }
  // Some bulk rows omit the route order. The detail endpoint publishes the default waterfall.
  async function readDetail(slug: string) {
    const row = record(await list(url.href + "/" + encodeURIComponent(slug)).catch(() => undefined));
    if (!Array.isArray(row?.default_waterfall)) return;
    const waterfall = row.default_waterfall.map(record)
      .filter((rung): rung is Row => !!rung && (rung.status === undefined || rung.status === "active"))
      .sort((a, b) => Number(a.position) - Number(b.position));
    const caps = record(leadRoute(row, waterfall.map(rung => rung.model_provider_id))?.capabilities);
    if (caps) capabilities.set(slug, caps);
  }
  for (let start = 0; start < details.length; start += 4) {
    await Promise.all(details.slice(start, start + 4).map(readDetail));
  }
  return { capabilities, inputs };
}

export async function fillHostedMetadata(models: ChatModel[], entries: unknown[], stored: Readonly<ModelsStoreEntry> | undefined,
  url: URL, list: List, readBenefits?: (page: Row) => void): Promise<void> {
  const byId = new Map(models.map(model => [model.id, model]));
  const slugs = new Map<string, string>();
  const budgets = new Map<ChatModel, { slug: string; total: number }>();
  for (const value of entries) {
    const entry = record(value);
    if (typeof entry?.id !== "string") continue;
    const model = byId.get(entry.id);
    if (!model) continue;
    const slug = catalogSlug(entry.id, entry.canonical_slug);
    if (!model.thinkingLevelMap && (model.reasoning || !Array.isArray(entry.supported_parameters))) {
      slugs.set(entry.id, slug);
    }
    const total = positiveInteger(entry.context_length);
    if (total && !positiveInteger(entry.max_input_tokens) && !positiveInteger(record(entry.top_provider)?.max_input_tokens)) {
      budgets.set(model, { slug, total });
    }
  }
  const budgetSlugs = new Set([...budgets.values()].map(budget => budget.slug));
  const { capabilities, inputs } = await platformMetadata(url, new Set(slugs.values()), budgetSlugs, list, readBenefits);
  for (const [model, { slug, total }] of budgets) {
    const input = inputs.get(slug);
    if (input) model.contextWindow = Math.min(input, total);
  }
  const cached = new Map(stored?.models.map(model => [model.id, model]));
  for (const model of models) {
    if (model.thinkingLevelMap) continue;
    const slug = slugs.get(model.id);
    const route = slug === undefined ? undefined : capabilities.get(slug);
    const previous = cached.get(model.id);
    let efforts = route?.supported_reasoning_efforts;
    if (!Array.isArray(efforts) && previous && "thinkingLevelMap" in previous && previous.thinkingLevelMap &&
      (previous.reasoning || route?.supports_reasoning !== true)) {
      efforts = Object.values(previous.thinkingLevelMap);
    }
    if (Array.isArray(efforts) || typeof route?.supports_reasoning === "boolean") {
      Object.assign(model, thinkingSettings(model.api, efforts, route?.supports_reasoning, model.reasoning));
    }
  }
}
