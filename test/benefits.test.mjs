import assert from "node:assert/strict";
import { test } from "node:test";
import { offerFor, parseAccount, planDiscounts, promotions } from "../src/benefits.ts";

const now = Date.parse("2026-12-19T18:00:00Z");
const today = { limit_credits: 700, remaining_credits: 5, resets_at: "2026-12-20T00:00:00Z" };
const tokenWindow = { limit_tokens: 1000000, remaining_tokens: 1200, resets_at: today.resets_at };
const discounts = planDiscounts({ models: [
  { slug: "demo", free: 0, pro: 50, max: 75, ultra: 100 },
  { slug: "bad", pro: 500 }, { slug: "plan-free", pro: 100 },
] });
function account(plan) {
  return parseAccount({ data: { total_credits: 45, total_usage: 12.5, plan } });
}
const pro = { tier: "pro", allowance: { today } };
const benefit = (plan, slug = "demo", promo = 0, time = now) =>
  offerFor("vendor/" + slug, slug, account(plan), discounts, new Map([[slug, promo]]), time);

test("keeps wallet and allowance units separate and treats a missing plan as unknown", () => {
  assert.deepEqual(account(null).wallet, { used: 1250, total: 4500 });
  assert.equal(account(null).tier, undefined);
  assert.equal(benefit(null), undefined);
  assert.equal(parseAccount({ data: { total_credits: "45" } }), undefined);
  assert.equal(account(pro).today.remaining, 5);
  assert.equal(account(pro).today.limit, 700);
  assert.equal(account(pro).today.reset, Date.parse(today.resets_at));
  assert.equal(benefit({ tier: "pro" }), undefined);
  assert.equal(benefit(pro, "bad"), undefined);
});

test("uses the better eligible offer while the current plan allowance applies", () => {
  assert.equal(benefit(pro, "demo", 25).label, "50% off");
  assert.equal(benefit(pro, "demo", 75).label, "75% off · Promo");
  assert.equal(benefit({ ...pro, tier: "max" }).label, "75% off");
  assert.equal(benefit({ ...pro, tier: "ultra" }).label, "Free on Ultra");
  assert.equal(benefit(pro, "plan-free").label, "Free on Pro");
  const exhausted = { ...pro, allowance: { today: { ...today, remaining_credits: 0 } } };
  assert.equal(benefit(exhausted, "plan-free"), undefined);
  assert.equal(benefit(exhausted, "demo", 25).label, "25% off · Promo");
  assert.equal(benefit(pro, "demo", 0, Date.parse(today.resets_at)), undefined);
  const retiring = { ...pro, retiring_benefits: [
    { slug: "demo", plan: "pro", percent_off: 100, ends_at: "2026-12-19T18:01:00Z" },
  ] };
  assert.equal(benefit(retiring).label, "Free on Pro");
  assert.equal(benefit(retiring, "demo", 0, now + 60_000).label, "50% off");
});

test("keeps explicit free-only and priority variants independent of the base model", () => {
  const offer = suffix => offerFor("vendor/demo" + suffix, "demo", account(pro), discounts, new Map([["demo", 60]]), now);
  assert.equal(offer(":free").label, "Free only");
  assert.equal(offer(":fast"), undefined);
  assert.equal(offer(":online"), undefined);
  assert.equal(offer("").label, "60% off · Promo");
});

test("includes only eligible, listed promotions and excludes free-only benefits on base models", () => {
  const promo = { id: "p", slugs: ["demo", "hidden"], listed_slugs: ["demo"], percent_off: 50, requires_payment: true };
  assert.equal(promotions({ promotions: [promo] }).size, 0);
  const page = { payment_eligible_promotion_ids: ["p"], promotions: [
    promo, { ...promo, percent_off: 25 }, { ...promo, display_only: true, free: true },
    { ...promo, free_only_via_suffix: true, free: true },
    { ...promo, id: "ineligible", percent_off: 75 }, { slugs: ["gift"], free: true },
  ] };
  assert.deepEqual([...promotions(page)], [["demo", 50], ["gift", 100]]);
});

test("free core and per-model token windows respect shared limits", () => {
  const free = { tier: "free", free_core: { models: [{ slug: "demo" }], today: tokenWindow, continue_on_credits: false } };
  assert.equal(account(free).continueOnCredits, false);
  assert.equal(account(free).today.unit, "tokens");
  assert.equal(benefit(free).label, "Free core");
  assert.equal(benefit(free, "other"), undefined);
  const shared = { ...pro, included_models: [{ slug: "demo", windows: [tokenWindow] }] };
  assert.equal(benefit(shared).label, "Free on Pro");
  assert.equal(benefit({ ...shared, org_wide: [{ ...tokenWindow, remaining_tokens: 0 }] }), undefined);
});
