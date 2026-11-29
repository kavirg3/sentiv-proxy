// node test-client-dash.js — the client's live dashboard (Hub v368), fake Boomerang + Supabase.
process.env.BOOMERANG_API_KEY = "AGENCY-KEY";
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
const express = require("express");
const bmr = require("./boomerang-routes");
const router = require("./client-dash-routes");
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };
const now = Date.now(), ago = (days) => new Date(now - days * 864e5).toISOString();
const roles = { "u-owner": "owner", "u-rep": "agent" };
const leads = {
  L1: { id: "L1", agent_id: "u-owner", data: { business: "rewards", company: "Café Test", clientDash: { on: true, v: 2 },
    cardStrategy: { templateId: 777, companyId: "900", status: "live" },
    results: { baseline: { rating: 4.1, reviews: 80, rank: 9, spend: 70, at: now - 60 * 864e5 }, months: [{ m: "2026-10", newReviews: 6, rating: 4.3, rank: 5 }, { m: "2026-11", newReviews: 9, rating: 4.4, rank: 3 }] } } },
  L2: { id: "L2", agent_id: "u-owner", data: { business: "rewards", company: "Off Co", clientDash: { on: false, v: 1 }, cardStrategy: { templateId: 777, companyId: "900" } } },
  L3: { id: "L3", agent_id: "u-owner", data: { business: "sentiv", company: "Not rewards", clientDash: { on: true, v: 1 } } },
  L4: { id: "L4", agent_id: "u-owner", data: { business: "rewards", company: "No card yet", clientDash: { on: true, v: 1 } } },
};
const cards = [
  { id: "c1", status: "installed", createdAt: ago(90), utmSource: "direct", customer: { firstName: "Thandi", surname: "Mokoena", phone: "27821112222" }, countVisits: 14, balance: { numberStampsTotal: 14, numberRewardsUnused: 1 }, totalRewardsEarned: 1, lastStampEarnedAt: ago(1) },
  { id: "c2", status: "installed", createdAt: ago(40), utmSource: "facebook", customer: { firstName: "", phone: "27823334444" }, countVisits: 3, balance: { numberStampsTotal: 3, numberRewardsUnused: 0 }, lastStampEarnedAt: ago(45) },
  { id: "c3", status: "installed", createdAt: ago(1), utmSource: "direct", customer: { firstName: "Sam" }, countVisits: 1, balance: { numberStampsTotal: 1 }, lastStampEarnedAt: ago(1) },
  { id: "c4", status: "deleted", createdAt: ago(5), utmSource: "direct", customer: { firstName: "Gone" } },
  { id: "c5", status: "installed", createdAt: ago(50), utmSource: null, customer: { firstName: "Never" }, balance: {} },
];
const ops = [
  // a scanner visit makes two events in the same minute — must count once, spend once
  { cardId: "c1", eventName: "Stamps earned ", amount: 1, purchaseSum: 80, source: "manager", createdAt: ago(1) },
  { cardId: "c1", eventName: "Visit logged", amount: 1, purchaseSum: 80, source: "manager", createdAt: ago(1) },
  { cardId: "c1", eventName: "Stamps earned ", amount: 1, purchaseSum: 0, source: "manager", createdAt: ago(2) },
  { cardId: "c3", eventName: "Stamps earned ", amount: 1, purchaseSum: 0, source: "manager", createdAt: new Date(Date.parse(cards[2].createdAt) + 60e3).toISOString() },   // first visit, same day they joined → not repeat
  { cardId: "c1", eventName: "Stamps earned by referral", amount: 1, source: "auto", createdAt: ago(1) },   // not a visit
  { cardId: "c2", eventName: "Card installed", amount: 0, createdAt: ago(40) },
];
const J = (status, body) => ({ ok: status < 300, status, json: async () => body });
const calls = [];
bmr._setFetch(async (url, opts = {}) => {
  const k = (opts.headers || {})["X-API-Key"]; calls.push({ url, k });
  if (url.startsWith("https://sb.test/rest/v1/profiles")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, roles[id] ? [{ role: roles[id] }] : []); }
  if (url.startsWith("https://sb.test/rest/v1/leads")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, leads[id] ? [leads[id]] : []); }
  const p = url.replace("https://api.digitalwallet.cards/api/v2", "");
  if (p.startsWith("/companies?")) return J(200, { data: [{ id: 900, name: "Café", apiKey: "SUB-900" }], meta: { totalItems: 1 } });
  if (k !== "SUB-900") return J(401, { message: "wrong key" });
  if (p.startsWith("/cards?")) return J(200, { data: cards });
  if (p.startsWith("/operations?")) return J(200, { data: ops });
  if (p === "/templates/777/autopushes") return J(200, { data: { builtIn: [{ type: "NextVisitReminder", message: "Miss you", period: 21, isActive: true }, { type: "Birthday", message: "HB", isActive: false }], custom: [{ id: 1, title: "Hub · welcome", message: "Welcome!", enabled: true, value: 0 }] } });
  if (p === "/templates/777") return J(200, { data: { id: 777, name: "Café Test Rewards", type: "stamp", isActive: true, mechanics: { stampsForReward: 8 }, installLink: "https://app.example/i", qrLink: "https://app.example/q" } });
  if (p.startsWith("/workflows?")) return J(200, { data: [] });
  if (p.startsWith("/pushes?")) return J(200, { data: [
    { cardId: "c2", message: "Miss you", type: "auto", deliveredAmount: 1, scheduledAt: ago(50) > ago(20) ? ago(20) : ago(20) },
    { cardId: "c1", message: "Welcome!", type: "auto", deliveredAmount: 1, scheduledAt: ago(3) },
    { cardId: null, message: "Double stamps this Friday!", type: "manual", deliveredAmount: 4, scheduledAt: ago(6) },
  ] });
  if (p.startsWith("/templates/777/statistics/rewards")) return J(200, { data: [{ redeemed: 2 }] });
  return J(404, {});
});

(async () => {
  const app = express(); app.use(express.json());
  app.use((req, _r, next) => { req.sentivUser = req.get("x-user") || null; next(); });
  app.use("/api/rewards", router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/rewards`;
  const go = (path, user) => fetch(base + path, { headers: user ? { "x-user": user } : {} });
  try {
    // link making
    let r = await go("/client-dash/link?leadId=L1&v=2", "u-rep");
    check("a non-owner can't make a link", r.status === 403, `HTTP ${r.status}`);
    r = await go("/client-dash/link?leadId=L3&v=1", "u-owner");
    check("no link for a Sentiv deal", r.status === 400, `HTTP ${r.status}`);
    r = await go("/client-dash/link?leadId=L1&v=2", "u-owner");
    const j = await r.json();
    check("owner gets a link", r.status === 200 && /^https:\/\/digitalrewards\.co\.za\/my-card#d=L1&k=[0-9a-f]{32}$/.test(j.url || ""), j.url);
    const key = (j.url || "").split("k=")[1];
    check("the key is the one the server signs for v2", key === router.sign("L1", 2));
    check("a new version makes a different key", router.sign("L1", 3) !== key && router.sign("L2", 2) !== key);

    // public page
    r = await go(`/dash/L1/${router.sign("L1", 1)}`);
    check("an old link (v1) is dead after a new one", r.status === 404, `HTTP ${r.status}`);
    r = await go(`/dash/L1/${"a".repeat(32)}`);
    check("a made-up key is refused", r.status === 404);
    r = await go(`/dash/L2/${router.sign("L2", 1)}`);
    check("a switched-off link is refused", r.status === 404);
    r = await go(`/dash/L3/${router.sign("L3", 1)}`);
    check("a Sentiv deal never shows", r.status === 404);
    r = await go(`/dash/L4/${router.sign("L4", 1)}`);
    const nc = await r.json();
    check("no card yet → ready:false, no crash", r.status === 200 && nc.ready === false && nc.business === "No card yet", JSON.stringify(nc).slice(0, 120));

    r = await go(`/dash/L1/${key}`);
    const d = await r.json();
    check("the real link answers", r.status === 200 && d.ready === true, `HTTP ${r.status} ${JSON.stringify(d).slice(0, 200)}`);
    check("no API key or phone number leaks", !/SUB-900|AGENCY-KEY|2782/.test(JSON.stringify(d)));
    check("members: deleted card not counted", d.members.total === 4, JSON.stringify(d.members));
    check("members: joined this month", d.members.thisMonth >= 1);
    check("visits: double events in one minute count once", d.visits && d.visits.thisMonth + d.visits.lastMonth === 3, JSON.stringify(d.visits));
    check("visits: referral stamps are not visits", d.stamps.thisMonth + d.stamps.lastMonth === 3, JSON.stringify(d.stamps));
    check("repeat: first visit on joining day isn't repeat", d.visits.repeatThisMonth + d.visits.repeatLastMonth === 2, JSON.stringify(d.visits));
    check("daily chart has 30 days", Array.isArray(d.daily) && d.daily.length === 30 && d.daily.reduce((s, x) => s + x.n, 0) === 3);
    const money = [d.money.thisMonth, d.money.lastMonth].filter(Boolean);
    check("money uses the till amount when staff record it", money.some((m) => m.basis === "recorded" && m.amount === 80), JSON.stringify(d.money));
    check("rewards claimed + waiting", d.rewards.claimedThisMonth === 2 && d.rewards.waiting === 1, JSON.stringify(d.rewards));
    check("sources: QR/direct first, Facebook named", d.sources[0].name.startsWith("QR code") && d.sources.some((s) => s.name === "Facebook"), JSON.stringify(d.sources));
    check("automations: only the ones on or sent, with friendly names", d.automations.some((a) => a.title === "Welcome message" && a.on) && d.automations.some((a) => a.title === "We miss you") && !d.automations.some((a) => a.id === "birthday"), JSON.stringify(d.automations));
    check("campaigns: the one-off push", d.campaigns.length === 1 && d.campaigns[0].sent === 4);
    check("regulars: top is Thandi M. with 14 visits", d.regulars[0].name === "Thandi M." && d.regulars[0].visits === 14, JSON.stringify(d.regulars[0]));
    check("regulars: no name → masked number", d.regulars.some((x) => x.name === "Member ···444"));
    check("quiet: c2 (45 days) counted, never-back c5 counted", d.quiet.count === 1 && d.quiet.neverBack === 1, JSON.stringify(d.quiet));
    check("google: before vs now from the Results box", d.google && d.google.before.rating === 4.1 && d.google.now.rating === 4.4 && d.google.newReviewsTotal === 15);
    check("card info + QR link", d.card.name === "Café Test Rewards" && d.card.qrLink === "https://app.example/q" && d.card.stampsForReward === 8);
    const before = calls.length;
    r = await go(`/dash/L1/${key}`);
    check("second load comes from the 10-minute cache", r.status === 200 && calls.filter((c, i) => i >= before && c.url.includes("digitalwallet")).length === 0);
    for (let i = 0; i < 45; i++) await go(`/dash/L1/${key}`);
    r = await go(`/dash/L1/${key}`);
    check("hammering one IP gets 429", r.status === 429, `HTTP ${r.status}`);
  } catch (e) { check("no crash", false, e.stack); }
  srv.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
