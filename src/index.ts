import { createProvider, envApiKeyAuth, type ApiKeyAuth, type ApiKeyCredential, type ModelsStoreEntry } from "@earendil-works/pi-ai";
import { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseCatalog, type GatewayApi, type GatewayId } from "./catalog.ts";
import { fillHostedMetadata } from "./hosted-thinking.ts";
import { gatewayScope, Hosted, hostedUrl } from "./hosted-account.ts";
import { promotions } from "./benefits.ts";
import { registerAccountUI } from "./account-ui.ts";

const localUrl = "http://127.0.0.1:8000/v1";
const savedAliases = new Map([
  ["experiential-small-model", "experiential-small"],
  ["experiential-large-model", "experiential-large"],
]);
// Pi uses the first available model as its fallback and clamps thinking before discovery.
const hostedAliases = [
  { id: "experiential-small", supported_reasoning_efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
  { id: "experiential-medium" },
  { id: "experiential-large" },
  ...[...savedAliases.keys()].map(id => ({ id })),
];

function apiRoot(value: string): string {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Set the Experiential gateway URL to an HTTP(S) endpoint without credentials, query, or fragment.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/v1") ? path : path + "/v1";
  return url.href;
}

interface ScopedCatalog extends ModelsStoreEntry {
  gatewayScope: string;
}

function credentialForEndpoint(credential: ApiKeyCredential | undefined, endpoint: string | undefined) {
  if (!endpoint || credential?.env?.EXPLABS_BASE_URL === endpoint) return credential;
  return undefined;
}

function gatewayAuth(name: string, variables: string[], endpoint?: string): ApiKeyAuth {
  const auth = envApiKeyAuth(name + " API key", variables);
  if (!endpoint) return auth;

  const resolve: ApiKeyAuth["resolve"] = async input => {
    const credential = credentialForEndpoint(input.credential, endpoint);
    const result = await auth.resolve({ ...input, credential });
    if (result) {
      return {
        ...result,
        auth: { ...result.auth, baseUrl: endpoint },
        env: { ...result.env, EXPLABS_BASE_URL: endpoint },
      };
    }
  };
  return {
    name: auth.name,
    async login(interaction) {
      const credential = await auth.login!(interaction);
      return { ...credential, env: { EXPLABS_BASE_URL: endpoint } };
    },
    resolve,
    async check(input) {
      const result = await resolve(input);
      if (result) return { type: "api_key", source: result.source };
    },
  };
}

export function gatewayProvider(id: GatewayId, endpoint: string, host = new Hosted()) {
  const baseUrl = apiRoot(endpoint);
  const hosted = id === "experiential";
  const localEndpoint = hosted ? undefined : baseUrl;
  const catalogRoot = (override?: string) => localEndpoint ?? apiRoot(override ?? baseUrl);
  const keyVariables = hosted ? ["EXPLABS_API_KEY", "EXP_API_KEY"] : ["EXP_GATEWAY_KEY"];
  const name = hosted ? "Experiential Labs" : "Experiential Labs (self-hosted)";
  const provider = createProvider<GatewayApi>({
    id,
    name,
    baseUrl,
    auth: { apiKey: gatewayAuth(name, keyVariables, localEndpoint) },
    api: {
      "openai-completions": openAICompletionsApi(),
      "openai-responses": openAIResponsesApi(),
      "anthropic-messages": anthropicMessagesApi(),
    },
    models: hosted ? parseCatalog({ data: hostedAliases }, id, baseUrl) : [],
    async fetchModels(context) {
      const key = context.credential?.type === "api_key" && context.credential.key;
      if (!key) throw new Error("Sign in to " + name + " in Pi before refreshing its models.");
      const root = catalogRoot(context.baseUrl);
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]);
      async function list(url: string) {
        const response = await fetch(url, {
          headers: { Accept: "application/json", Authorization: "Bearer " + key }, signal, redirect: "error",
        });
        if (!response.ok) {
          const hint = response.status === 401 || response.status === 403 ? " Check the gateway API key." : "";
          throw new Error(name + " model discovery returned HTTP " + response.status + "." + hint);
        }
        return response.json();
      }
      const hasNativeCatalog = hosted && new URL(root).pathname.endsWith("/api/v1");
      const account = hosted && root === hostedUrl ? host.use(gatewayScope(root, key)) : undefined;
      const benefits = account?.refresh(key, context.force);
      const [catalog, capabilities] = await Promise.all([
        list(root + "/models"),
        hasNativeCatalog ? list(new URL("../../v1/models", root + "/").href).catch(() => undefined) : undefined,
      ]);
      const models = parseCatalog(catalog, id, root, capabilities);
      if (hasNativeCatalog) {
        let promos = new Map<string, number>();
        await fillHostedMetadata(models, catalog.data, context.stored, new URL("../models", root + "/"), list,
          account ? page => { promos = promotions(page); } : undefined);
        await benefits;
        if (!context.signal.aborted) account?.setCatalog(models, catalog.data, promos);
        for (const [alias, current] of savedAliases) {
          const model = models.find(model => model.id === current);
          if (model && !models.some(model => model.id === alias)) models.push({ ...model, id: alias });
        }
      }
      return models;
    },
  });

  // Pi stores one catalog per provider ID. Private aliases and model endpoints belong to one key and gateway.
  const refresh = provider.refreshModels!;
  provider.refreshModels = async context => {
    const credential = context.credential?.type === "api_key" ? context.credential : undefined;
    const key = credentialForEndpoint(credential, localEndpoint)?.key;
    const effectiveKey = key || keyVariables.map(variable => process.env[variable]).find(Boolean);
    const root = catalogRoot(context.baseUrl);
    const scope = effectiveKey && gatewayScope(root, effectiveKey);
    if (hosted) host.use(root === hostedUrl ? scope : undefined);
    const stored = context.stored as Readonly<ScopedCatalog> | undefined;
    await refresh({
      ...context,
      stored: scope && stored?.gatewayScope === scope ? stored : { models: [] },
      publish: publication => {
        if (!publication.persist || !scope) return context.publish(publication);
        // Labels are live account and route information. An offline catalog cannot confirm them.
        const models = publication.persist.models.map(({ label, ...model }) => model);
        const persist: ScopedCatalog = { ...publication.persist, models, gatewayScope: scope };
        return context.publish({ ...publication, persist });
      },
    });
  };
  return provider;
}

export default function experiential(pi: ExtensionAPI): void {
  const host = new Hosted();
  pi.registerProvider(gatewayProvider("experiential", hostedUrl, host));
  registerAccountUI(pi, host);
  if (process.env.EXPLABS_BASE_URL || process.env.EXP_GATEWAY_KEY) {
    pi.registerProvider(gatewayProvider("experiential-local", process.env.EXPLABS_BASE_URL || localUrl));
  }
}
