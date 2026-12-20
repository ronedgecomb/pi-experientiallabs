import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

export type GatewayApi = "openai-completions" | "openai-responses" | "anthropic-messages";
export type GatewayId = "experiential" | "experiential-local";
export type ChatModel = Model<GatewayApi>;

export function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function rate(perToken: unknown, perMillion: unknown, nanoDollarsPerMillion: unknown): number {
  const price = typeof perToken === "string" && perToken.trim() ? Number(perToken) : perToken;
  if (typeof price === "number" && Number.isFinite(price) && price >= 0) return price * 1_000_000;
  if (typeof perMillion === "number" && Number.isFinite(perMillion) && perMillion >= 0) return perMillion;
  if (typeof nanoDollarsPerMillion === "number" && Number.isFinite(nanoDollarsPerMillion) && nanoDollarsPerMillion >= 0) {
    return nanoDollarsPerMillion / 1_000_000_000;
  }
  return 0;
}

function modelCost(entry: Record<string, unknown>, route: Record<string, unknown>): ChatModel["cost"] {
  const prices = { ...record(route.pricing), ...record(entry.pricing) };
  const native = { ...route, ...entry };
  return {
    input: rate(prices.prompt, native.input_cost_per_million_tokens_usd,
      prices.input_nano_usd_per_million_tokens ?? native.input_nano_usd_per_million_tokens),
    output: rate(prices.completion, native.output_cost_per_million_tokens_usd,
      prices.output_nano_usd_per_million_tokens ?? native.output_nano_usd_per_million_tokens),
    cacheRead: rate(prices.input_cache_read, native.cached_input_cost_per_million_tokens_usd,
      prices.cached_input_nano_usd_per_million_tokens ?? native.cached_input_nano_usd_per_million_tokens),
    cacheWrite: rate(prices.input_cache_write, native.cache_write_cost_per_million_tokens_usd,
      prices.cache_write_nano_usd_per_million_tokens ?? prices.cache_creation_input_nano_usd_per_million_tokens
        ?? native.cache_write_input_nano_usd_per_million_tokens),
  };
}

function wireApi(id: string, provider: GatewayId): GatewayApi {
  const family = id.slice(id.lastIndexOf("/") + 1).toLowerCase();
  if (provider === "experiential" && family.startsWith("claude-")) return "anthropic-messages";
  if (/^(gpt-[56]|codex|o[1-9](?:$|[-:]))/.test(family)) return "openai-responses";
  return "openai-completions";
}

function tokenLimits(entry: Record<string, unknown>): Pick<ChatModel, "contextWindow" | "maxTokens"> {
  const top = record(entry.top_provider);
  const input = positiveInteger(entry.max_input_tokens) ?? positiveInteger(top?.max_input_tokens);
  const output = positiveInteger(entry.maximum_output_tokens) ?? positiveInteger(top?.max_completion_tokens)
    ?? positiveInteger(entry.max_completion_tokens) ?? positiveInteger(entry.max_output_tokens);
  const total = positiveInteger(entry.context_length) ?? positiveInteger(entry.context_window_tokens)
    ?? positiveInteger(entry.context_window) ?? positiveInteger(top?.context_length);
  const capacity = total ?? 128_000;
  const halfWindow = Math.max(1, Math.floor(capacity / 2));
  let maxTokens = output ?? Math.min(8192, halfWindow);
  if (total !== undefined) maxTokens = Math.min(maxTokens, total);
  // Leave room for input when both directions share one advertised limit.
  if (!input && maxTokens >= capacity) maxTokens = halfWindow;
  const contextWindow = input ?? Math.max(1, capacity - maxTokens);
  return { contextWindow: total ? Math.min(total, contextWindow) : contextWindow, maxTokens };
}

export function catalogSlug(id: string, canonicalSlug: unknown): string {
  const slug = typeof canonicalSlug === "string" && canonicalSlug.trim() ? canonicalSlug.trim() : id;
  return slug.replace(/:[^/:]+$/, "") || slug;
}

export function thinkingSettings(api: GatewayApi, efforts: unknown, supported: unknown, fallback: boolean) {
  if (supported === false) return { reasoning: false, thinkingLevelMap: {} };
  if (!Array.isArray(efforts)) return { reasoning: supported === true || fallback };

  const thinkingLevelMap: ThinkingLevelMap = {};
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    const wire = level === "off" ? "none" : level;
    thinkingLevelMap[level] = efforts.includes(wire) ? wire : null;
  }
  const reasoning = Object.values(thinkingLevelMap).some(value => value !== null);
  return {
    reasoning, thinkingLevelMap,
    ...(api === "anthropic-messages" && reasoning ? { compat: { forceAdaptiveThinking: true } } : {}),
  };
}

function chatModel(entry: Record<string, unknown>, provider: GatewayId, baseUrl: string,
  detailsById: ReadonlyMap<string, Record<string, unknown>>): ChatModel | undefined {
  const id = entry.id;
  if (typeof id !== "string" || !id.trim()) return;
  const slug = typeof entry.canonical_slug === "string" && entry.canonical_slug.trim() ? entry.canonical_slug.trim() : id;
  const suffix = id.match(/:[^/:]+$/)?.[0];
  const nativeId = suffix && !slug.includes(":") ? slug + suffix : slug;
  // Variants can share capabilities with the base model but have their own prices.
  const exact = detailsById.get(id);
  const native = detailsById.get(nativeId);
  const route = { ...native, ...exact };
  const base = detailsById.get(catalogSlug(id, slug));
  const details = { ...base, ...route, ...entry };
  const architecture = record(entry.architecture);
  const output = architecture?.output_modalities ?? entry.output_modalities;
  const parameters = entry.supported_parameters;
  if (details.supports_completions === false || details.supports_tools === false) return;
  if (Array.isArray(output) && !output.includes("text")) return;
  if (details.supports_tools !== true && Array.isArray(parameters) && !parameters.includes("tools")) return;

  const api = wireApi(id, provider);
  const input = architecture?.input_modalities ?? details.input_modalities;
  const vision = typeof details.supports_image_input === "boolean"
    ? details.supports_image_input : Array.isArray(input) && input.includes("image");
  const advertisedReasoning = Array.isArray(parameters)
    ? parameters.includes("reasoning") || parameters.includes("include_reasoning")
    : api !== "openai-completions";
  const reasoning = [exact, native, base].find(row =>
    Array.isArray(row?.supported_reasoning_efforts) || typeof row?.supports_reasoning === "boolean");
  const thinking = thinkingSettings(api, entry.supported_reasoning_efforts ?? reasoning?.supported_reasoning_efforts,
    entry.supports_reasoning ?? reasoning?.supports_reasoning, advertisedReasoning);
  const tokensField = details.chat_max_tokens_field;
  const policy = record(entry.data_policy ?? route.data_policy);

  return {
    id,
    name: typeof entry.name === "string" && entry.name.trim() ? entry.name : id,
    ...(provider === "experiential" && policy?.zdr === true ? { label: "ZDR" } : {}),
    provider,
    api,
    // The Anthropic SDK appends /v1/messages to its base URL.
    baseUrl: api === "anthropic-messages" ? baseUrl.replace(/\/v1$/, "") : baseUrl,
    input: vision ? ["text", "image"] : ["text"],
    ...thinking,
    ...tokenLimits(details),
    cost: modelCost(entry, route),
    ...(api === "openai-completions" && (tokensField === "max_tokens" || tokensField === "max_completion_tokens")
      ? { compat: { maxTokensField: tokensField } } : {}),
  };
}

export function parseCatalog(body: unknown, provider: GatewayId, baseUrl: string, capabilities?: unknown): ChatModel[] {
  const entries = record(body)?.data;
  if (!Array.isArray(entries)) throw new Error("Experiential returned a model catalog without a data array.");
  const detailsById = new Map<string, Record<string, unknown>>();
  const details = record(capabilities)?.data;
  if (Array.isArray(details)) {
    for (const value of details) {
      const row = record(value);
      if (typeof row?.id === "string") detailsById.set(row.id, row);
    }
  }
  const models = new Map<string, ChatModel>();
  for (const value of entries) {
    const entry = record(value);
    const model = entry && chatModel(entry, provider, baseUrl, detailsById);
    if (model) models.set(model.id, model);
  }
  return [...models.values()];
}
