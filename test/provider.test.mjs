import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createModels, getSupportedThinkingLevels, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { gatewayProvider } from "../src/index.ts";

const id = "experiential-local";
const endpoint = "http://127.0.0.1:8000/v1";

test("hosted startup aliases work offline and saved alias spellings refresh with their models", async t => {
  const models = createModels({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore() });
  const provider = "experiential";
  const root = "https://gateway.test/api/v1";
  models.setProvider(gatewayProvider(provider, root));
  const find = id => models.getModel(provider, id);
  for (const size of ["small", "medium", "large"]) assert.ok(find("experiential-" + size));
  assert.ok(find("experiential-small-model"));
  assert.ok(find("experiential-large-model"));
  await models.login(provider, "api_key", { prompt: async () => "test-key", notify() {} });
  t.mock.method(globalThis, "fetch", async url => {
    if (url === root + "/models") return Response.json({ data: [
      { id: "experiential-small", context_length: 100_000, max_input_tokens: 80_000 },
      { id: "experiential-large", max_input_tokens: 150_000 },
      { id: "experiential-large-model", max_input_tokens: 90_000 },
    ] });
    return Response.json({ data: [
      { id: "experiential-small", supported_reasoning_efforts: ["low", "high"], input_cost_per_million_tokens_usd: 0.1 },
    ] });
  });
  assert.equal((await models.refresh()).errors.size, 0);
  await models.refresh({ allowNetwork: false });
  const small = find("experiential-small-model");
  assert.equal(small.id, "experiential-small-model");
  assert.equal(small.contextWindow, 80_000);
  assert.equal(small.cost.input, 0.1);
  assert.deepEqual(getSupportedThinkingLevels(small), ["low", "high"]);
  assert.equal(find("experiential-large-model").contextWindow, 90_000);
});

test("Pi login, refresh, offline restore, and key rotation use the active gateway account", async t => {
  const credentials = new InMemoryCredentialStore();
  const modelsStore = new InMemoryModelsStore();
  const models = createModels({ credentials, modelsStore });
  models.setProvider(gatewayProvider(id, endpoint));
  const login = key => models.login(id, "api_key", {
    prompt: async prompt => { assert.equal(prompt.type, "secret"); return key; },
    notify() {},
  });
  await login("account-A");
  let response = Response.json({ data: [{ id: "private-a" }] });
  let sentKey;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, endpoint + "/models");
    assert.ok(options.signal instanceof AbortSignal);
    sentKey = options.headers.Authorization;
    return response.clone();
  });
  assert.equal((await models.refresh()).errors.size, 0);
  assert.equal(sentKey, "Bearer account-A");
  assert.ok(models.getModel(id, "private-a"));
  assert.ok(!JSON.stringify(await modelsStore.read(id)).includes("account-A"));

  const offline = createModels({ credentials, modelsStore });
  offline.setProvider(gatewayProvider(id, endpoint));
  await offline.refresh({ allowNetwork: false });
  assert.ok(offline.getModel(id, "private-a"));
  offline.setProvider(gatewayProvider(id, "http://127.0.0.1:8001/v1"));
  await offline.refresh({ allowNetwork: false });
  assert.deepEqual(offline.getModels(id), []);

  response = new Response("unavailable", { status: 503 });
  assert.match((await models.refresh()).errors.get(id).message, /HTTP 503/);
  assert.ok(models.getModel(id, "private-a"));
  await login("account-B");
  response = new Response("denied", { status: 401 });
  assert.match((await models.refresh()).errors.get(id).message, /HTTP 401/);
  assert.equal(sentKey, "Bearer account-B");
  assert.deepEqual(models.getModels(id), []);
  response = Response.json({ data: [] });
  assert.equal((await models.refresh()).errors.size, 0);
  assert.deepEqual((await modelsStore.read(id)).models, []);
});

test("a self-hosted login is only used at the gateway where it was saved", async t => {
  let envKey;
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials, authContext: {
    env: async name => name === "EXP_GATEWAY_KEY" ? envKey : undefined,
    fileExists: async () => false,
  } });
  models.setProvider(gatewayProvider(id, endpoint));
  await models.login(id, "api_key", { prompt: async () => "key-for-a", notify() {} });
  assert.equal((await models.getAuth(id)).auth.apiKey, "key-for-a");

  const other = "http://127.0.0.1:8001/v1";
  models.setProvider(gatewayProvider(id, other));
  assert.equal(await models.getAuth(id), undefined);
  assert.equal(await models.checkAuth(id), undefined);
  await credentials.modify(id, async () => ({ type: "api_key", key: "unscoped-key" }));
  assert.equal(await models.getAuth(id), undefined);
  envKey = "key-for-b";
  assert.deepEqual((await models.getAuth(id)).auth, { apiKey: "key-for-b", baseUrl: other });
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, other + "/models");
    assert.equal(options.headers.Authorization, "Bearer key-for-b");
    return Response.json({ data: [{ id: "private-b" }] });
  });
  assert.equal((await models.refresh()).errors.size, 0);
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(models.getModel(id, "private-b"));
});

test("hosted discovery keeps known efforts during a capabilities outage and isolates them by key", async t => {
  const root = "https://gateway.test/proxy/api/v1";
  const models = createModels({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore() });
  models.setProvider(gatewayProvider("experiential", root));
  const login = key => models.login("experiential", "api_key", { prompt: async () => key, notify() {} });
  const catalog = { data: ["flash", "limited"].map(id => ({ id, supported_parameters: ["tools", "reasoning"] })) };
  const detailed = { data: [{ id: "flash", supported_reasoning_efforts: ["none", "high", "max"] },
    { id: "limited", supports_reasoning: false, supported_reasoning_efforts: [] }] };
  const platform = "https://gateway.test/proxy/api/models?supports=reasoning&limit=500&offset=0";
  let capabilities;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([url, options.headers.Authorization]);
    assert.equal(options.redirect, "error");
    if (url === root + "/models") return Response.json(catalog);
    if (url === platform) return new Response(null, { status: 503 });
    assert.equal(url, "https://gateway.test/proxy/v1/models");
    return capabilities ? Response.json(capabilities) : new Response(null, { status: 404 });
  });
  const levels = async () => {
    assert.equal((await models.refresh()).errors.size, 0);
    return catalog.data.map(({ id }) => getSupportedThinkingLevels(models.getModel("experiential", id)));
  };
  const defaults = ["off", "minimal", "low", "medium", "high"];
  await login("key-a");
  assert.deepEqual(await levels(), [defaults, defaults]);
  capabilities = detailed;
  assert.deepEqual(await levels(), [["off", "high", "max"], ["off"]]);
  capabilities = undefined;
  assert.deepEqual(await levels(), [["off", "high", "max"], ["off"]]);
  capabilities = { data: [{ id: "flash" }, { id: "limited", supported_reasoning_efforts: ["low"] }] };
  assert.deepEqual(await levels(), [["off", "high", "max"], ["low"]]);
  capabilities = { data: [{ id: "flash" }, { id: "limited" }] };
  await login("key-b");
  assert.deepEqual(await levels(), [defaults, defaults]);
  assert.deepEqual(calls.slice(-3).sort(), [
    [root + "/models", "Bearer key-b"], ["https://gateway.test/proxy/v1/models", "Bearer key-b"], [platform, "Bearer key-b"],
  ].sort());
  assert.equal(calls.filter(([url]) => url === platform).length, 4);
});

test("hosted discovery uses the ordered default route when a catalog page omits it", async t => {
  const root = "https://gateway.test/api/v1";
  const slug = "deepseek-v4.1-flash";
  const ids = ["vendor/" + slug, "vendor/" + slug + ":fast", "vendor/" + slug + ":free"];
  const disabledVariant = "vendor/" + slug + ":online";
  const providers = [
    { id: "later", capabilities: { supported_reasoning_efforts: ["low"] } },
    { id: "closed", available_to_org: false, capabilities: { supported_reasoning_efforts: ["minimal"] } },
    { id: "lead", capabilities: { supported_reasoning_efforts: ["none", "high", "max"] } },
  ];
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url);
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/api/v1/models") return Response.json({ data: [
      { id: ids[0], canonical_slug: slug, supported_parameters: ["tools", "reasoning"] },
      { id: ids[1], canonical_slug: slug },
      { id: ids[2], canonical_slug: slug + ":free", supported_parameters: ["tools", "reasoning"] },
      { id: disabledVariant, canonical_slug: slug + ":online", supported_parameters: ["tools", "reasoning"] },
    ] });
    if (pathname === "/v1/models") return Response.json({ data: [
      { id: slug },
      { id: slug + ":free" },
      { id: slug + ":online", supports_reasoning: false },
    ] });
    if (pathname === "/api/models") {
      const row = searchParams.get("offset") === "0" ? { model: { slug: "catalog-only" } }
        : { model: { slug }, providers, default_provider_ids: [] };
      return Response.json({ models: [row], total: 3 });
    }
    if (pathname === "/api/models/" + slug) return Response.json({ providers, default_waterfall: [
      { position: 2, model_provider_id: "later" }, { position: 0, model_provider_id: "closed" },
      { position: 1, model_provider_id: "lead" },
    ] });
    return new Response(null, { status: 404 });
  });
  const models = createModels();
  models.setProvider(gatewayProvider("experiential", root));
  await models.login("experiential", "api_key", { prompt: async () => "test-key", notify() {} });
  assert.equal((await models.refresh()).errors.size, 0);
  for (const id of ids) assert.deepEqual(getSupportedThinkingLevels(models.getModel("experiential", id)), ["off", "high", "max"]);
  assert.deepEqual(getSupportedThinkingLevels(models.getModel("experiential", disabledVariant)), ["off"]);
  assert.equal(models.getModel("experiential", "catalog-only"), undefined);
  assert.equal(calls.filter(url => new URL(url).pathname === "/api/models").length, 2);
  assert.equal(calls.filter(url => new URL(url).pathname === "/api/models/" + slug).length, 1);
});

test("hosted discovery applies platform input budgets without extra per-model requests", async t => {
  const root = "https://gateway.test/api/v1";
  const calls = [];
  const catalog = { data: [
    { id: "vendor/chat", canonical_slug: "chat", context_length: 100_000, supported_parameters: ["tools"] },
    { id: "vendor/chat:fast", canonical_slug: "chat", context_length: 100_000, max_input_tokens: 60_000 },
    { id: "vendor/plain", canonical_slug: "plain", context_length: 50_000, supported_parameters: ["tools"] },
    { id: "vendor/missing", canonical_slug: "missing", context_length: 32_000, supported_parameters: ["tools"] },
  ] };
  const native = { data: [
    { id: "chat", supports_reasoning: true, supported_reasoning_efforts: ["low"], maximum_output_tokens: 20_000 },
    { id: "plain", supports_reasoning: false, maximum_output_tokens: 10_000 },
    { id: "missing", supports_reasoning: false, maximum_output_tokens: 4096 },
  ] };
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url);
    if (url === root + "/models") return Response.json(catalog);
    if (url === "https://gateway.test/v1/models") return Response.json(native);
    if (url === "https://gateway.test/api/models?supports=tools&limit=500&offset=0") {
      return Response.json({ models: [
        { model: { slug: "chat", max_input_tokens: 100_000 } },
        { model: { slug: "plain", max_input_tokens: 38_000 } },
      ], total: 2 });
    }
    return new Response(null, { status: 404 });
  });
  const models = createModels();
  models.setProvider(gatewayProvider("experiential", root));
  await models.login("experiential", "api_key", { prompt: async () => "test-key", notify() {} });
  assert.equal((await models.refresh()).errors.size, 0);
  const loaded = catalog.data.map(({ id }) => models.getModel("experiential", id));
  assert.deepEqual(loaded.map(m => [m.contextWindow, m.maxTokens]), [
    [100_000, 20_000], [60_000, 20_000], [38_000, 10_000], [27_904, 4096],
  ]);
  assert.deepEqual(getSupportedThinkingLevels(loaded[0]), ["low"]);
  assert.equal(calls.length, 3);
});

test("Pi sends the selected efforts over the hosted Messages, Responses, and chat endpoints", async t => {
  const claude = "anthropic/claude-demo";
  const gpt = "openai/gpt-5-demo";
  const flashSlug = "deepseek-v4.1-flash-uncensored";
  const flash = "deepseek/" + flashSlug;
  const requests = [];
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/api/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: claude, canonical_slug: "claude-demo" }, { id: gpt, canonical_slug: "gpt-5-demo" },
        { id: flash, canonical_slug: flashSlug, supported_parameters: ["tools", "reasoning"] }] }));
      return;
    }
    if (pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "claude-demo", supported_reasoning_efforts: ["high", "max"] },
        { id: flashSlug, object: "model", created: 0, owned_by: "exp" },
        { id: "gpt-5-demo", supported_reasoning_efforts: ["xhigh", "max"] }] }));
      return;
    }
    if (pathname === "/api/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ models: [{ model: { slug: flashSlug }, default_provider_ids: ["cloud"],
        providers: [
          { id: "other", capabilities: { supported_reasoning_efforts: ["medium"] } },
          { id: "cloud", capabilities: { supported_reasoning_efforts: ["none", "low", "high", "max"] } },
        ] }], total: 1 }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ path: pathname, headers: req.headers, body });
    if (pathname === "/api/v1/chat/completions") {
      const chunk = { id: "chat-1", object: "chat.completion.chunk", created: 1, model: flash,
        choices: [{ index: 0, delta: { role: "assistant", content: "Ready" }, finish_reason: "stop" }] };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
      return;
    }
    const item = { id: "msg_1", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Ready", annotations: [] }] };
    const responseEvents = [
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, delta: "Ready" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item] } },
    ];
    const messageEvents = [
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: claude,
        content: [], usage: { input_tokens: 1, output_tokens: 0 }, stop_reason: null, stop_sequence: null } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Ready" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    if (pathname !== "/api/v1/messages" && pathname !== "/api/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of pathname === "/api/v1/messages" ? messageEvents : responseEvents) {
      res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    }
    res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const models = createModels();
  models.setProvider(gatewayProvider("experiential", "http://127.0.0.1:" + server.address().port + "/api/v1"));
  await models.login("experiential", "api_key", { prompt: async () => "test-hosted-key", notify() {} });
  assert.equal((await models.refresh()).errors.size, 0);
  assert.deepEqual(getSupportedThinkingLevels(models.getModel("experiential", flash)), ["off", "low", "high", "max"]);
  for (const [modelId, reasoning] of [[claude, "max"], [gpt, "xhigh"], [flash], [flash, "low"], [flash, "high"], [flash, "max"]]) {
    const model = models.getModel("experiential", modelId);
    const message = await models.completeSimple(model, {
      messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
    }, { reasoning, signal: AbortSignal.timeout(5000) });
    assert.equal(message.stopReason, "stop", requests.at(-1)?.path + " " + message.errorMessage);
    assert.equal(message.content.find(part => part.type === "text")?.text, "Ready");
  }
  assert.deepEqual(requests.map(({ path, body }) => [path, body.model, body.reasoning_effort ?? body.reasoning?.effort ?? body.output_config?.effort]), [
    ["/api/v1/messages", claude, "max"], ["/api/v1/responses", gpt, "xhigh"],
    ["/api/v1/chat/completions", flash, "none"], ["/api/v1/chat/completions", flash, "low"], ["/api/v1/chat/completions", flash, "high"],
    ["/api/v1/chat/completions", flash, "max"],
  ]);
  assert.equal(requests[0].body.thinking.type, "adaptive");
  assert.equal(requests[0].headers["x-api-key"], "test-hosted-key");
  assert.equal(requests[1].headers.authorization, "Bearer test-hosted-key");
});
