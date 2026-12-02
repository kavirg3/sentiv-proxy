// node test-boomerang-assist.js — the loyalty card's Ask AI bar (Hub v377), fake Boomerang + Supabase.
process.env.BOOMERANG_API_KEY = "AGENCY-KEY";
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
const express = require("express");
const router = require("./boomerang-routes");
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };
const roles = { "u-owner": "owner", "u-rep": "agent" };
const leads = {
  L1: { id: "L1", agent_id: "u-owner", data: { business: "rewards", cardStrategy: { templateId: 777, companyId: "900", companyName: "Café" } } },
  L2: { id: "L2", agent_id: "u-owner", data: { business: "rewards", cardStrategy: {} } },
};
const builtIn = [{ type: "Birthday", message: "HB", period: 2, isActive: false }, { type: "NextVisitReminder", message: "Miss you", period: 21, isActive: true }];
const custom = [];
const tpl = { id: 777, name: "Café Rewards", type: "stamp", status: "active",
  mechanics: { stampsForReward: 10, reward: { id: 5, name: "Free coffee", description: "Any coffee", newStampText: "Stamp! {#} to go", newRewardText: "Coffee time", stamps: "10" } },
  appearance: { backgroundColor: "#3B2A20" }, usefulLinks: [{ id: 1, type: "phone", label: "Call us", value: "+27821112222" }], welcomeBonuses: { trigger: "cardIssue", initial: { stamps: 1, points: 0 } } };
const cards = [
  { id: "c1", type: "stamp", createdAt: new Date().toISOString(), customer: { firstName: "Zoe", surname: "Naidoo", phone: "27821112222", email: "zoe@x.co" }, balance: { numberStampsTotal: 4, stampsBeforeReward: 6, numberRewardsUnused: 0 } },
  { id: "430556-818-972", type: "stamp", createdAt: "2026-01-01T00:00:00Z", lastStampEarnedAt: "2026-01-02T00:00:00Z", customer: { firstName: "Sipho", surname: "Dube", phone: "+27 83 555 1234" }, balance: { numberStampsTotal: 9, stampsBeforeReward: 1, numberRewardsUnused: 1 } },
  { id: "c3", type: "stamp", createdAt: "2026-01-01T00:00:00Z", customer: { firstName: "Sipho", surname: "Mokoena", phone: "27840000000" }, balance: { numberStampsTotal: 2, stampsBeforeReward: 8, numberRewardsUnused: 0 } },
];
let specReads = 0;
const SPEC = { paths: {
  "/api/v2/templates/{id}": { patch: { summary: "Partially update a template", description: "Lists replace.", parameters: [{ $ref: "#/components/parameters/Id" }],
    requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/TplPatch" } } } } }, get: { summary: "Get template" } },
  "/api/v2/locations": { get: { summary: "List locations" }, post: { summary: "Create location" } } },
  components: { parameters: { Id: { name: "id", in: "path", required: true, schema: { type: "integer" } } },
    schemas: { TplPatch: { type: "object", properties: { mechanics: { type: "object", properties: { scanner: { $ref: "#/components/schemas/Scanner" } } } } },
      Scanner: { type: "object", properties: { stampAccrualLimitPerDay: { type: "integer" }, usageLimitPerDay: { type: "integer" } } } } } };
const calls = []; let patches = []; let pushes = []; let managers = [];
const J = (status, body) => ({ ok: status < 300, status, json: async () => body });
router._setFetch(async (url, opts = {}) => {
  const m = (opts.method || "GET").toUpperCase(); const k = (opts.headers || {})["X-API-Key"];
  calls.push({ url, m, k, body: opts.body });
  if (url.startsWith("https://sb.test/rest/v1/profiles")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, roles[id] ? [{ role: roles[id] }] : []); }
  if (url.startsWith("https://sb.test/rest/v1/leads")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, leads[id] ? [leads[id]] : []); }
  const p = url.replace("https://api.digitalwallet.cards/api/v2", ""); let mm;
  if (p === "/docs/json") { specReads++; return J(200, SPEC); }
  if (p.startsWith("/companies?")) return J(200, { data: [{ id: 900, name: "Café", apiKey: "SUB-900" }], meta: { totalItems: 1 } });
  if (k !== "SUB-900") return J(401, { message: "API key is invalid" });
  if (p === "/templates/777" && m === "GET") return J(200, { data: tpl });
  if (p === "/templates/777" && m === "PATCH") { const b = JSON.parse(opts.body); patches.push(b); if (!b.name || !b.type) return J(422, { message: "name required" }); return J(200, { data: { ...tpl, ...b } }); }
  if (p === "/templates/777/autopushes") return J(200, { data: { builtIn, custom } });
  if ((mm = p.match(/^\/templates\/777\/autopushes\/(\w+)$/)) && m === "PATCH") { const b = builtIn.find((x) => x.type === mm[1]); Object.assign(b, JSON.parse(opts.body)); return J(200, { data: b }); }
  if (p.startsWith("/workflows?")) return J(200, { data: [] });
  if (p.startsWith("/cards?")) return J(200, { data: cards });
  if ((mm = p.match(/^\/cards\/([\w-]+)\/(add|subtract)-stamp$/)) && m === "POST") {
    const c = cards.find((x) => x.id === mm[1]); const n = JSON.parse(opts.body).stamps;
    c.balance.numberStampsTotal += mm[2] === "add" ? n : -n; return J(200, { data: c });
  }
  if (p === "/pushes" && m === "POST") { pushes.push(JSON.parse(opts.body)); return J(201, { data: { id: "p1" } }); }
  if (p.startsWith("/pushes?")) return J(200, { data: [] });
  if (p.startsWith("/templates/777/statistics/rewards")) return J(200, { data: [{ redeemed: 3 }] });
  if (p.startsWith("/locations") && m === "GET") return J(200, { data: [{ id: 3, name: "Main st", apiKey: "LEAK" }], meta: { totalItems: 1 } });
  if (p === "/locations" && m === "POST") return J(201, { data: { id: 4, ...JSON.parse(opts.body) } });
  if (p.startsWith("/managers?")) return J(200, { data: [{ id: 1, fullName: "Zoe Till", email: "zoe@cafe.co", isActive: true }] });
  if (p === "/managers" && m === "POST") { const b = JSON.parse(opts.body); managers.push(b); return J(201, { data: { id: 2, ...b } }); }
  return J(404, {});
});

(async () => {
  const app = express(); app.use(express.json());
  app.use((req, _r, next) => { req.sentivUser = req.get("x-user") || null; next(); });
  app.use("/api/boomerang", router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/boomerang`;
  const go = (path, { user = "u-owner", body } = {}) => fetch(base + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...(user ? { "x-user": user } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const run = async (action, args, opt = {}) => { const r = await go("/assist/run", { ...opt, body: { leadId: opt.leadId || "L1", action, args } }); return { status: r.status, j: await r.json() }; };

  // Gates
  let r = await go("/assist/context?leadId=L1", { user: "u-rep" });
  check("a rep can't use it", r.status === 403, `HTTP ${r.status}`);
  r = await go("/assist/context?leadId=L2");
  check("no card yet → 400", r.status === 400, `HTTP ${r.status}`);
  let x = await run("delete_template", { id: 777 });
  check("unknown action refused", x.status === 400 && /can't do/.test(x.j.error), JSON.stringify(x.j));
  check("refused action never reached Boomerang", !calls.some((c) => c.m === "DELETE"));

  // Context
  r = await go("/assist/context?leadId=L1"); const ctxj = await r.json();
  check("context 200", r.status === 200, `HTTP ${r.status}`);
  check("context has the reward", ctxj.card && ctxj.card.reward && ctxj.card.reward.name === "Free coffee");
  check("context counts members", ctxj.members && ctxj.members.total === 3 && ctxj.members.oneAway === 1 && ctxj.members.rewardsWaiting === 1, JSON.stringify(ctxj.members));
  check("context lists automations", Array.isArray(ctxj.automations) && ctxj.automations.find((a) => a.id === "comeback").on === true);
  check("context lists staff", ctxj.staff && ctxj.staff[0].name === "Zoe Till");
  check("context never carries a key", !/SUB-900|AGENCY-KEY/.test(JSON.stringify(ctxj)));

  // Push to everyone
  x = await run("push_all", { message: "  Friday special: 2 stamps on any muffin  " });
  check("push_all sends", x.status === 200 && pushes.length === 1, JSON.stringify(x.j));
  check("push_all = whole card, no cardId", pushes[0] && pushes[0].templateId === 777 && !pushes[0].cardId && pushes[0].message === "Friday special: 2 stamps on any muffin");
  check("push_all says how many", x.j.members === 3 && /every member \(3\)/.test(x.j.done), x.j.done);
  const when = new Date(Date.now() + 2 * 864e5).toISOString();
  x = await run("push_all", { message: "Scheduled one", at: when });
  check("push_all can be scheduled", x.status === 200 && pushes[1].scheduledAt && /\+00:00$/.test(pushes[1].scheduledAt), JSON.stringify(pushes[1]));
  x = await run("push_all", { message: "Too far", at: new Date(Date.now() + 90 * 864e5).toISOString() });
  check("schedule > 60 days refused", x.status === 400);
  x = await run("push_all", { message: "" });
  check("empty message refused", x.status === 400 && pushes.length === 2);

  // One member
  x = await run("push_one", { who: "082 111 2222", message: "Hi Zoe, your coffee is on us today" });
  check("push_one finds by 082 number", x.status === 200 && pushes[2].cardId === "c1", JSON.stringify(x.j));
  x = await run("push_one", { who: "Sipho", message: "Hello" });
  check("two Siphos → asks which", x.status === 409 && /2 members match/.test(x.j.error), JSON.stringify(x.j));
  x = await run("push_one", { who: "Nobody", message: "Hello" });
  check("unknown member → 404", x.status === 404);
  // v380 — card numbers (Boomerang serials), alone or with a first name
  x = await run("push_one", { who: "430556-818-972", message: "Test push" });
  check("v380 push_one finds by card number", x.status === 200 && pushes.slice(-1)[0].cardId === "430556-818-972", JSON.stringify(x.j));
  x = await run("push_one", { who: "430556818972", message: "Test push" });
  check("v380 card number without dashes", x.status === 200 && pushes.slice(-1)[0].cardId === "430556-818-972");
  x = await run("push_one", { who: "Sipho 430556-818-972", message: "Test push" });
  check("v380 first name + card number beats two Siphos", x.status === 200 && pushes.slice(-1)[0].cardId === "430556-818-972", JSON.stringify(x.j));
  x = await run("push_one", { who: "Sipho, 084 000 0000", message: "Test push" });
  check("v380 first name + phone picks the right Sipho", x.status === 200 && pushes.slice(-1)[0].cardId === "c3", JSON.stringify(x.j));
  x = await run("push_one", { who: "Zoe card 999999-111-222", message: "Test push" });
  check("v380 wrong card number falls back to the name", x.status === 200 && pushes.slice(-1)[0].cardId === "c1", JSON.stringify(x.j));
  x = await run("find", { who: "430556-818-972" });
  check("v380 find shows the card number", x.status === 200 && x.j.member.card === "430556-818-972" && x.j.member.name === "Sipho Dube");

  // Stamps
  x = await run("stamps", { who: "+27835551234", n: 2, note: "Missed scan" });
  check("adds 2 stamps by +27 number", x.status === 200 && cards[1].balance.numberStampsTotal === 11 && /Added 2 stamps for Sipho Dube/.test(x.j.done), JSON.stringify(x.j));
  const stCall = calls.filter((c) => /add-stamp/.test(c.url)).pop();
  check("stamp comment passed", stCall && JSON.parse(stCall.body).comment === "Missed scan");
  x = await run("stamps", { who: "Zoe Naidoo", n: -1 });
  check("takes off 1 by full name", x.status === 200 && cards[0].balance.numberStampsTotal === 3 && /subtract-stamp/.test(calls.filter((c) => /stamp$/.test(c.url)).pop().url));
  x = await run("stamps", { who: "Zoe", n: 50 });
  check("50 stamps refused", x.status === 400);

  // Find (read only)
  x = await run("find", { who: "zoe" });
  check("find by part of a name", x.status === 200 && x.j.member.name === "Zoe Naidoo");

  // Card changes
  patches = [];
  x = await run("card_update", { rewardName: "Free muffin" });
  const p1 = patches[0] || {};
  check("reward change sent", x.status === 200 && p1.mechanics && p1.mechanics.reward.name === "Free muffin", JSON.stringify(x.j));
  check("reward change keeps the stamp count", p1.mechanics && p1.mechanics.stampsForReward === 10 && p1.mechanics.reward.stamps === "10");
  check("reward change keeps the stamp text", p1.mechanics && p1.mechanics.reward.newStampText === "Stamp! {#} to go");
  check("patch carries name + type (partial update)", p1.name === "Café Rewards" && p1.type === "stamp");
  check("patch never sends custom fields", !("customFields" in p1));
  patches = [];
  x = await run("card_update", { stampsForReward: 8 });
  check("stamp count change", x.status === 200 && patches[0].mechanics.stampsForReward === 8 && patches[0].mechanics.reward.stamps === "8");
  x = await run("card_update", { stampsForReward: 100 });
  check("100 stamps refused", x.status === 400);
  patches = [];
  x = await run("card_update", { links: [{ title: "Instagram", url: "https://instagram.com/cafe" }, { title: "Bad", url: "javascript:alert(1)" }] });
  const ul = patches[0] && patches[0].usefulLinks;
  check("link added, phone link kept", x.status === 200 && ul && ul.length === 2 && ul[0].type === "phone" && ul[0].id === 1 && ul[1].label === "Instagram" && ul[1].type === "url", JSON.stringify(ul));
  patches = [];
  x = await run("card_update", { colours: { backgroundColor: "#112233", textColor: "red" }, welcomeStamps: 2 });
  check("colours: only real hex kept", x.status === 200 && patches[0].appearance.backgroundColor === "#112233" && !patches[0].appearance.textColor);
  check("welcome gift merged", patches[0].welcomeBonuses.initial.stamps === 2 && patches[0].welcomeBonuses.trigger === "cardIssue");
  x = await run("card_update", {});
  check("nothing to change → 400", x.status === 400);

  // Automation
  x = await run("automation", { id: "birthday", on: true, message: "Happy birthday from Café!" });
  check("automation switched on", x.status === 200 && builtIn[0].isActive === true && builtIn[0].message === "Happy birthday from Café!", JSON.stringify(x.j));
  x = await run("automation", { id: "nope" });
  check("unknown automation → 400", x.status === 400);

  // Staff
  x = await run("staff_add", { fullName: "Thandi Khumalo", email: "thandi@cafe.co", phone: "0821234567" });
  check("staff added with login email", x.status === 200 && managers[0] && managers[0].sendRegistrationEmail === true && managers[0].phone === "27821234567", JSON.stringify(x.j));
  x = await run("staff_add", { fullName: "No Email" });
  check("staff without email refused", x.status === 400 && managers.length === 1);

  // v383 — the whole Boomerang API
  patches = []; const before = calls.length;
  x = await run("api", { method: "PATCH", path: "/api/v2/templates/{templateId}", body: { name: "Café Rewards", type: "stamp", mechanics: { scanner: { stampAccrualLimitPerDay: 3 } } } });
  check("api: daily stamp limit PATCH reaches the card", x.status === 200 && patches[0] && patches[0].mechanics.scanner.stampAccrualLimitPerDay === 3, JSON.stringify(x.j));
  check("api: {templateId} filled and /api/v2 stripped", calls.slice(before).some((c) => c.m === "PATCH" && c.url.endsWith("/api/v2/templates/777")));
  check("api: sub-account key used", calls.slice(before).filter((c) => c.url.includes("/templates/777")).every((c) => c.k === "SUB-900"));
  x = await run("api", { method: "GET", path: "/locations", query: { itemsPerPage: 50 } });
  check("api: GET returns data", x.status === 200 && /Main st/.test(x.j.data), JSON.stringify(x.j));
  check("api: secrets stripped", !/LEAK|apiKey/.test(x.j.data), x.j.data);
  check("api: query passed", calls.some((c) => /\/locations\?itemsPerPage=50/.test(c.url)));
  x = await run("api", { method: "POST", path: "/locations", body: { name: "Mall branch" } });
  check("api: POST creates", x.status === 200 && /201 OK/.test(x.j.done), JSON.stringify(x.j));
  const n0 = calls.length;
  for (const [m, p] of [["GET", "/companies"], ["DELETE", "/companies/900"], ["GET", "/tariffs"], ["PATCH", "/white-label/branding/dashboard"], ["POST", "/webhooks"], ["PATCH", "/profile/agency"], ["PUT", "/external-services/x"], ["DELETE", "/templates/777"], ["GET", "/templates/../companies"], ["GET", "https://evil.example/x"]]) {
    x = await run("api", { method: m, path: p });
    check(`api: ${m} ${p} refused`, x.status >= 400 && x.status < 500, `HTTP ${x.status}`);
  }
  check("api: refused calls never reached Boomerang with the sub key", !calls.slice(n0).some((c) => c.k === "SUB-900" && /companies|tariffs|white-label|webhooks|agency|external|evil/.test(c.url) || (c.m === "DELETE" && /templates\/777$/.test(c.url))));
  x = await run("api", { method: "TRACE", path: "/cards" });
  check("api: odd method refused", x.status === 400);
  x = await run("api", { method: "PATCH", path: "/templates/777", body: "x" });
  check("api: non-JSON body refused", x.status === 400);
  x = await run("api_docs", { method: "patch", path: "/templates/777" });
  check("api_docs: finds the endpoint by real id", x.status === 200 && /Partially update a template/.test(x.j.data), JSON.stringify(x.j).slice(0, 200));
  check("api_docs: $refs resolved to the scanner fields", /stampAccrualLimitPerDay/.test(x.j.data));
  x = await run("api_docs", { path: "/locations" });
  check("api_docs: no method = every method", x.status === 200 && /List locations/.test(x.j.data) && /Create location/.test(x.j.data));
  x = await run("api_docs", { path: "/nope" });
  check("api_docs: unknown path → 404", x.status === 404);
  check("api_docs: spec read once (cached)", specReads === 1, String(specReads));
  r = await go("/assist/context?leadId=L1"); const c2 = await r.json();
  check("context: templateId for the AI", c2.card && c2.card.templateId === 777);

  // The step-5 route still works after the refactor
  r = await go("/automations", { body: { leadId: "L1", id: "comeback", n: 30 } });
  check("step 5 automations still save", r.status === 200 && builtIn[1].period === 30);

  srv.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
