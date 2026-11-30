// node test-client-checkin.js — the monthly check-in (Hub v373), fake Supabase. No Boomerang needed.
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
const express = require("express");
const bmr = require("./boomerang-routes");
const router = require("./client-dash-routes");
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };
const now = Date.now();
const ym = new Date(now + 2 * 3600e3).toISOString().slice(0, 7);
const day = Number(new Date(now + 2 * 3600e3).toISOString().slice(8, 10));
const next = (() => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); })();
const leads = {
  L1: { id: "L1", agent_id: "u-owner", data: { business: "rewards", company: "Café Test", contact: "Maria Lopes",
    clientDash: { on: true, v: 1, checkin: { month: next, items: [{ id: "a1", kind: "Message to members", text: "Double stamps every Tuesday" }, { id: "a2", kind: "Google post", text: "Christmas hours post" }, { id: "x", kind: "Other", text: "  " }] } } } },
  L2: { id: "L2", agent_id: "u-owner", data: { business: "rewards", company: "No Items", clientDash: { on: true, v: 1 } } },
  OFF: { id: "OFF", agent_id: "u-owner", data: { business: "rewards", company: "Off", clientDash: { on: false, v: 1 } } },
};
const J = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const uploads = []; const pushes = [];
const fake = async (url, opts = {}) => {
  if (url.startsWith("https://sb.test/rest/v1/profiles?select=id&role=eq.owner")) return J(200, [{ id: "u-owner" }]);
  if (url.startsWith("https://sb.test/rest/v1/profiles")) return J(200, [{ role: url.includes("u-owner") ? "owner" : "agent" }]);
  if (url.startsWith("https://sb.test/rest/v1/push_subscriptions")) return J(200, [{ endpoint: "e", p256dh: "p", auth: "a" }]);
  if (url.startsWith("https://sb.test/storage/v1/object/sign/")) return J(200, { signedURL: "/object/sign/x.jpg?token=t" });
  if (url.startsWith("https://sb.test/storage/v1/object/backups/checkins/")) { uploads.push({ url, n: opts.body.length }); return J(200, {}); }
  if (url.startsWith("https://sb.test/rest/v1/leads") && opts.method === "PATCH") { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); leads[id].data = JSON.parse(opts.body).data; return J(204, null); }
  if (url.startsWith("https://sb.test/rest/v1/leads")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, leads[id] ? [leads[id]] : []); }
  return J(404, {});
};
bmr._setFetch(fake); router._setFetch(fake); router._setPush(async (subs, payload) => { pushes.push(payload); return subs.length; });
// a tiny valid JPG header + padding
const jpg = "data:image/jpeg;base64," + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]).toString("base64");

(async () => {
  const app = express(); app.use(express.json({ limit: "2mb" }));
  app.use((req, _res, nx) => { req.sentivUser = req.get("x-user") || null; nx(); });
  app.use("/api/rewards", router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/rewards`;
  const key = router.sign("L1", 1);
  const post = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    let r = await fetch(`${base}/dash/L1/${key}/checkin`); let d = await r.json();
    check("form loads", r.status === 200 && d.business === "Café Test" && d.contact === "Maria", `HTTP ${r.status} ${d.error || ""}`);
    check("month the owner picked", d.month === next, d.month);
    check("blank items dropped", d.items.length === 2 && d.items[0].kind === "Message to members", JSON.stringify(d.items));
    check("no answer yet", d.answer === null);
    r = await fetch(`${base}/dash/L1/${"0".repeat(32)}/checkin`); check("wrong key refused", r.status === 404);
    r = await fetch(`${base}/dash/OFF/${router.sign("OFF", 1)}/checkin`); check("turned-off dashboard refused", r.status === 404);
    // No items set → month follows the 15th rule
    r = await fetch(`${base}/dash/L2/${router.sign("L2", 1)}/checkin`); d = await r.json();
    check("default month follows the 15th", d.month === (day >= 15 ? next : ym) && d.items.length === 0, d.month);

    r = await post(`/dash/L1/${key}/checkin`, { month: next, approvals: [{ id: "a1", ok: true }] }); d = await r.json();
    check("every item needs a yes or no", r.status === 400 && /Christmas hours/.test(d.error), d.error);
    r = await post(`/dash/L1/${key}/checkin`, { month: next, approvals: [{ id: "a1", ok: true }, { id: "a2", ok: false }] }); d = await r.json();
    check("a no needs a note", r.status === 400 && /what to change/.test(d.error), d.error);
    r = await post(`/dash/L1/${key}/checkin`, { month: "2020-01", approvals: [] }); check("old month refused", r.status === 409);
    r = await post(`/dash/L1/${key}/checkin`, { month: next, approvals: [{ id: "a1", ok: true }, { id: "a2", ok: true }], photos: ["data:image/png;base64,AAAA"] }); check("non-JPG photo refused", r.status === 400);

    r = await post(`/dash/L1/${key}/checkin`, { month: next, name: "Maria <b>", approvals: [{ id: "a1", ok: true }, { id: "a2", ok: false, note: "Close at 14:00 on the 24th" }, { id: "zzz", ok: true }],
      report: { ok: true }, specials: "Mince pies from 1 Dec", hours: "Closed 25 + 26 Dec", staffIn: "Sipho sipho@cafe.co.za", staffOut: "Kyle", prices: "", feedback: "People love the free coffee", other: "", photos: [jpg, jpg] });
    d = await r.json();
    check("answers saved", r.status === 200 && d.ok && d.photos === 2, `HTTP ${r.status} ${d.error || ""}`);
    const ck = (leads.L1.data.checkins || [])[0] || {};
    check("one check-in on the deal for that month", leads.L1.data.checkins.length === 1 && ck.month === next && ck.status === "new");
    check("unknown approval ids dropped", ck.approvals.length === 2 && ck.approvals[1].note === "Close at 14:00 on the 24th");
    check("approvals keep what was approved", ck.approvals[0].text === "Double stamps every Tuesday" && ck.approvals[1].kind === "Google post");
    check("text cleaned", ck.name === "Maria b" && ck.hours === "Closed 25 + 26 Dec", ck.name);
    check("photos stored privately under the deal", uploads.length === 2 && uploads.every((u) => u.url.includes("/backups/checkins/L1/")), JSON.stringify(uploads.map((u) => u.url)));
    check("owner pushed", pushes.length === 1 && /Monthly check-in: Café Test/.test(pushes[0].title) && /1 approved, 1 to change/.test(pushes[0].body), JSON.stringify(pushes[0]));
    r = await fetch(`${base}/dash/L1/${key}/checkin`); d = await r.json();
    check("form shows their last answer", d.answer && d.answer.photos === 2 && d.answer.specials === "Mince pies from 1 Dec");
    r = await fetch(`${base}/dash/L1/${key}`.replace("/checkin", "")).catch(() => null);

    // Edit while the task is open keeps the task; after Mark handled a new task is due
    leads.L1.data.checkins[0].tasked = 123;
    r = await post(`/dash/L1/${key}/checkin`, { month: next, approvals: [{ id: "a1", ok: true }, { id: "a2", ok: true }], photos: [jpg] });
    let c2 = leads.L1.data.checkins[0];
    check("edit keeps one entry, adds the photo, keeps the task", r.status === 200 && leads.L1.data.checkins.length === 1 && c2.photos.length === 3 && c2.tasked === 123 && c2.edits === 1, JSON.stringify({ n: c2.photos.length, t: c2.tasked }));
    check("edit push says updated", /updated/.test(pushes[1].title));
    leads.L1.data.checkins[0].status = "done";
    await post(`/dash/L1/${key}/checkin`, { month: next, approvals: [{ id: "a1", ok: true }, { id: "a2", ok: true }] });
    c2 = leads.L1.data.checkins[0];
    check("edit after handled reopens it for a new task", c2.status === "new" && !c2.tasked);

    // Owner photo links
    r = await fetch(`${base}/client-dash/checkin-photos?leadId=L1&month=${next}`, { headers: { "x-user": "u-owner" } }); d = await r.json();
    check("owner gets signed photo links", r.status === 200 && d.urls.length === 3 && d.urls[0].startsWith("https://sb.test/storage/v1/object/sign/"), JSON.stringify(d));
    r = await fetch(`${base}/client-dash/checkin-photos?leadId=L1&month=${next}`, { headers: { "x-user": "u-agent" } });
    check("non-owner refused photos", r.status === 403);
    // Honeypot
    const before = JSON.stringify(leads.L1.data.checkins);
    r = await post(`/dash/L1/${key}/checkin`, { website: "spam", month: next, approvals: [] });
    check("honeypot accepted silently, nothing saved", r.status === 200 && JSON.stringify(leads.L1.data.checkins) === before);
  } catch (e) { check("no crash", false, e.stack); }
  srv.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
