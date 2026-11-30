// node test-client-dash-extras.js — the 10 dashboard additions (Hub v369), fake Boomerang + Supabase.
process.env.BOOMERANG_API_KEY = "AGENCY-KEY";
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
const express = require("express");
const bmr = require("./boomerang-routes");
const router = require("./client-dash-routes");
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };
const now = Date.now(), ago = (days, h = 0) => new Date(now - days * 864e5 - h * 3600e3).toISOString();
const sast = new Date(now + 2 * 3600e3);
const dobIn = (days) => { const d = new Date(Date.UTC(sast.getUTCFullYear(), sast.getUTCMonth(), sast.getUTCDate() + days)); return `1990-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`; };

const mkCards = (n, activeShare, prefix) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, status: "installed", createdAt: ago(80), customer: { firstName: `P${i}` }, countVisits: 2, balance: { numberStampsTotal: 2 },
  lastStampEarnedAt: i < Math.round(n * activeShare) ? ago(3) : ago(50) }));
const leads = {
  L1: { id: "L1", agent_id: "u-owner", data: { business: "rewards", company: "Café Test", vertical: "Cafe", recurringMonthly: 995,
    clientDash: { on: true, v: 1, fee: 1000, promise: { members: 10, reviews: 15 }, done: "• Printed new QR stands\nTrained 2 staff on scanning", plan: "Double-stamp Tuesdays\nEaster campaign" },
    cardStrategy: { templateId: 777, companyId: "900", status: "live", liveAt: now - 3 * 864e5 },
    results: { baseline: { rating: 4.1, reviews: 80, spend: 100, at: now - 20 * 864e5 }, months: [{ m: new Date(now + 2 * 3600e3).toISOString().slice(0, 7), newReviews: 6, rating: 4.3 }] } } },
};
// peers for the comparison: 6 other cafés with cards in sub-account 900 (templates 801..806)
const peerRates = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6];
peerRates.forEach((r, i) => { leads[`P${i}`] = { id: `P${i}`, agent_id: "u-owner", data: { business: "rewards", company: `Peer ${i}`, vertical: "cafe", cardStrategy: { templateId: 801 + i, companyId: "900" } } }; });
const peerCards = Object.fromEntries(peerRates.map((r, i) => [801 + i, mkCards(20, r, `p${i}-`)]));

const cards = [
  ...mkCards(12, 0.75, "c"),   // 12 members, 9 active in 30 days → 75% return rate
  { id: "b1", status: "installed", createdAt: ago(60), customer: { firstName: "Birthday", surname: "Today", dateOfBirth: dobIn(0) }, balance: {} },
  { id: "b2", status: "installed", createdAt: ago(60), customer: { firstName: "Soon", dateOfBirth: dobIn(5) }, balance: {} },
  { id: "b3", status: "installed", createdAt: ago(60), customer: { firstName: "Later", dateOfBirth: dobIn(20) }, balance: {} },
];
// visits: Tuesday-ish cluster at 10:00 SAST, staff 5 scans most, one visit with no staff login
const ops = [];
for (let i = 0; i < 6; i++) ops.push({ cardId: `c${i}`, eventName: "Stamps earned ", amount: 1, purchaseSum: 0, source: "manager", managerId: 5, createdAt: ago(1 + i * 0.01, 0) });
ops.push({ cardId: "c7", eventName: "Stamps earned ", amount: 1, purchaseSum: 0, source: "manager", managerId: 6, createdAt: ago(2) });
ops.push({ cardId: "c8", eventName: "Stamps earned ", amount: 1, purchaseSum: 0, source: "api", managerId: null, createdAt: ago(2, 3) });
const J = (status, body) => ({ ok: status < 300, status, json: async () => body });
const writes = []; const pushes = [];
const fake = async (url, opts = {}) => {
  const k = (opts.headers || {})["X-API-Key"];
  if (url.startsWith("https://sb.test/rest/v1/profiles?select=id&role=eq.owner")) return J(200, [{ id: "u-owner" }]);
  if (url.startsWith("https://sb.test/rest/v1/profiles")) return J(200, [{ role: "owner" }]);
  if (url.startsWith("https://sb.test/rest/v1/push_subscriptions")) return J(200, [{ endpoint: "e", p256dh: "p", auth: "a" }]);
  if (url.startsWith("https://sb.test/rest/v1/leads?select=id,data&data->>business=eq.rewards")) return J(200, Object.values(leads).map((l) => ({ id: l.id, data: l.data })));
  if (url.startsWith("https://sb.test/rest/v1/leads") && opts.method === "PATCH") { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); const b = JSON.parse(opts.body); writes.push({ id, data: b.data }); leads[id].data = b.data; return J(204, null); }
  if (url.startsWith("https://sb.test/rest/v1/leads")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, leads[id] ? [leads[id]] : []); }
  const p = url.replace("https://api.digitalwallet.cards/api/v2", "");
  if (p.startsWith("/companies?")) return J(200, { data: [{ id: 900, name: "Café", apiKey: "SUB-900" }], meta: { totalItems: 1 } });
  if (k !== "SUB-900") return J(401, { message: "wrong key" });
  let m;
  if ((m = p.match(/^\/cards\?templateId=(\d+)/))) return J(200, { data: m[1] === "777" ? cards : peerCards[m[1]] || [] });
  if (p.startsWith("/operations?")) return J(200, { data: ops });
  if (p.startsWith("/managers")) return J(200, { data: [{ id: 5, fullName: "Lindiwe", isActive: true }, { id: 6, fullName: "Kyle", isActive: true }, { id: 7, fullName: "Never Scans", isActive: true }, { id: 8, fullName: "Left", isActive: false }] });
  if (p === "/templates/777/autopushes") return J(200, { data: { builtIn: [], custom: [{ id: 1, title: "Hub · welcome", message: "Welcome!", enabled: true, value: 0 }] } });
  if (p === "/templates/777") return J(200, { data: { id: 777, name: "Café Test Rewards", type: "stamp", isActive: true, mechanics: { stampsForReward: 8 } } });
  if (p.startsWith("/workflows?")) return J(200, { data: [] });
  if (p.startsWith("/pushes?")) return J(200, { data: [
    { cardId: "c1", message: "Welcome!", type: "auto", deliveredAmount: 1, scheduledAt: ago(0.5) },
    { cardId: null, message: "Double stamps this Friday!", type: "manual", deliveredAmount: 14, scheduledAt: ago(0.2) },
  ] });
  if (p.includes("/statistics/rewards")) return J(200, { data: [{ redeemed: 1 }] });
  if (p.includes("/statistics/utm")) return J(200, { data: [{ utmSource: null, formVisits: 40, customers: 15, installs: 12 }, { utmSource: "facebook", formVisits: 10, customers: 3, installs: 3 }] });
  return J(404, {});
};
bmr._setFetch(fake); router._setFetch(fake); router._setPush(async (subs, payload) => { pushes.push(payload); return subs.length; });

(async () => {
  const app = express(); app.use(express.json());
  app.use("/api/rewards", router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/rewards`;
  const key = router.sign("L1", 1);
  try {
    let r = await fetch(`${base}/dash/L1/${key}`);
    const d = await r.json();
    check("loads", r.status === 200 && d.ready, `HTTP ${r.status} ${d.error || ""}`);
    // 1 return on fee — fee from the Hub's snapshot wins over recurringMonthly
    check("1 roi uses the fee the Hub saved", d.roi && d.roi.fee === 1000, JSON.stringify(d.roi));
    check("1 roi = money ÷ fee", d.roi && d.money.thisMonth && d.roi.thisMonth === Math.round(d.money.thisMonth.amount / 1000 * 10) / 10, JSON.stringify({ roi: d.roi, money: d.money }));
    // 2 what we did
    check("2 log: card switched on this month", d.work.auto.some((x) => /Switched your loyalty card on/.test(x)), JSON.stringify(d.work.auto));
    check("2 log: the special offer", d.work.auto.some((x) => /special offer to 14 members/.test(x)));
    check("2 log: automatic messages", d.work.auto.some((x) => /Sent 1 automatic message to bring/.test(x)));
    check("2 owner's lines, bullets stripped", d.work.extra.length === 2 && d.work.extra[0] === "Printed new QR stands", JSON.stringify(d.work.extra));
    check("2 next month's plan", d.work.plan.length === 2 && d.work.plan[1] === "Easter campaign");
    // 3 promise
    check("3 promise: members 15 of 10 (birthday cards count), reviews 6 of 15", d.promise && d.promise.members.now === 15 && d.promise.members.target === 10 && d.promise.reviews.now === 6 && d.promise.reviews.target === 15, JSON.stringify(d.promise));
    check("3 promise: 70 days left, not met yet", d.promise.daysLeft === 70 && d.promise.met === false, JSON.stringify(d.promise));
    // 4 heat
    check("4 heat map: 8 visits in a 7×24 grid", d.heat && d.heat.visits === 8 && d.heat.grid.length === 7 && d.heat.grid[0].length === 24, JSON.stringify(d.heat && { v: d.heat.visits, from: d.heat.from, to: d.heat.to }));
    // 5 staff
    const st = d.staff || [];
    check("5 staff: Lindiwe first with 6", st[0] && st[0].name === "Lindiwe" && st[0].thisMonth + st[0].lastMonth === 6, JSON.stringify(st));
    check("5 staff: no-login scans named plainly", st.some((x) => x.name === "Not linked to a staff login"));
    check("5 staff: active staff with 0 scans listed, inactive left out", st.some((x) => x.name === "Never Scans" && x.thisMonth === 0) && !st.some((x) => x.name === "Left"));
    // 6 funnel
    check("6 funnel this month: 50 opened → 18 filled → 15 added", d.funnel && d.funnel.thisMonth.opened === 50 && d.funnel.thisMonth.filled === 18 && d.funnel.thisMonth.added === 15, JSON.stringify(d.funnel));
    // 7 birthdays
    check("7 birthdays: today and in 5 days, not 20", d.birthdays.length === 2 && d.birthdays[0].inDays === 0 && d.birthdays[1].inDays === 5 && d.birthdays[0].name === "Birthday T.", JSON.stringify(d.birthdays));
    // 9 benchmark
    check("9 benchmark: 9 of 15 = 60% vs 6 cafés, top third", d.benchmark && d.benchmark.rate === 60 && d.benchmark.peers === 6 && d.benchmark.group === "cafe" && d.benchmark.band === "top", JSON.stringify(d.benchmark));
    check("9 benchmark never names another client", !/Peer \d/.test(JSON.stringify(d)));
    // 8 request
    check("8 goals listed for the form", Array.isArray(d.goals) && d.goals.includes("Fill a quiet day"));
    r = await fetch(`${base}/dash/L1/${"b".repeat(32)}/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goal: "Fill a quiet day" }) });
    check("8 wrong key can't send a request", r.status === 404);
    r = await fetch(`${base}/dash/L1/${key}/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goal: "Hack" }) });
    check("8 unknown goal refused", r.status === 400);
    r = await fetch(`${base}/dash/L1/${key}/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goal: "Fill a quiet day", note: "Tuesdays are dead <script>" }) });
    let j = await r.json();
    check("8 request saved on the deal", r.status === 200 && writes.length === 1 && writes[0].data.clientRequests.length === 1 && writes[0].data.clientRequests[0].goal === "Fill a quiet day", JSON.stringify(j));
    check("8 note cleaned of < >", !/[<>]/.test(writes[0].data.clientRequests[0].note));
    check("8 other deal data kept", writes[0].data.company === "Café Test" && writes[0].data.clientDash.v === 1);
    await new Promise((res) => setTimeout(res, 50));
    check("8 owner gets a push", pushes.length === 1 && /Campaign request: Café Test/.test(pushes[0].title), JSON.stringify(pushes[0] || {}));
    check("8 answer lists the request as new", j.requests && j.requests[0].status === "new");
    r = await fetch(`${base}/dash/L1/${key}`); j = await r.json();
    check("8 page shows it at once (not cached away)", j.requests && j.requests.length === 1);
    for (let i = 0; i < 2; i++) await fetch(`${base}/dash/L1/${key}/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goal: "More Google reviews" }) });
    r = await fetch(`${base}/dash/L1/${key}/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goal: "More Google reviews" }) });
    check("8 max 3 requests a day", r.status === 429);
    // last month's notes don't show this month
    const lastYm = new Date(Date.UTC(sast.getUTCFullYear(), sast.getUTCMonth() - 1, 15)).toISOString().slice(0, 7);
    const thisYm = sast.toISOString().slice(0, 7);
    leads.L1.data = { ...leads.L1.data, clientDash: { ...leads.L1.data.clientDash, doneMonth: lastYm, planMonth: thisYm } };
    r = await fetch(`${base}/dash/L1/${key}`); j = await r.json();
    check("2 last month's 'what we did' lines are hidden", j.work.extra.length === 0 && j.work.plan.length === 2, JSON.stringify(j.work));
    // the owner edits the plan in the Hub → shows without waiting for the cache
    leads.L1.data = { ...leads.L1.data, clientDash: { ...leads.L1.data.clientDash, plan: "New plan line" } };
    r = await fetch(`${base}/dash/L1/${key}`); j = await r.json();
    check("2 plan change shows straight away", j.work.plan.length === 1 && j.work.plan[0] === "New plan line");
  } catch (e) { check("no crash", false, e.stack); }
  srv.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
