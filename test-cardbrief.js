// node test-cardbrief.js — the client card setup form route against a fake Supabase.
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
process.env.WEBLEAD_ORIGINS = "https://site.test";
const express = require("express");
const cors = require("cors");
const router = require("./card-brief-routes");
const { buildBrief, briefStrategy } = router;
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };

// a real 1x1 PNG and JPEG
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const JPG = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3, 4]).toString("base64");
const files = {}; const patches = []; const pushes = []; let leads = [{ id: "Lsola", agent_id: "u-owner", data: { company: "Sola", phone: "082 123 4567", business: "rewards", stage: "Meeting Booked" } }];
let saveFail = false;
const J = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
router._setFetch(async (url, opts = {}) => {
  const m = (opts.method || "GET").toUpperCase();
  if ((opts.headers || {}).apikey !== "SVC") return J(401, {});
  if (url.includes("/rest/v1/profiles?id=eq.")) return J(200, url.includes("id=eq.u-owner") ? [{ role: "owner" }] : [{ role: "agent" }]);
  if (url.includes("/rest/v1/profiles?select=id&role=eq.owner")) return J(200, [{ id: "u-owner" }]);
  if (url.includes("/rest/v1/push_subscriptions")) return J(200, [{ endpoint: "e", p256dh: "k", auth: "a" }]);
  if (url.includes("/rest/v1/leads?id=eq.") && m === "GET") { const id = decodeURIComponent(url.split("id=eq.")[1].split("&")[0]); return J(200, leads.filter((l) => l.id === id)); }
  if (url.includes("/rest/v1/leads?") && m === "GET") { const ph = decodeURIComponent(url.split("data->>phone=eq.")[1].split("&")[0]); return J(200, leads.filter((l) => l.data.phone === ph && l.data.business === "rewards")); }
  if (url.includes("/rest/v1/leads?id=eq.") && m === "PATCH") { patches.push({ url, body: JSON.parse(opts.body) }); return J(204, ""); }
  if (url.includes("/storage/v1/object/sign/")) return J(200, { signedURL: `/object/sign/${url.split("/object/sign/")[1]}?token=t` });
  if (url.endsWith("/storage/v1/object/list/backups")) return J(200, Object.keys(files).map((k) => ({ name: k.replace("card-briefs/", "") })).concat([{ name: "../evil.json" }]));
  if (url.includes("/storage/v1/object/backups/card-briefs/") && m === "POST") { if (saveFail) return J(500, {}); files["card-briefs/" + url.split("/card-briefs/")[1]] = opts.body; return J(200, {}); }
  if (url.includes("/storage/v1/object/backups/card-briefs/") && m === "GET") { const f = files["card-briefs/" + url.split("/card-briefs/")[1]]; return f ? J(200, f.toString()) : J(400, {}); }
  return J(404, {});
});
router._setPush(async (subs, p) => { pushes.push(p); return subs.length; });
const now = Date.UTC(2026, 10, 29, 8, 0); router._setNow(() => now);

const good = (o = {}) => ({ business: "Sola <b>Gratia</b>", contact: "Thandi", whatsapp: "+27 82 123 4567", email: "T@Sola.test", type: "Café or coffee shop", branches: "2",
  logo: PNG, cover: JPG, colorBg: "#8b4a2b", colorText: "#ffffff", cardType: "stamp", earnOn: "visit", reward: "Free coffee", rewardAt: "8",
  welcome: "1 free stamp", birthday: "other", birthdayText: "Free muffin", referral: "none", expiry: "12 months", askFor: ["Email", "Hack"],
  shopPhone: "011 123 4567", site: "sola.co.za", instagram: "@sola", goals: ["Fill quiet days", "x"], quietDays: ["Mon", "Funday"], avgSpend: "85", perDay: "60",
  notes: "Line one\nline two", consent: true, page: "/card-setup", website: "", ...o });

(async () => {
  // ---- pure ----
  const g = buildBrief(good(), now);
  check("builds a brief", g.brief && !g.error, g.error);
  check("strips tags from names", g.brief.business === "Sola  Gratia".replace(/\s+/g, " ") || !/[<>]/.test(g.brief.business), g.brief.business);
  check("phone normalised", g.brief.phone === "082 123 4567");
  check("colours upper-cased", g.brief.look.bg === "#8B4A2B");
  check("unknown chips dropped", g.brief.extras.askFor.join() === "Email,Birthday" && g.brief.goals.quietDays.join() === "Mon", JSON.stringify([g.brief.extras.askFor, g.brief.goals.quietDays]));
  check("birthday gift adds Birthday to sign-up", g.brief.extras.askFor.includes("Birthday"));
  check("website gets https", g.brief.details.site === "https://sola.co.za");
  check("id = day + hash", /^2026-11-29-[0-9a-f]{12}$/.test(g.brief.id), g.brief.id);
  check("no logo refused", /logo/.test(buildBrief(good({ logo: "" }), now).error || ""));
  check("a JPEG labelled PNG refused", /logo/.test(buildBrief(good({ logo: "data:image/png;base64," + JPG.split(",")[1] }), now).error || ""));
  check("SVG logo refused", /logo/.test(buildBrief(good({ logo: "data:image/svg+xml;base64,PHN2Zz4=" }), now).error || ""));
  check("stamp card needs a reward", /reward/.test(buildBrief(good({ reward: "" }), now).error || ""));
  check("stamps out of range refused", /stamps/.test(buildBrief(good({ rewardAt: "99" }), now).error || ""));
  check("per-rand needs the amount", /rand/.test(buildBrief(good({ earnOn: "spend" }), now).error || ""));
  check("consent required", /consent/.test(buildBrief(good({ consent: false }), now).error || ""));
  check("unknown card type → unsure", buildBrief(good({ cardType: "lottery" }), now).brief.card.type === "unsure");
  const st = buildBrief(good({ staffList: [{ name: "Zoe", email: "Zoe@Sola.test", phone: "0821112222" }, { name: "", email: "" }, { name: "Dup", email: "zoe@sola.test" }, { name: "Sam", email: "sam@sola.test" }] }), now).brief;
  check("staff list cleaned: blank + duplicate dropped, email lower-cased, phone tidied", st.staffList.length === 2 && st.staffList[0].email === "zoe@sola.test" && st.staffList[0].phone === "082 111 2222" && st.staff === 2, JSON.stringify(st.staffList));
  check("staff row without a name refused", /name/.test(buildBrief(good({ staffList: [{ name: "", email: "a@b.co" }] }), now).error || ""));
  check("staff row with a bad email refused", /valid email for Bo/.test(buildBrief(good({ staffList: [{ name: "Bo", email: "nope" }] }), now).error || ""));
  check("no staff list still fine", Array.isArray(g.brief.staffList) && g.brief.staffList.length === 0);
  const s = briefStrategy(g.brief);
  check("strategy names reward", /8 stamps = Free coffee/.test(s), s);
  check("strategy has colours + birthday + goals", /#8B4A2B/.test(s) && /Birthday gift: Free muffin/.test(s) && /quiet days Mon/.test(s));
  const p = briefStrategy(buildBrief(good({ cardType: "points", pointsPer10: "2", pointsAt: "100", pointsReward: "R50 off" }), now).brief);
  check("points strategy", /2 points for every R10 spent\. 100 points = R50 off/.test(p), p.split("\n")[1]);

  // ---- HTTP ----
  const app = express();
  app.use(express.json({ limit: "2mb", verify: (req, _r, buf) => { req.rawBody = buf; } }));
  app.use("/api/rewards/card-brief", cors({ origin: (req, cb) => cb(null, ["https://site.test"]), methods: ["POST"] }));
  app.use((req, _r, next) => { req.sentivUser = req.get("x-test-user") || null; next(); });
  app.use("/api/rewards", router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/rewards`;
  const post = (body, origin = "https://site.test") => fetch(`${base}/card-brief`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
  try {
    check("other website refused", (await post(good(), "https://evil.test")).status === 403);
    const hp = await post(good({ website: "spam" }));
    check("honeypot: says ok, saves nothing", hp.status === 200 && !Object.keys(files).length);
    const bad = await post(good({ email: "nope" }));
    check("bad email 400", bad.status === 400 && /email/.test((await bad.json()).error));
    const r = await post(good({ d: "Lsola" }));
    check("good post 200", r.status === 200, String(r.status));
    await new Promise((z) => setTimeout(z, 50));
    const id = g.brief.id;
    check("json + logo + cover saved", !!files[`card-briefs/${id}.json`] && !!files[`card-briefs/${id}-logo.png`] && !!files[`card-briefs/${id}-cover.jpg`], Object.keys(files).join(", "));
    check("logo stored as raw PNG bytes", Buffer.isBuffer(files[`card-briefs/${id}-logo.png`]) && files[`card-briefs/${id}-logo.png`][1] === 0x50);
    const saved = JSON.parse(files[`card-briefs/${id}.json`].toString());
    check("brief linked to the deal", saved.leadId === "Lsola");
    check("deal tagged with cardBrief, other data kept", patches.length === 1 && patches[0].body.data.cardBrief.id === id && patches[0].body.data.stage === "Meeting Booked");
    check("owner pushed, opens the deal", pushes.length === 1 && /Card form in: Sola/.test(pushes[0].title) && /lead=Lsola/.test(pushes[0].url), JSON.stringify(pushes[0]));
    // no d, phone matches
    patches.length = 0; pushes.length = 0;
    await post(good({ d: "" })); await new Promise((z) => setTimeout(z, 50));
    check("matched by WhatsApp number when no deal id", patches.length === 1 && /id=eq.Lsola/.test(patches[0].url));
    // no match
    patches.length = 0; pushes.length = 0;
    await post(good({ whatsapp: "083 555 0000", business: "Other Shop" })); await new Promise((z) => setTimeout(z, 50));
    check("no deal: saved, not tagged, push says so", patches.length === 0 && /no deal matched/.test(pushes[0].body));
    // big body
    const huge = await post(good({ notes: "x".repeat(1950 * 1024) }));
    check("over-size body refused", huge.status === 413 || huge.status === 400, String(huge.status));
    // save failure
    saveFail = true; const sf = await post(good({ whatsapp: "084 444 0000" })); saveFail = false;
    check("storage failure → 502 with a plain message", sf.status === 502 && /WhatsApp/.test((await sf.json()).error));
    // owner list + read
    const anon = await fetch(`${base}/card-briefs`);
    check("list needs sign-in", anon.status === 401);
    const agent = await fetch(`${base}/card-briefs`, { headers: { "x-test-user": "u-agent" } });
    check("agent refused", agent.status === 403);
    const list = await (await fetch(`${base}/card-briefs`, { headers: { "x-test-user": "u-owner" } })).json();
    check("owner lists briefs (evil name skipped)", list.ok && list.briefs.length === 2 && list.briefs.every((b) => /^\d{4}/.test(b.id)), JSON.stringify(list.briefs.map((b) => b.id)));
    const one = await (await fetch(`${base}/card-briefs/${id}`, { headers: { "x-test-user": "u-owner" } })).json();
    check("owner reads one with signed logo link + strategy", one.ok && /^https:\/\/sb\.test\/storage\/v1\/object\/sign\/backups\/card-briefs\/.+-logo\.png\?token=t$/.test(one.logoUrl) && /Free coffee/.test(one.strategy), one.logoUrl);
    check("path tricks refused", (await fetch(`${base}/card-briefs/..%2Fx`, { headers: { "x-test-user": "u-owner" } })).status === 400);
    // v365 — the owner fills the form in the Hub for the client
    const ownerPost = (body, user = "u-owner") => fetch(`${base}/card-briefs`, { method: "POST", headers: { "Content-Type": "application/json", ...(user ? { "x-test-user": user } : {}) }, body: JSON.stringify(body) });
    check("owner save: needs sign-in", (await ownerPost(good(), null)).status === 401);
    check("owner save: agent refused", (await ownerPost(good(), "u-agent")).status === 403);
    patches.length = 0; pushes.length = 0;
    const before = Object.keys(files).length;
    const os = await ownerPost(good({ logo: "", cover: "", whatsapp: "072 222 3333", business: "Yournique Nail Bar", d: "Lnail", filledBy: "Kavir", website: "spam" }));
    const oj = await os.json();
    check("owner save: no logo needed, honeypot ignored, returns id + strategy", os.status === 200 && oj.ok && /^\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/.test(oj.id) && /Filled in by Kavir for Thandi/.test(oj.strategy), JSON.stringify(oj).slice(0, 160));
    const ob = JSON.parse(files[`card-briefs/${oj.id}.json`].toString());
    check("owner save: brief marked, linked to the deal, no logo file", ob.filledBy === "Kavir" && ob.leadId === "Lnail" && ob.look.logo === "" && /Filled in by Kavir in the Sentiv Hub/.test(ob.consent) && Object.keys(files).length === before + 1);
    await new Promise((z) => setTimeout(z, 30));
    check("owner save: no push, no server-side deal patch", pushes.length === 0 && patches.length === 0);
    const ow = await ownerPost(good({ logo: PNG, whatsapp: "072 222 3334", filledBy: "Kavir" }));
    const owj = await ow.json();
    check("owner save: logo kept when given", ow.status === 200 && !!files[`card-briefs/${owj.id}-logo.png`]);
    const oc = await ownerPost(good({ consent: false, filledBy: "Kavir" }));
    check("owner save: needs the client's agreement", oc.status === 400 && /client agreed/.test((await oc.json()).error));
    check("owner save: bad card still refused", (await ownerPost(good({ reward: "", filledBy: "Kavir" }))).status === 400);
    const ol = await (await fetch(`${base}/card-briefs`, { headers: { "x-test-user": "u-owner" } })).json();
    check("owner save: list shows who filled it in", ol.briefs.some((b) => b.id === oj.id && b.filledBy === "Kavir"));
    const or1 = await (await fetch(`${base}/card-briefs/${oj.id}`, { headers: { "x-test-user": "u-owner" } })).json();
    check("owner save: read has no logo link", or1.ok && or1.logoUrl === "");
  } finally { srv.close(); }
  console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join("; ")}` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
