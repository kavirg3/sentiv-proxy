// node test-invoice-email.js — Hub v389 invoice emails (Resend) from payfast-routes.js:
// the monthly job emails the new invoice, the owner's "Email now" route, and every refusal.
process.env.RW_BILL_RUN_MS = "0";
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
process.env.PUBLIC_URL = "https://proxy.test";
process.env.RESEND_API_KEY = "re_test"; process.env.RW_MAIL_FROM = "Digital Rewards <invoices@digitalrewards.co.za>";
const express = require("express");
const router = require("./payfast-routes");
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };

const OWNER = "u-owner", REP = "u-rep";
const at = (iso) => Date.parse(`${iso}T08:00:00Z`);
const recur = (o = {}) => ({ on: true, lines: [{ d: "Regulars package — {month}", amt: 1490 }], from: "2026-12", at: at("2026-12-01"), ...o });
const KEY = "c".repeat(32);
const fresh = () => ({
  seller: { name: "Digital Rewards", email: "accounts@digitalrewards.co.za", sendMsg: "Hi {name}, invoice {no} for {period}: {total}, due {due}. Pay here: {link}" },
  leads: {
    A: { id: "A", agent_id: OWNER, data: { business: "rewards", stage: "Closed Won", company: "Café <A>", contact: "Thandi Mokoena", billing: { day: 5, email: "thandi@cafe.test", recur: recur() }, invoices: [], activities: [] } },
    N: { id: "N", agent_id: OWNER, data: { business: "rewards", stage: "Closed Won", company: "No Mail", billing: { day: 5, recur: recur() }, invoices: [], activities: [] } },
    O: { id: "O", agent_id: OWNER, data: { business: "rewards", stage: "Closed Won", company: "Opted Out", billing: { day: 5, email: "o@o.test", recur: recur({ email: false }) }, invoices: [], activities: [] } },
    M: { id: "M", agent_id: OWNER, data: { business: "rewards", company: "Manual", billing: { email: "m@m.test" }, invoices: [{ id: "im", key: KEY, no: "DR-0001", date: "2026-12-03", due: "2026-12-10", lines: [{ d: "Setup", amt: 1500 }], total: 1500 }, { id: "iv", key: KEY, no: "DR-0002", voidAt: 1, total: 5 }] } },
    R: { id: "R", agent_id: REP, data: { business: "rewards", company: "Rep deal", billing: { email: "r@r.test" }, invoices: [{ id: "ir", key: KEY, no: "DR-0003", total: 10 }] } },
  },
  mails: [], pushes: [], resendStatus: 200,
});
let db = fresh();
const J = (status, body) => ({ ok: status < 300, status, json: async () => body });
const fakeFetch = async (url, opts = {}) => {
  const m = (opts.method || "GET").toUpperCase();
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(opts.body);
    if (db.resendStatus !== 200) return J(db.resendStatus, { message: "domain not verified" });
    db.mails.push({ ...b, auth: opts.headers.Authorization });
    return J(200, { id: `em_${db.mails.length}` });
  }
  if (url.includes("/team_settings?")) return J(200, [{ rwSettings: { billing: db.seller } }]);
  if (url.includes("/profiles?id=eq.")) { const id = decodeURIComponent(/id=eq\.([^&]+)/.exec(url)[1]); return J(200, id === OWNER ? [{ role: "owner" }] : [{ role: "agent" }]); }
  if (url.includes("/profiles?")) return J(200, [{ id: OWNER }]);
  if (url.includes("/push_subscriptions?")) return J(200, [{ endpoint: "https://push.test/1", p256dh: "k", auth: "a" }]);
  if (url.includes("/leads?") && m === "PATCH") { const id = decodeURIComponent(/id=eq\.([^&]+)/.exec(url)[1]); db.leads[id].data = JSON.parse(opts.body).data; return J(204, null); }
  if (url.includes("/leads?id=eq.")) { const id = decodeURIComponent(/id=eq\.([^&]+)/.exec(url)[1]); return J(200, db.leads[id] ? [JSON.parse(JSON.stringify(db.leads[id]))] : []); }
  if (url.includes("/leads?select=inv:")) return J(200, Object.values(db.leads).map((r) => ({ inv: r.data.invoices })));
  if (url.includes("/leads?select=id,agent_id,data")) return J(200, Object.values(db.leads).filter((r) => r.data.stage === "Closed Won" && r.data.billing.recur && r.data.billing.recur.on).map((r) => JSON.parse(JSON.stringify(r))));
  return J(404, {});
};
router._setFetch(fakeFetch);
router._setBillPush(async (subs, p) => { db.pushes.push(p); return 1; });

const app = express(); app.use(express.json());
app.use((req, _res, next) => { req.sentivUser = req.get("x-user"); next(); });
app.use("/api/payfast", router);
const srv = app.listen(0, async () => {
  const base = `http://127.0.0.1:${srv.address().port}/api/payfast`;
  const post = async (path, body, user) => { const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...(user ? { "x-user": user } : {}) }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
  try {
    // 1. Monthly job emails the client.
    const r = await router.billRun(at("2027-01-05"));
    const toA = db.mails.find((x) => x.to[0] === "thandi@cafe.test");
    check("monthly job made 3 invoices", r.made.length === 3, JSON.stringify(r.made));
    check("client with an email gets it", !!toA && r.made.find((x) => x.lead === "A").emailed === "thandi@cafe.test");
    check("from + reply-to + key", toA && toA.from === process.env.RW_MAIL_FROM && toA.reply_to === "accounts@digitalrewards.co.za" && toA.auth === "Bearer re_test");
    check("subject names invoice and brand", toA && /^Invoice DR-0004 from Digital Rewards$/.test(toA.subject), toA && toA.subject);
    check("text uses the owner's own wording", toA && toA.text.startsWith("Hi Thandi, invoice DR-0004 for January 2027: R1 490,00, due 12/01/2027. Pay here: https://proxy.test/api/payfast/i/A/"), toA && toA.text);
    const invA = db.leads.A.data.invoices[0];
    check("link carries the invoice's own key", toA && toA.text.includes(`/${invA.id}/${invA.key}`));
    check("email band carries the Digital Rewards logo (v392)", toA && /<img src="https:\/\/digitalrewards\.co\.za\/brand\/png\/dr-logo-horizontal\.png"/.test(toA.html));
    check("html escapes the company / has button", toA && /View and pay invoice/.test(toA.html) && !/<A>/.test(toA.html));
    check("invoice stamped sent (auto)", invA.sentAt > 0 && invA.sentVia === "email (auto)" && invA.emailedTo === "thandi@cafe.test");
    check("activity says emailed", db.leads.A.data.activities.some((a) => /emailed to thandi@cafe.test automatically/.test(a.summary)));
    check("push tells the owner it went", db.pushes.some((p) => /lead=A/.test(p.url) && /emailed to thandi@cafe.test/.test(p.body)));
    check("no email on file: made, not sent, push says tap to send", !db.leads.N.data.invoices[0].sentAt && db.pushes.some((p) => /lead=N/.test(p.url) && /tap to send/.test(p.body)));
    check("deal switched to no email: not emailed", !db.mails.some((x) => x.to[0] === "o@o.test") && !db.leads.O.data.invoices[0].sentAt);

    // 2. Email service refuses: invoice still made, not marked sent.
    db = fresh(); db.resendStatus = 403;
    const r2 = await router.billRun(at("2027-01-05"));
    check("email refused: invoice still made, not marked sent", r2.made.length === 3 && !db.leads.A.data.invoices[0].sentAt && db.pushes.some((p) => /lead=A/.test(p.url) && /tap to send/.test(p.body)));

    // 3. Owner's Email now.
    db = fresh();
    let x = await post("/email", { leadId: "M", invId: "im" }, OWNER);
    check("owner emails one invoice now", x.status === 200 && x.j.to === "m@m.test" && db.mails.length === 1 && /DR-0001/.test(db.mails[0].subject), JSON.stringify(x));
    check("manual send leaves the stamp to the Hub", !db.leads.M.data.invoices[0].sentAt);
    x = await post("/email", { leadId: "M", invId: "im" }, REP);
    check("agent refused", x.status === 403);
    x = await post("/email", { leadId: "R", invId: "ir" }, OWNER);
    check("someone else's deal refused", x.status === 403);
    x = await post("/email", { leadId: "M", invId: "iv" }, OWNER);
    check("cancelled invoice refused", x.status === 400);
    x = await post("/email", { leadId: "M", invId: "nope" }, OWNER);
    check("unknown invoice 404", x.status === 404);
    x = await post("/email", { leadId: "A", invId: "x" }, OWNER);
    check("deal not won / no such invoice 404", x.status === 404);
    db.leads.M.data.billing.email = "not-an-email";
    x = await post("/email", { leadId: "M", invId: "im" }, OWNER);
    check("bad client email: clear 400", x.status === 400 && /valid email/.test(x.j.error), JSON.stringify(x.j));
    db.leads.M.data.billing.email = "m@m.test"; db.resendStatus = 422;
    x = await post("/email", { leadId: "M", invId: "im" }, OWNER);
    check("email service error passed on", x.status === 502 && /422/.test(x.j.error), x.j.error);

    // 4. Not configured: health says so, route refuses, job does not email.
    delete process.env.RESEND_API_KEY;
    const h = await (await fetch(`${base}/health`)).json();
    check("health: mail off without a key", h.mail === false);
    x = await post("/email", { leadId: "M", invId: "im" }, OWNER);
    check("route refuses without a key", x.status === 503);
    db = fresh();
    await router.billRun(at("2027-01-05"));
    check("job does not email without a key", db.mails.length === 0 && db.leads.A.data.invoices.length === 1);
  } catch (e) { check("no crash", false, e.stack); }
  srv.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : "\nall passed");
  process.exit(fails.length ? 1 : 0);
});
