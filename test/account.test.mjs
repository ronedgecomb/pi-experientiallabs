import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createModels, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { gatewayProvider } from "../src/index.ts";
import { hostedUrl, Hosted } from "../src/hosted-account.ts";
import { registerAccountUI } from "../src/account-ui.ts";

const provider = "experiential";
const origin = new URL(hostedUrl).origin;
const id = "vendor/chat";
const offers = { models: [{ slug: "chat", pro: 100, max: 100, free: 0 }] };
const credits = (remaining = 600, tier = "pro") => ({ data: {
  total_credits: 100, total_usage: 22.5, plan: { tier, allowance: { today: {
    remaining_credits: remaining, limit_credits: 700, resets_at: new Date(Date.now() + 3_600_000).toISOString(),
  } } },
} });

function setup(t) {
  const host = new Hosted();
  const store = new InMemoryModelsStore();
  const models = createModels({ credentials: new InMemoryCredentialStore(), modelsStore: store });
  models.setProvider(gatewayProvider(provider, hostedUrl, host));
  const calls = [];
  const state = {
    credits: credits(), offers, key: "key-a", sale: "Sale Model",
    usage: { usage_daily: 1.25, usage_weekly: 3.5, usage_monthly: 8, limit_remaining: 10, limit_reset: "monthly" },
  };
  const login = async key => {
    state.key = key;
    await models.login(provider, "api_key", { prompt: async () => key, notify() {} });
  };
  const count = path => calls.filter(call => call.path === path).length;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { pathname: path, searchParams } = new URL(url);
    calls.push({ path, key: options.headers.Authorization, origin: new URL(url).origin,
      redirect: options.redirect, viewerPlan: searchParams.get("include_viewer_plan") });
    if (path === "/api/v1/credits") return state.credits ? Response.json(state.credits) : new Response(null, { status: 503 });
    if (path === "/api/v1/key") {
      if (state.onUsage) return state.onUsage(options.signal);
      return Response.json({ data: state.usage });
    }
    if (path === "/api/plan-discounts") return Response.json(state.offers);
    if (path === "/api/v1/models") return Response.json({ data: [
      { id, name: state.name, canonical_slug: "chat", pricing: { prompt: "0.000002", completion: "0.000003" } },
      { id: id + ":free", canonical_slug: "chat" }, { id: id + ":fast", canonical_slug: "chat" },
      { id: "vendor/sale", name: state.sale, canonical_slug: "sale" }, { id: "vendor/unknown" },
    ] });
    if (path === "/v1/models") return Response.json({ data: [
      { id: "chat", data_policy: { zdr: true }, supports_reasoning: false },
      { id: "sale", data_policy: { zdr_on_request: true }, supports_reasoning: false },
    ] });
    if (path === "/api/models") return Response.json({ models: [], total: 0,
      payment_eligible_promotion_ids: ["active"],
      promotions: [{ id: "active", requires_payment: true, slugs: ["sale"], percent_off: 25 }],
    });
    return new Response(null, { status: 404 });
  });

  const actions = {};
  const statuses = [];
  const switched = [];
  const tui = { terminal: { rows: 24 }, requestRender() {} };
  const style = text => "\x1b[1m" + text + "\x1b[22m";
  const theme = { fg: (_, text) => style(text), bg: (_, text) => style(text), bold: style, underline: style };
  let panel;
  let closed;
  const ctx = {
    mode: "tui", model: { provider, id }, scopedModels: [],
    modelRegistry: {
      getProvider: () => ({ baseUrl: hostedUrl }),
      getProviderAuth: async () => ({ auth: { apiKey: state.key } }),
      refresh: options => models.refresh(options),
      find: (name, id) => models.getModel(name, id),
    },
    ui: {
      theme: { fg: (color, text) => "[" + color + "]" + text },
      setStatus(key, value) { assert.equal(key, provider); statuses.push(value); },
      custom(factory, options) {
        assert.equal(options.overlay, true);
        assert.equal(options.overlayOptions.anchor, "center");
        return new Promise(resolve => {
          panel = factory(tui, theme, getKeybindings(), () => {
            panel.dispose();
            panel = undefined;
            resolve();
          });
          panel.focused = true;
        });
      },
      notify(...args) { assert.fail("Unexpected notification " + args); },
    },
  };
  registerAccountUI({
    on: (event, action) => { actions[event] = action; },
    async setModel(model) { switched.push(model.id); return !state.switchFailed; },
    registerCommand(name, command) { actions[name] = command.handler; },
  }, host);
  const emit = async (event, data = {}) => {
    await actions[event](data, ctx);
    await setImmediate();
  };
  function screen(width = 76, rows = 24) {
    tui.terminal.rows = rows;
    panel.invalidate();
    const lines = panel.render(width);
    assert.ok(lines.length <= Math.max(1, rows - 2));
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, stripTerminalSequences(line));
      assert.doesNotMatch(line, /[\r\n]/);
    }
    return lines.map(stripTerminalSequences).join("\n");
  }
  async function open() {
    closed = emit(provider);
    await setImmediate();
    return screen();
  }
  async function press(...keys) {
    for (const key of keys) panel.handleInput(key);
    await setImmediate();
    if (panel) return screen();
    await closed;
  }
  t.after(() => {
    panel?.dispose();
    actions.session_shutdown({}, ctx);
  });
  return { state, login, models, store, calls, count, statuses, switched, ctx, emit, open, press, screen };
}

test("Pi labels exact hosted routes, caches public discounts, and stores no account metadata", async t => {
  const { state, login, models, store, calls, count } = setup(t);
  await login("key-a");
  const label = model => models.getModel(provider, model)?.label;
  assert.equal((await models.refresh()).errors.size, 0);
  assert.equal(label(id), "Free on Pro · ZDR");
  assert.equal(label(id + ":free"), "Free only");
  assert.equal(label(id + ":fast"), undefined);
  assert.equal(label("vendor/sale"), "25% off · Promo");
  assert.equal(label("vendor/unknown"), undefined);
  assert.equal(models.getModel(provider, id).cost.input, 2);
  assert.equal(models.getModel(provider, id).rank, undefined);
  assert.equal(calls.find(call => call.path === "/api/models").viewerPlan, "true");
  assert.equal(count("/api/models"), 1);
  for (const call of calls) {
    assert.equal(call.origin, origin);
    assert.equal(call.redirect, "error");
    assert.equal(call.key, call.path === "/api/plan-discounts" ? undefined : "Bearer key-a");
  }
  const saved = await store.read(provider);
  assert.doesNotMatch(JSON.stringify(saved), /label|key-a|remaining_credits|Free on Pro|wallet/);
  const requests = calls.length;
  await models.refresh({ allowNetwork: false });
  assert.equal(label(id), undefined);
  assert.equal(calls.length, requests);

  await models.refresh();
  assert.equal(count("/api/plan-discounts"), 1);
  assert.equal(count("/api/v1/credits"), 1);
  assert.equal(label(id), "Free on Pro · ZDR");
  state.credits = credits(0);
  await login("key-b");
  await models.refresh();
  assert.equal(count("/api/v1/credits"), 2);
  assert.equal(label(id), "ZDR");
  assert.equal(label(id + ":free"), "Free only");

  state.credits = undefined;
  state.offers = undefined;
  assert.equal((await models.refresh({ force: true })).errors.size, 0);
  assert.equal(label(id), "ZDR");
  assert.equal(label("vendor/sale"), "25% off · Promo");
});

test("footer shows daily credits left and the dollar balance, with lifetime usage in details", async t => {
  const { state, login, emit, models, statuses, open, press } = setup(t);
  state.credits = credits(700);
  state.credits.data.total_credits = 76.0777;
  state.credits.data.total_usage = 30.74;
  await login("key-a");
  await models.refresh();
  await emit("session_start");
  assert.equal(statuses.at(-1).replace(/\[\w+\]/g, ""),
    "Pro · Included · 700/700 daily credits left · $45.34 balance");
  const overview = await open();
  assert.match(overview, /Account balance +4,533.77 credits · \$45.34/);
  assert.match(overview, /Daily credits left +700 \/ 700/);
  assert.doesNotMatch(overview, /Lifetime|This API key/);
  assert.match(await press("\x1b[Z"), /Lifetime credits used +3,074 \/ 7,607.77 granted/);
});

test("footer keeps token units and shows the balance alone when plan details are missing", async t => {
  const { state, login, emit, models, statuses } = setup(t);
  state.credits.data.plan = { tier: "free", free_core: { models: [], today: {
    remaining_tokens: 600_000, limit_tokens: 1_000_000, resets_at: new Date(Date.now() + 3_600_000).toISOString(),
  } } };
  await login("key-a");
  await models.refresh();
  await emit("session_start");
  assert.equal(statuses.at(-1).replace(/\[\w+\]/g, ""),
    "Free · 600,000/1,000,000 daily tokens left · $77.50 balance");
  state.credits.data.plan = null;
  state.credits.data.total_usage = state.credits.data.total_credits;
  await models.refresh({ force: true });
  assert.equal(statuses.at(-1), "[error]$0.00 balance");
});

test("footer follows the model, warns at low and exhausted allowance, and clears on switch", async t => {
  const { state, login, emit, models, statuses, count } = setup(t);
  state.credits = credits(3);
  await login("key-a");
  await emit("session_start");
  await models.refresh();
  assert.match(statuses.at(-1), /Pro.* · .*success.*Included.* · .*warning.*3\/700 daily credits left · Resets in.* · .*\$77.50 balance/);
  await emit("agent_end");
  assert.equal(count("/api/v1/credits"), 1);
  state.credits = credits(0);
  await models.refresh({ force: true });
  assert.match(statuses.at(-1), /error.*Daily credits exhausted · Resets in/);
  assert.doesNotMatch(statuses.at(-1), /Included/);
  await emit("model_select", { model: { provider: "experiential-local", id } });
  assert.equal(statuses.at(-1), undefined);
  await models.refresh();
  assert.equal(statuses.at(-1), undefined);
  await emit("model_select", { model: { provider, id: "vendor/sale" } });
  assert.match(statuses.at(-1), /25% off · Promo/);
  await emit("session_shutdown");
  assert.equal(statuses.at(-1), undefined);
});

test("a late answer cannot restore a footer after a switch and non-interactive modes stay quiet", async t => {
  const { ctx, emit, statuses, calls } = setup(t);
  ctx.mode = "rpc";
  await emit("session_start");
  assert.equal(statuses.length, 0);
  ctx.mode = "tui";
  ctx.modelRegistry.getProvider = () => ({ baseUrl: "https://gateway.test/api/v1" });
  await emit("session_start");
  assert.equal(calls.length, 0);
  ctx.modelRegistry.getProvider = () => ({ baseUrl: hostedUrl });
  const delayed = Promise.withResolvers();
  ctx.modelRegistry.getProviderAuth = () => delayed.promise;
  await emit("session_start");
  await emit("model_select", { model: { provider: "other" } });
  delayed.resolve({ auth: { apiKey: "key-a" } });
  await setImmediate();
  assert.equal(calls.length, 0);
  assert.equal(statuses.at(-1), undefined);
});

test("countdown ticks stay local, reset reloads the wallet, and public rates expire", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-19T20:00:00Z") });
  const { login, state, emit, models, statuses, count } = setup(t);
  await login("key-a");
  state.credits = credits(0);
  await models.refresh();
  await emit("session_start");
  assert.match(statuses.at(-1), /Resets in 1h 0m/);
  t.mock.timers.tick(60_001);
  assert.match(statuses.at(-1), /Resets in 59m/);
  assert.equal(count("/api/v1/credits"), 1);
  state.credits = credits(700);
  state.offers = { models: [{ slug: "chat", pro: 15 }] };
  t.mock.timers.tick(3_540_000);
  await setImmediate();
  assert.equal(count("/api/v1/credits"), 2);
  assert.equal(statuses.at(-1).replace(/\[\w+\]/g, ""),
    "Pro · 15% off · 700/700 daily credits left · $77.50 balance");
  await models.refresh();
  assert.equal(count("/api/plan-discounts"), 2);
  assert.equal(models.getModel(provider, id).label, "15% off · ZDR");
});

test("account overlay separates usage, browses exact IDs and preserves the selection on refresh", async t => {
  const { state, login, open, press, count, switched } = setup(t);
  state.credits = credits(699.88);
  state.credits.data.plan.allowance.billing_cycle = { remaining_credits: 1500, limit_credits: 2000,
    resets_at: new Date(Date.now() + 10_000_000).toISOString() };
  await login("key-a");
  const overview = await open();
  assert.match(overview, /7,750 credits · \$77.50/);
  assert.match(overview, />99% +Resets/);
  assert.match(overview, /Standard +\$2.00 +\$3.00/);
  assert.match(overview, /Your estimate +\$0.00 +\$0.00/);
  const list = await press("\t");
  assert.match(list, /Benefits \(3\)/);
  assert.match(list, /› vendor\/chat +Free on Pro +✓/);
  assert.match(list, /vendor\/chat:free +Free only/);
  assert.match(list, /Sale Model +25% off · Promo/);
  const detail = await press("\r");
  assert.match(detail, /Current model/);
  assert.match(detail, /Zero data retention/);
  await press("\x1b", "/", ..."vendor/sale", "\r");
  const sale = await press("\r");
  assert.match(sale, /vendor\/sale/);
  assert.match(sale, /Token rates unavailable/);
  assert.doesNotMatch(sale, /\$0\.00|Zero data retention/);
  assert.match(await press("r"), /Sale Model +25% off · Promo/);
  const filtered = await press("\x1b");
  assert.match(filtered, /\/ vendor\/sale/);
  assert.doesNotMatch(filtered, /vendor\/chat/);
  assert.match(await press("\x1b"), /vendor\/chat/);
  const usage = await press("\t");
  assert.match(usage, /Lifetime credits used +2,250 \/ 10,000 granted/);
  assert.match(usage, /Billing cycle credits left +1,500 \/ 2,000/);
  assert.match(usage, /This API key[\s\S]+Spent today +\$1.25/);
  assert.match(usage, /This week +\$3.50/);
  assert.match(usage, /This month +\$8.00/);
  assert.match(usage, /Budget left +\$10.00/);
  assert.match(usage, /Budget resets +monthly/);
  assert.equal(await press("\x1b"), undefined);
  assert.deepEqual(switched, []);
  assert.equal(count("/api/v1/key"), 2);
  assert.equal(count("/api/v1/credits"), 2);
  assert.equal(count("/api/v1/models"), 2);
  assert.equal(count("/api/plan-discounts"), 1);
});

test("search accepts shortcut letters, shows empty results, and never switches while typing", async t => {
  const { login, open, press, count, switched } = setup(t);
  await login("key-a");
  await open();
  const empty = await press("\t", "/", ..."zzrr");
  assert.match(empty, /No matching models/);
  assert.equal(count("/api/v1/key"), 1);
  assert.match(await press("\x1b", "/", ..."zdr", "\r"), /vendor\/chat +Free on Pro/);
  assert.doesNotMatch(await press("\r"), /vendor\/sale/);
  assert.deepEqual(switched, []);
});

test("small screens prioritize rates and search matches visible names or exact ID fragments", async t => {
  const { state, login, open, screen, press } = setup(t);
  state.name = "GPT-5 Mini";
  state.sale = "Gemini Helium";
  await login("key-a");
  await open();
  const compact = screen(38, 14);
  assert.match(compact, /GPT-5 Mini +Included/);
  assert.match(compact, /Your estimate +\$0.00 +\$0.00/);
  const results = await press("\t", "/", ..."gemini", "\r");
  assert.match(results, /Gemini Helium/);
  assert.doesNotMatch(results, /GPT-5 Mini/);
  await press("\x1b", "/", ..."vendor/chat zdr", "\r", "\r");
  assert.match(screen(38), /vendor\/chat/);
});

test("switching requires an explicit action and respects Pi's session scope", async t => {
  const { login, open, ctx, press, switched, state } = setup(t);
  await login("key-a");
  await open();
  ctx.scopedModels = [{ model: { provider, id } }];
  await press("\t", "\x1b[B", "\r");
  assert.match(await press("s"), /Outside the session/);
  assert.deepEqual(switched, []);
  ctx.scopedModels = [];
  state.switchFailed = true;
  assert.match(await press("s"), /Model unavailable/);
  state.switchFailed = false;
  assert.equal(await press("\x1b", "\x1b[13;5u"), undefined);
  assert.deepEqual(switched, [id + ":free", id + ":free"]);
});

test("an expired benefit returns to the list instead of opening another model", async t => {
  const { state, login, open, press, switched } = setup(t);
  await login("key-a");
  await open();
  await press("\t", "\r");
  state.credits = credits(0);
  const refreshed = await press("r");
  assert.match(refreshed, /no longer available/);
  assert.doesNotMatch(refreshed, /Free on Pro|Input budget/);
  assert.deepEqual(switched, []);
});

test("the overlay fits small terminals, scrolls and handles long wide names and search strings", async t => {
  const { state, login, open, press, screen } = setup(t);
  state.sale = "模組".repeat(60) + "\nEnd";
  await login("key-a");
  await open();
  function resize() {
    for (const width of [18, 24, 28, 32, 38, 45, 53, 76]) {
      for (const height of [6, 8, 12, 16, 24, 48]) screen(width, height);
    }
  }
  resize();
  assert.match(screen(36, 10), /↑↓ scroll/);
  await press("\x1b[6~");
  await press("\t", "\x1b[6~");
  resize();
  assert.match(await press("\r"), /vendor\/sale/);
  resize();
  await press("\x1b", "/", ..."模組".repeat(40));
  resize();
  await press("\t");
  resize();
});

test("free accounts show token limits and the actual continuation setting", async t => {
  const { state, login, open, press } = setup(t);
  state.usage = { usage_daily: 0.00001 };
  state.credits.data.plan = { tier: "free", free_core: { models: [{ slug: "chat" }], continue_on_credits: false,
    today: { remaining_tokens: 0, limit_tokens: 1000, resets_at: new Date(Date.now() + 600_000).toISOString() } } };
  await login("key-a");
  const overview = await open();
  assert.match(overview, /Daily tokens left +0 \/ 1,000/);
  assert.doesNotMatch(overview, /Your estimate|Included/);
  const usage = await press("\x1b[Z");
  assert.match(usage, /Continue on credits +Off/);
  assert.match(usage, /Spent today +<\$0.01/);
  assert.doesNotMatch(usage, /This month|Budget left/);
});

test("cached data is visible while loading and closing cancels the private key read", async t => {
  const { state, login, open, models, press } = setup(t);
  await login("key-a");
  await models.refresh();
  let signal;
  state.onUsage = async value => {
    signal = value;
    await new Promise(resolve => signal.addEventListener("abort", resolve));
    throw new Error("Aborted");
  };
  const screen = await open();
  assert.match(screen, /Refreshing…/);
  assert.match(screen, /Daily credits left +600 \/ 700/);
  assert.equal(await press("\x1b"), undefined);
  assert.equal(signal.aborted, true);
});

test("partial outages can be retried and changing the credential closes the overlay", async t => {
  const { state, login, open, press, count } = setup(t);
  state.credits = undefined;
  state.usage = undefined;
  await login("key-a");
  assert.match(await open(), /Account unavailable/);
  assert.match(await press("\x1b[Z"), /Key usage unavailable/);
  state.credits = credits();
  state.usage = { usage_daily: 0 };
  assert.match(await press("r"), /Spent today +\$0.00/);
  state.key = "key-b";
  assert.equal(await press("r"), undefined);
  assert.equal(count("/api/v1/key"), 2);
});
