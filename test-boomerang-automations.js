// node test-boomerang-automations.js — the loyalty card's automatic pushes (Hub v366), fake Boomerang + Supabase.
process.env.BOOMERANG_API_KEY = "AGENCY-KEY";
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
const express = require("express");
const router = require("./boomerang-routes");
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };
const roles = { "u-owner": "owner", "u-rep": "agent" };
const leads = {
  L1: { id: "L1", agent_id: "u-owner", data: { business: "rewards", cardStrategy: { templateId: 777, companyId: "900" } } },
  L2: { id: "L2", agent_id: "u-owner", data: { business: "rewards", cardStrategy: {} } },
};
const builtIn = [
  { type: "Feedback", message: "Rate us", period: 1, periodUnit: "hour", isActive: true },
  { type: "NextVisitReminder", message: "Miss you", period: 28, periodUnit: "day", isActive: true },
  { type: "Birthday", message: "HB", period: 2, periodUnit: "day", isActive: false },
  { type: "Referral", message: "Invite friends", period: 24, periodUnit: "hour", isActive: false },
  { type: "RfmAtRisk", message: "x", period: 2, periodUnit: "hour", isActive: true },
  { type: "RfmLoyal", message: "y", period: 2, periodUnit: "hour", isActive: false },
];
const custom = []; let nextId = 50;
const tpl = { id: 777, name: "Café card", type: "stamp", mechanics: { stampsForReward: 10 }, referralProgram: { enabled: false, referrer: { stamps: 0, points: 0 }, referral: { stamps: 0, points: 0 } } };
const workflows = [{ id: "wf-other", name: "Something else", status: "active", definition: null }]; let tplPatches = []; const calls = [];
const now = Date.now(), d = (n) => new Date(now - n * 864e5).toISOString();
const J = (status, body) => ({ ok: status < 300, status, json: async () => body });
router._setFetch(async (url, opts = {}) => {
  const m = (opts.method || "GET").toUpperCase(); const k = (opts.headers || {})["X-API-Key"];
  calls.push({ url, m, k, body: opts.body });
  if (url.startsWith("https://sb.test/rest/v1/profiles")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, roles[id] ? [{ role: roles[id] }] : []); }
  if (url.startsWith("https://sb.test/rest/v1/leads")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, leads[id] ? [leads[id]] : []); }
  const p = url.replace("https://api.digitalwallet.cards/api/v2", ""); let mm;
  if (p.startsWith("/companies?")) return J(200, { data: [{ id: 900, name: "Café", apiKey: "SUB-900" }], meta: { totalItems: 1 } });
  if (k !== "SUB-900") return J(401, { message: "API key is invalid" });
  if (p === "/templates/777/autopushes") return J(200, { data: { builtIn, custom } });
  if (p === "/templates/777" && m === "GET") return J(200, { data: tpl });
  if (p === "/templates/777" && m === "PATCH") { const b = JSON.parse(opts.body); tplPatches.push(b); if (!b.name || !b.type) return J(422, { message: "name required" }); Object.assign(tpl, b); return J(200, { data: tpl }); }
  if (p.startsWith("/workflows?")) return J(200, { data: workflows });
  if (p === "/workflows" && m === "POST") { const b = JSON.parse(opts.body); const x = { id: "wf-" + nextId++, name: b.name, status: b.activate ? "active" : "draft", definition: b.definition }; workflows.push(x); return J(201, { data: x }); }
  if ((mm = p.match(/^\/workflows\/([\w-]+)$/)) && m === "PUT") { const x = workflows.find((w) => w.id === mm[1]); const b = JSON.parse(opts.body); x.definition = b.definition; if (b.activate) x.status = "active"; return J(200, { data: x }); }
  if ((mm = p.match(/^\/workflows\/([\w-]+)\/pause$/)) && m === "POST") { workflows.find((w) => w.id === mm[1]).status = "paused"; return J(200, { data: {} }); }
  if ((mm = p.match(/^\/templates\/777\/autopushes\/(\w+)$/)) && m === "PATCH") { const b = builtIn.find((x) => x.type === mm[1]); Object.assign(b, JSON.parse(opts.body)); return J(200, { data: b }); }
  if (p === "/templates/777/custom-autopushes" && m === "POST" && JSON.parse(opts.body).triggerClass === "RewardsAmountReachedTrigger") return J(403, { message: "Your tariff does not allow custom autopushes" });
  if (p === "/templates/777/custom-autopushes" && m === "POST") { const b = JSON.parse(opts.body); const x = { id: nextId++, ...b }; custom.push(x); return J(201, { data: x }); }
  if ((mm = p.match(/^\/templates\/777\/custom-autopushes\/(\d+)$/)) && m === "PATCH") { const x = custom.find((c) => c.id === Number(mm[1])); Object.assign(x, JSON.parse(opts.body)); return J(200, { data: x }); }
  if (p.startsWith("/pushes?")) return J(200, { data: [
    { cardId: "c1", message: "Miss you", type: "auto", deliveredAmount: 1, scheduledAt: d(10) },
    { cardId: "c2", message: "Miss you", type: "auto", deliveredAmount: 1, scheduledAt: d(8) },
    { cardId: "c3", message: "Rate us", type: "auto", deliveredAmount: 1, scheduledAt: d(3) },
    { cardId: null, message: "Big sale", type: "manual", deliveredAmount: 40, scheduledAt: d(5) },
  ] });
  if (p.startsWith("/cards?")) return J(200, { data: [{ id: "c1", lastStampEarnedAt: d(6) }, { id: "c2", lastStampEarnedAt: d(9) }, { id: "c3", lastStampEarnedAt: d(1) }, { id: "c4", lastStampEarnedAt: d(1) }] });
  if (p.startsWith("/templates/777/statistics/rewards")) return J(200, { data: [{ redeemed: 4 }, { redeemed: 2 }] });
  return J(404, {});
});

(async () => {
  const app = express(); app.use(express.json());
  app.use((req, _r, next) => { req.sentivUser = req.get("x-user") || null; next(); });
  app.use("/api/boomerang", router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/boomerang`;
  const go = (path, { user = "u-owner", body } = {}) => fetch(base + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...(user ? { "x-user": user } : {}) }, body: body ? JSON.stringify(body) : undefined });
  try {
    check("rep refused", (await go("/automations?leadId=L1", { user: "u-rep" })).status === 403);
    check("no card yet → plain message", /Build the card first/.test((await (await go("/automations?leadId=L2")).json()).error || ""));
    const g = await (await go("/automations?leadId=L1")).json();
    const row = (id) => g.items.find((x) => x.id === id);
    check("10 rows", g.items.length === 10, g.items.map((x) => x.id).join(","));
    check("built-ins read", row("comeback").on && row("comeback").n === 28 && row("review").message === "Rate us" && !row("birthday").on);
    check("custom rows off with defaults when absent", !row("welcome").on && /Welcome/.test(row("welcome").message) && row("almost").n === 1);
    check("smart = any Rfm on", row("smart").on && row("smart").count === 2);
    check("sent per message", row("comeback").sent === 2 && row("review").sent === 1);
    check("stats: auto sent only, came back after the push, rewards claimed", g.stats.sent === 3 && g.stats.cameBack === 2 && g.stats.rewards === 6, JSON.stringify(g.stats));
    check("uses the sub-account key", calls.filter((c) => c.url.includes("digitalwallet") && !c.url.includes("/companies?")).every((c) => c.k === "SUB-900"));

    const w = await (await go("/automations", { body: { leadId: "L1", id: "welcome", on: true } })).json();
    check("welcome on → creates a custom push once", w.item && w.item.on && custom.length === 1 && custom[0].triggerClass === "CardInstalledTrigger" && custom[0].title === "Hub · welcome", JSON.stringify(w));
    await go("/automations", { body: { leadId: "L1", id: "welcome", message: "Hi <b>there</b>" } });
    check("edit message updates the same push, cleaned", custom.length === 1 && /there/.test(custom[0].message) && !/[<>]/.test(custom[0].message), custom[0].message);
    const a = await (await go("/automations", { body: { leadId: "L1", id: "almost", on: true, n: 2 } })).json();
    check("almost there = stampsForReward - n", custom.find((c) => c.title === "Hub · almost").value === 8 && a.item.n === 2, JSON.stringify(a.item));
    check("almost refuses n >= stamps", (await go("/automations", { body: { leadId: "L1", id: "almost", n: 10 } })).status === 400);
    await go("/automations", { body: { leadId: "L1", id: "comeback", n: 14 } });
    check("come back days → built-in period", builtIn.find((x) => x.type === "NextVisitReminder").period === 14);
    check("come back refuses 0 days", (await go("/automations", { body: { leadId: "L1", id: "comeback", n: 0 } })).status === 400);
    await go("/automations", { body: { leadId: "L1", id: "smart", on: false } });
    check("smart off → every Rfm off", builtIn.filter((x) => /^Rfm/.test(x.type)).every((x) => !x.isActive));
    check("empty message refused when on", (await go("/automations", { body: { leadId: "L1", id: "birthday", on: true, message: "  " } })).status === 400);
    const off = await go("/automations", { body: { leadId: "L1", id: "reward", on: false } });
    check("turning off a push that doesn't exist makes nothing", off.status === 200 && !custom.some((c) => c.title === "Hub · reward"));
    const tf = await (await go("/automations", { body: { leadId: "L1", id: "reward", on: true } })).json();
    check("plan without custom pushes → plain message", /plan doesn't include custom automatic messages/.test(tf.error || ""), tf.error);
    // v367 — reward not used yet (workflow), just claimed (3 custom pushes), bring a friend (referral program)
    check("new rows start off with defaults", !row("unclaimed").on && row("unclaimed").n === 3 && !row("restart").on && !row("referral").on && row("referral").n === 1 && row("referral").unit === "stamps", JSON.stringify([row("unclaimed"), row("referral")]));
    const u = await (await go("/automations", { body: { leadId: "L1", id: "unclaimed", on: true, n: 5, message: "Still waiting!" } })).json();
    const wf = workflows.find((w) => w.name === "Hub · unclaimed · 777");
    const tr = wf && wf.definition.transitions;
    check("unclaimed on → one active workflow: reward earned, wait n days, still unused?, push", !!wf && wf.status === "active" && wf.definition.event.trigger === "rewardsAmountReached" && wf.definition.event.parameters.templateId === 777 && wf.definition.event.parameters.threshold === 1
      && tr[0].action === "delay" && tr[0].parameters.delayMinutes === 5 * 1440 && tr[1].action === "condition" && tr[1].conditions[0][0].filterName === "NumberRewardsUnused" && tr[1].trueNext === "push" && tr[2].action === "sendPush" && tr[2].parameters.message === "Still waiting!", JSON.stringify(wf));
    check("unclaimed reads back from the workflow", u.item && u.item.on && u.item.n === 5 && u.item.message === "Still waiting!", JSON.stringify(u.item));
    await go("/automations", { body: { leadId: "L1", id: "unclaimed", n: 7 } });
    check("unclaimed edit updates the same workflow", workflows.filter((w) => /unclaimed/.test(w.name)).length === 1 && wf.definition.transitions[0].parameters.delayMinutes === 7 * 1440);
    await go("/automations", { body: { leadId: "L1", id: "unclaimed", on: false } });
    check("unclaimed off → workflow paused", wf.status === "paused");
    check("unclaimed refuses 0 days", (await go("/automations", { body: { leadId: "L1", id: "unclaimed", n: 0 } })).status === 400);
    check("other workflows left alone", workflows.find((w) => w.id === "wf-other").status === "active");
    const rs = await (await go("/automations", { body: { leadId: "L1", id: "restart", on: true } })).json();
    const rc = custom.filter((c) => /^Hub · restart/.test(c.title));
    check("restart on → 3 pushes after the 1st, 2nd and 3rd reward claimed", rc.length === 3 && rc.every((c) => c.triggerClass === "RewardsUsedAmountReachedTrigger" && c.enabled) && rc.map((c) => c.value).join() === "1,2,3" && rs.item.on, JSON.stringify(rc));
    await go("/automations", { body: { leadId: "L1", id: "restart", message: "Next card started!" } });
    check("restart edit changes all 3, makes no more", custom.filter((c) => /^Hub · restart/.test(c.title)).length === 3 && rc.every((c) => c.message === "Next card started!"));
    const rf = await (await go("/automations", { body: { leadId: "L1", id: "referral", on: true, n: 2 } })).json();
    check("referral on → card's bring-a-friend program on, 2 stamps each, keeps name + type", tpl.referralProgram.enabled && tpl.referralProgram.referrer.stamps === 2 && tpl.referralProgram.referral.stamps === 2 && tplPatches.every((b) => b.name === "Café card" && b.type === "stamp" && !("customFields" in b)), JSON.stringify(tplPatches));
    check("referral on → built-in Referral push on", builtIn.find((x) => x.type === "Referral").isActive && rf.item.on && rf.item.n === 2, JSON.stringify(rf.item));
    await go("/automations", { body: { leadId: "L1", id: "referral", on: false } });
    check("referral off → program and push off", !tpl.referralProgram.enabled && !builtIn.find((x) => x.type === "Referral").isActive);
    check("unknown id refused", (await go("/automations", { body: { leadId: "L1", id: "nope" } })).status === 400);
  } finally { srv.close(); }
  console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join("; ")}` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
