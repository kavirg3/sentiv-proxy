// ============================================================================
// SENTIV BACKEND — CLIENT DASHBOARD (Digital Rewards)   Hub v368, 29 Nov 2026 · v369, 30 Nov 2026
//
// Each Digital Rewards client gets a private link to their own live numbers instead of a
// monthly report: digitalrewards.co.za/my-card#d=<lead id>&k=<key>. The page asks this server;
// the server checks the key, reads the client's card in their own Boomerang sub-account
// (lead.cardStrategy) and the owner's Results box (lead.results), and answers with numbers only.
//
// The key is an HMAC of "<lead id>:<v>" with a server secret (CLIENT_DASH_SECRET, or one derived
// from SUPABASE_SERVICE_KEY). The Hub keeps lead.clientDash = { on, v, at, fee, promise, done, plan }:
// a new link bumps v, which kills the old one; on:false turns the page off.
//
//   GET  /api/rewards/client-dash/link?leadId=&v=      owner, own Rewards deal → { url }
//   GET  /api/rewards/dash/:leadId/:key                PUBLIC (key + origin list + per-IP limit) → the numbers
//   POST /api/rewards/dash/:leadId/:key/request        PUBLIC, same checks: "Ask for a campaign" {goal, note}
//                                                      → lead.clientRequests (the Hub turns it into a task) + owner push
//   GET  /api/rewards/dash/:leadId/:key/checkin        PUBLIC, same checks: the monthly check-in form (items to approve + last answer)
//   POST /api/rewards/dash/:leadId/:key/checkin        PUBLIC, same checks: answers + up to 4 photos → lead.checkins + owner push (Hub v373)
//   GET  /api/rewards/client-dash/checkin-photos       owner: signed photo links for one month
//
// v369 added: return on the fee, what we did this month + next month's plan, the 90-day promise,
// busiest days/hours, scans per staff member, the sign-up funnel, birthdays this week, campaign
// requests, and a comparison with other Digital Rewards clients (shown only with 5+ to compare).
// Cached 10 minutes per deal; the comparison 12 hours for everyone.
// ============================================================================
const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const bmr = require("./boomerang-routes");
const wl = require("./weblead-routes");
const { bm, keyFor, loadLead, isOwner, autoState, autoRow, autoStats, AUTO_IDS } = bmr.internals;

const SB_URL = () => (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const svc = (extra = {}) => ({ apikey: process.env.SUPABASE_SERVICE_KEY || "", Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY || ""}`, "Content-Type": "application/json", ...extra });
let _fetch = (...a) => fetch(...a);
let _push = null;
router._setFetch = (f) => { _fetch = f; };   // tests (Supabase writes + owner lookups made here)
router._setPush = (f) => { _push = f; };

const PAGE = () => (process.env.CLIENT_DASH_URL || "https://digitalrewards.co.za/my-card").replace(/\/+$/, "");
const secret = () => process.env.CLIENT_DASH_SECRET || crypto.createHash("sha256").update(`client-dash|${process.env.SUPABASE_SERVICE_KEY || ""}`).digest("hex");
const sign = (leadId, v) => crypto.createHmac("sha256", secret()).update(`${leadId}:${Number(v) || 1}`).digest("hex").slice(0, 32);
const sameKey = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const dashOf = (lead) => (lead && lead.clientDash && typeof lead.clientDash === "object" ? lead.clientDash : null);
const linkFor = (leadId, v) => `${PAGE()}#d=${encodeURIComponent(leadId)}&k=${sign(leadId, v)}`;

// ---- owner: make the link ------------------------------------------------------------------
router.get("/client-dash/link", async (req, res) => {
  const leadId = String(req.query.leadId || "");
  const v = Math.max(1, Math.round(Number(req.query.v) || 1));
  if (!(await isOwner(req.sentivUser))) return res.status(403).json({ error: "Only the owner can share client dashboards." });
  const row = leadId && (await loadLead(leadId));
  if (!row) return res.status(404).json({ error: "That deal isn't on the server yet. Wait a few seconds and try again." });
  if (row.agent_id !== req.sentivUser) return res.status(403).json({ error: "You can only share dashboards for your own deals." });
  if (!row.data || row.data.business !== "rewards") return res.status(400).json({ error: "Client dashboards are for Digital Rewards deals only." });
  res.json({ url: linkFor(leadId, v), v });
});

// ---- public: the numbers ---------------------------------------------------------------------
const hits = new Map();   // ip → [ms…]
const ipOf = (req) => { const xff = String(req.get("x-forwarded-for") || "").split(",").map((s) => s.trim()).filter(Boolean); return req.get("x-real-ip") || xff[xff.length - 1] || req.ip || "?"; };
function limited(req, max = 40) {
  const ip = ipOf(req), now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 600e3);
  if (recent.length >= max) { hits.set(ip, recent); return true; }
  recent.push(now); hits.set(ip, recent);
  if (hits.size > 3000) hits.delete(hits.keys().next().value);
  return false;
}
const cache = new Map();  // leadId → { until, v, out }
let bench = null;         // { until, rows: Map(leadId → {rate, vertical}) }
router._reset = () => { hits.clear(); cache.clear(); bench = null; };

const NOPE = "This link isn't working. Ask Digital Rewards for a new one.";
async function opened(req, res) {
  const leadId = String(req.params.leadId || "").slice(0, 80), key = String(req.params.key || "");
  if (!/^[0-9a-f]{32}$/.test(key)) { res.status(404).json({ error: NOPE }); return null; }
  const row = await loadLead(leadId);
  const lead = row && row.data;
  const d = dashOf(lead);
  if (!lead || lead.business !== "rewards" || !d || d.on === false || !sameKey(key, sign(leadId, d.v))) { res.status(404).json({ error: NOPE }); return null; }
  return { row, lead, d, leadId };
}
router.get("/dash/:leadId/:key", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (limited(req)) return res.status(429).json({ error: "Too many refreshes. Try again in a few minutes." });
  try {
    const o = await opened(req, res);
    if (!o) return;
    const hit = cache.get(o.leadId);
    // Refresh skips the cache, but never more than once a minute per deal.
    if (hit && hit.until > Date.now() && hit.v === o.d.v && (req.query.fresh !== "1" || hit.until - Date.now() > 9 * 60e3)) return res.json(withLive(hit.out, o.lead));
    const out = await dashData(o.lead, Date.now(), o.leadId);
    cache.set(o.leadId, { until: Date.now() + 10 * 60e3, v: o.d.v, out });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    res.json(withLive(out, o.lead));
  } catch (e) {
    console.log("client dash failed", JSON.stringify({ lead: req.params.leadId, error: String(e.message || e).slice(0, 200) }));
    res.status(502).json({ error: "Couldn't load your numbers right now. Try again in a minute." });
  }
});
// The parts the owner edits in the Hub (notes, plan, requests) are read fresh on every load, so a
// change shows at once instead of after the 10-minute cache.
function withLive(out, lead) {
  const d = dashOf(lead) || {};
  const lines = (t) => String(t || "").split(/\n+/).map((x) => x.replace(/^[\s•\-*]+/, "").trim()).filter(Boolean).slice(0, 12).map((x) => x.slice(0, 200));
  const reqs = (Array.isArray(lead.clientRequests) ? lead.clientRequests : []).slice(-5).reverse()
    .map((r) => ({ at: r.at, goal: r.goal, status: r.status === "done" ? "done" : "new" }));
  // The owner's lines belong to the month they were written in (doneMonth / planMonth, "YYYY-MM" SA time),
  // so last month's notes never show under this month's heading.
  const ym = new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 7);
  const work = { ...(out.work || {}), extra: !d.doneMonth || d.doneMonth === ym ? lines(d.done) : [], plan: !d.planMonth || d.planMonth === ym ? lines(d.plan) : [], month: ym };
  const cm = ckMonth(d), had = ckOf(lead, cm);
  return { ...out, work, requests: reqs, goals: GOALS, checkin: { month: cm, toApprove: ckItems(d, cm).length, answeredAt: had ? had.at : null } };
}

// ---- public: ask for a campaign --------------------------------------------------------------------
const GOALS = ["Fill a quiet day", "Launch a new product", "Win back quiet members", "More Google reviews", "A holiday or special day", "Something else"];
const cleanTxt = (v, n) => String(v == null ? "" : v).replace(/[<>\u0000-\u0009\u000b-\u001f]/g, " ").replace(/[ \t]+/g, " ").trim().slice(0, n);
router.post("/dash/:leadId/:key/request", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (limited(req, 40)) return res.status(429).json({ error: "Too many requests. Try again in a few minutes." });
  try {
    const o = await opened(req, res);
    if (!o) return;
    const b = req.body || {};
    const goal = GOALS.includes(b.goal) ? b.goal : null;
    const note = cleanTxt(b.note, 500);
    if (!goal) return res.status(400).json({ error: "Pick what the campaign is for." });
    if (goal === "Something else" && note.length < 3) return res.status(400).json({ error: "Tell us a little about what you have in mind." });
    const list = Array.isArray(o.lead.clientRequests) ? o.lead.clientRequests : [];
    const now = Date.now();
    if (list.filter((r) => now - (r.at || 0) < 864e5).length >= 3) return res.status(429).json({ error: "We already have 3 requests from you today. We'll be in touch soon." });
    const r = { id: crypto.randomBytes(6).toString("hex"), at: now, goal, note, status: "new" };
    const data = { ...o.lead, clientRequests: [...list, r].slice(-20), updatedAt: now };
    const w = await _fetch(`${SB_URL()}/rest/v1/leads?id=eq.${encodeURIComponent(o.leadId)}`, { method: "PATCH", headers: svc({ Prefer: "return=minimal" }), body: JSON.stringify({ data, updated_at: new Date(now).toISOString() }) });
    if (!w.ok) throw new Error(`saving the request: ${w.status}`);
    tellOwner(o.lead, o.leadId, r).then((n) => console.log("client dash request", JSON.stringify({ lead: o.leadId, goal, pushed: n })));
    res.json({ ok: true, requests: withLive({}, data).requests });
  } catch (e) {
    console.log("client dash request failed", JSON.stringify({ lead: req.params.leadId, error: String(e.message || e).slice(0, 200) }));
    res.status(502).json({ error: "Couldn't send that right now. Please WhatsApp us instead." });
  }
});
async function tellOwner(lead, leadId, r, msg) {
  try {
    const r0 = await _fetch(`${SB_URL()}/rest/v1/profiles?select=id&role=eq.owner&limit=1`, { headers: svc() });
    const o = r0.ok ? await r0.json() : [];
    const owner = o && o[0] && o[0].id;
    if (!owner) return 0;
    const s = await _fetch(`${SB_URL()}/rest/v1/push_subscriptions?select=endpoint,p256dh,auth&user_id=eq.${owner}`, { headers: svc() });
    const subs = s.ok ? await s.json() : [];
    if (!Array.isArray(subs) || !subs.length) return 0;
    const hub = (process.env.PUSH_APP_URL || "").replace(/\/+$/, "") || "https://sentiv-sales-hub.pages.dev";
    const send = _push || wl._sendPush;
    const m = msg || { title: `Campaign request: ${String(lead.company || "a client").slice(0, 60)}`, body: `${r.goal}${r.note ? ` · ${r.note.slice(0, 120)}` : ""}`, tag: `clientreq-${r.id}` };
    return await send(subs, { title: m.title, body: m.body,
      tag: m.tag, url: `${hub}/?lead=${encodeURIComponent(leadId)}`, leadId, brand: "rewards", actions: [{ action: "open", title: "Open deal" }] });
  } catch (e) { console.warn("client dash push error", e.message); return 0; }
}

// ---- public: the monthly check-in (Hub v373) -------------------------------------------------------
// digitalrewards.co.za/my-month#d=&k= (same key as the dashboard). Once a month the client approves what
// we plan (lead.clientDash.checkin = {month, items:[{id, kind, text}]}, set in the Hub) and tells us what
// changed: specials, hours, staff, prices, feedback, photos. Answers land on lead.checkins (one per month,
// last 12) — the Hub turns each new one into a task — plus an owner push. Photos go to private storage.
const CK_DIR = "backups/checkins";
const CK_KINDS = ["Message to members", "Special offer", "Reward change", "Google post", "Review reply", "Other"];
const CK_FIELDS = { specials: 1000, hours: 600, staffIn: 600, staffOut: 400, prices: 600, feedback: 1000, other: 1000 };
const ymOf = (ms) => new Date(ms + SAST).toISOString().slice(0, 7);
const nextYm = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); };
// From the 15th the check-in is about next month; before that, this month.
const ckMonth = (d, now = Date.now()) => {
  const set = d && d.checkin && /^\d{4}-\d{2}$/.test(d.checkin.month || "") ? d.checkin.month : "";
  const auto = Number(new Date(now + SAST).toISOString().slice(8, 10)) >= 15 ? nextYm(ymOf(now)) : ymOf(now);
  return set && set >= ymOf(now) ? set : auto;
};
const ckItems = (d, month) => {
  const c = d && d.checkin;
  if (!c || c.month !== month || !Array.isArray(c.items)) return [];
  return c.items.filter((x) => x && x.id && String(x.text || "").trim()).slice(0, 15)
    .map((x) => ({ id: String(x.id).slice(0, 20), kind: CK_KINDS.includes(x.kind) ? x.kind : "Other", text: String(x.text).slice(0, 1200) }));
};
const ckOf = (lead, month) => (Array.isArray(lead.checkins) ? lead.checkins : []).find((c) => c && c.month === month) || null;
router.get("/dash/:leadId/:key/checkin", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (limited(req)) return res.status(429).json({ error: "Too many tries. Try again in a few minutes." });
  try {
    const o = await opened(req, res);
    if (!o) return;
    const month = ckMonth(o.d);
    const had = ckOf(o.lead, month);
    res.json({ business: String(o.lead.company || "Your business").slice(0, 80), contact: String(o.lead.contact || "").trim().split(/\s+/)[0] || "",
      month, items: ckItems(o.d, month), kinds: CK_KINDS,
      answer: had ? { at: had.at, name: had.name || "", approvals: had.approvals || [], report: had.report || null, photos: (had.photos || []).length,
        ...Object.fromEntries(Object.keys(CK_FIELDS).map((k) => [k, had[k] || ""])) } : null });
  } catch (e) {
    console.log("checkin load failed", JSON.stringify({ lead: req.params.leadId, error: String(e.message || e).slice(0, 200) }));
    res.status(502).json({ error: "Couldn't open the form right now. Try again in a minute." });
  }
});
router.post("/dash/:leadId/:key/checkin", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (limited(req, 20)) return res.status(429).json({ error: "Too many tries. Try again in a few minutes." });
  try {
    const o = await opened(req, res);
    if (!o) return;
    const b = req.body || {};
    if (b.website) return res.json({ ok: true });   // honeypot
    const month = ckMonth(o.d);
    if (b.month && b.month !== month) return res.status(409).json({ error: "This form has moved on to a new month. Reload the page and try again." });
    const items = ckItems(o.d, month);
    const ids = new Set(items.map((x) => x.id));
    const approvals = (Array.isArray(b.approvals) ? b.approvals : []).filter((a) => a && ids.has(String(a.id)) && (a.ok === true || a.ok === false))
      .map((a) => { const it = items.find((x) => x.id === String(a.id)); return { id: it.id, kind: it.kind, text: it.text, ok: a.ok, note: cleanTxt(a.note, 500) }; });
    const missing = items.filter((x) => !approvals.some((a) => a.id === x.id));
    if (missing.length) return res.status(400).json({ error: `Please say yes or no to: ${missing[0].text.slice(0, 60)}` });
    const bad = approvals.find((a) => !a.ok && a.note.length < 2);
    if (bad) return res.status(400).json({ error: "Tell us what to change where you said no." });
    const report = b.report && (b.report.ok === true || b.report.ok === false) ? { ok: b.report.ok, note: cleanTxt(b.report.note, 500) } : null;
    const now = Date.now();
    const prev = ckOf(o.lead, month);
    const list = Array.isArray(o.lead.checkins) ? o.lead.checkins : [];
    if (prev && (prev.edits || 0) >= 10) return res.status(429).json({ error: "You've updated this month's form a lot. Please WhatsApp us the rest." });
    const id = prev ? prev.id : crypto.randomBytes(6).toString("hex");
    // Photos: up to 4 new JPGs (the page shrinks them first); kept ones stay. 8 per month at most.
    const photos = Array.isArray(prev && prev.photos) ? prev.photos.slice() : [];
    const pics = (Array.isArray(b.photos) ? b.photos : []).slice(0, 4);
    for (const p of pics) {
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(p || ""));
      if (!m) return res.status(400).json({ error: "Photos must be pictures (JPG)." });
      const buf = Buffer.from(m[1], "base64");
      if (buf.length > 600 * 1024 || buf[0] !== 0xff || buf[1] !== 0xd8) return res.status(400).json({ error: "One photo is too big or isn't a picture." });
      if (photos.length >= 8) break;
      const path = `${encodeURIComponent(o.leadId)}/${month}-${id}-${crypto.randomBytes(4).toString("hex")}.jpg`;
      const w = await _fetch(`${SB_URL()}/storage/v1/object/${CK_DIR}/${path}`, { method: "POST", headers: { apikey: process.env.SUPABASE_SERVICE_KEY || "", Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY || ""}`, "Content-Type": "image/jpeg", "x-upsert": "true" }, body: buf });
      if (!w.ok) throw new Error(`saving a photo: ${w.status}`);
      photos.push(path);
    }
    const ck = { id, month, at: now, ...(prev ? { firstAt: prev.firstAt || prev.at, edits: (prev.edits || 0) + 1 } : { firstAt: now }), name: cleanTxt(b.name, 80), approvals, report, photos,
      ...Object.fromEntries(Object.entries(CK_FIELDS).map(([k, n]) => [k, cleanTxt(b[k], n)])), status: "new" };
    // An edit while the task is still open keeps that task; an edit after it was handled makes a new one.
    if (prev && prev.tasked && prev.status !== "done") ck.tasked = prev.tasked;
    const data = { ...o.lead, checkins: [...list.filter((c) => c && c.month !== month), ck].sort((a, c) => String(a.month).localeCompare(String(c.month))).slice(-12), updatedAt: now };
    const w = await _fetch(`${SB_URL()}/rest/v1/leads?id=eq.${encodeURIComponent(o.leadId)}`, { method: "PATCH", headers: svc({ Prefer: "return=minimal" }), body: JSON.stringify({ data, updated_at: new Date(now).toISOString() }) });
    if (!w.ok) throw new Error(`saving the check-in: ${w.status}`);
    const no = approvals.filter((a) => !a.ok).length;
    tellOwner(o.lead, o.leadId, null, { title: `Monthly check-in${prev ? " updated" : ""}: ${String(o.lead.company || "a client").slice(0, 60)}`,
      body: items.length ? `${approvals.length - no} approved${no ? `, ${no} to change` : ""}` : "New answers for this month", tag: `checkin-${id}` })
      .then((n) => console.log("client checkin", JSON.stringify({ lead: o.leadId, month, photos: photos.length, pushed: n })));
    res.json({ ok: true, at: now, photos: photos.length });
  } catch (e) {
    console.log("client checkin failed", JSON.stringify({ lead: req.params.leadId, error: String(e.message || e).slice(0, 200) }));
    res.status(502).json({ error: "Couldn't send that right now. Please WhatsApp us instead." });
  }
});
// Owner: signed links to a month's check-in photos (1 day).
router.get("/client-dash/checkin-photos", async (req, res) => {
  const leadId = String(req.query.leadId || ""), month = String(req.query.month || "");
  if (!(await isOwner(req.sentivUser))) return res.status(403).json({ error: "Only the owner can see check-in photos." });
  const row = leadId && (await loadLead(leadId));
  if (!row || row.agent_id !== req.sentivUser) return res.status(404).json({ error: "That deal isn't yours or isn't on the server yet." });
  const ck = ckOf(row.data || {}, month);
  const urls = [];
  for (const p of (ck && ck.photos) || []) {
    const r = await _fetch(`${SB_URL()}/storage/v1/object/sign/${CK_DIR}/${p}`, { method: "POST", headers: svc(), body: JSON.stringify({ expiresIn: 86400 }) });
    const j = r.ok ? await r.json().catch(() => ({})) : {};
    const s = j && (j.signedURL || j.signedUrl);
    if (s) urls.push(`${SB_URL()}/storage/v1${s.startsWith("/") ? "" : "/"}${s}`);
  }
  res.json({ urls });
});

// ---- building the numbers ------------------------------------------------------------------------
const SAST = 2 * 3600e3;
const monthStart = (ms, back = 0) => { const d = new Date(ms + SAST); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1) - SAST; };
const sastDay = (ms) => new Date(ms + SAST).toISOString().slice(0, 10);
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const TITLES = { welcome: "Welcome message", almost: "Almost there", reward: "Reward ready", unclaimed: "Reward not used yet", restart: "Thanks for claiming",
  comeback: "We miss you", review: "How did we do?", referral: "Bring a friend", birthday: "Happy birthday", smart: "Smart nudges" };
const EARN_SKIP = /(referr|bonus|birthday|welcome|subtract|remov|cancel|revert|delet|expir)/i;
const FUNNEL_FROM = Date.parse("2026-04-22T00:00:00Z");   // Boomerang's funnel starts here

async function pages(path, k, max) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const r = await bm(`${path}${path.includes("?") ? "&" : "?"}itemsPerPage=1000&page=${page}`, {}, k);
    if (!r.ok) { if (page === 1) throw new Error(`Boomerang answered ${r.status} for ${path.split("?")[0]}`); break; }
    const rows = (r.body && r.body.data) || [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}
const safe = async (p, fallback) => { try { return await p; } catch (e) { return fallback; } };
const shortName = (c) => {
  const cu = (c && c.customer) || {};
  const f = String(cu.firstName || "").trim(), s = String(cu.surname || "").trim();
  if (f) return `${f.slice(0, 24)}${s ? ` ${s[0].toUpperCase()}.` : ""}`;
  const ph = String(cu.phone || "").replace(/\D/g, "");
  return ph ? `Member ···${ph.slice(-3)}` : "Member";
};
const sourceName = (s) => {
  const v = String(s || "").trim().toLowerCase();
  if (!v || v === "direct" || v === "null") return "QR code at the till / direct link";
  const known = { facebook: "Facebook", instagram: "Instagram", whatsapp: "WhatsApp", google: "Google", website: "Website", tiktok: "TikTok", email: "Email", sms: "SMS", referral: "Bring a friend" };
  return known[v] || v.charAt(0).toUpperCase() + v.slice(1).replace(/[_-]+/g, " ");
};
const at = (s) => Date.parse(s || "") || 0;
const live = (cards) => cards.filter((c) => c && !/delet/i.test(String(c.status || "")));
const returnRate = (cards, now) => { const l = live(cards); return l.length ? l.filter((c) => at(c.lastStampEarnedAt) >= now - 30 * 864e5).length / l.length : null; };

async function dashData(lead, now = Date.now(), leadId = "") {
  const cs = lead.cardStrategy || {};
  const res = lead.results && typeof lead.results === "object" ? lead.results : {};
  const base = res.baseline && typeof res.baseline === "object" ? res.baseline : null;
  const months = (Array.isArray(res.months) ? res.months : []).filter((m) => m && /^\d{4}-\d{2}$/.test(m.m || "")).sort((a, b) => a.m.localeCompare(b.m));
  const dsh = dashOf(lead) || {};
  const out = { business: String(lead.company || "Your business").slice(0, 80), updatedAt: now, ready: false };
  out.google = googleOf(base, months);
  const avgSpend = base && num(base.spend) > 0 ? num(base.spend) : null;
  const fee = num(dsh.fee) > 0 ? num(dsh.fee) : num(lead.recurringMonthly) > 0 ? num(lead.recurringMonthly) : null;
  const m0 = monthStart(now), m1 = monthStart(now, 1), d30 = now - 30 * 864e5, d60 = now - 60 * 864e5;
  out.promise = promiseOf(dsh.promise, base, cs, out.google, null, now);
  if (!cs.templateId) return out;

  const k = await keyFor(cs.companyId || "main");
  const tid = encodeURIComponent(cs.templateId);
  const ctx = { k, tid };
  const rewardsBetween = async (a, b) => {
    const r = await bm(`/templates/${tid}/statistics/rewards?startDate=${sastDay(a)}&endDate=${sastDay(b)}`, {}, k);
    if (!r.ok) return null;
    return ((r.body && r.body.data) || []).reduce((s, x) => s + num(x.redeemed), 0);
  };
  const utmBetween = async (a, b) => {
    if (b < FUNNEL_FROM) return null;
    const r = await bm(`/templates/${tid}/statistics/utm?startDate=${utcDay(Math.max(a, FUNNEL_FROM))}&endDate=${utcDay(b)}`, {}, k);
    if (!r.ok) return null;
    return (r.body && r.body.data) || [];
  };
  const [cards, ops, st, stats, pushes, rwThis, rwLast, mgrs, utmThis, utmLast] = await Promise.all([
    pages(`/cards?templateId=${tid}`, k, 10),
    safe(pages(`/operations?templateId=${tid}&startDate=${utcDay(Math.min(m1, d60))}`, k, 25), null),
    safe(autoState(ctx), null),
    safe(autoStats(ctx), null),
    safe(pages(`/pushes?templateId=${tid}&startDate=${utcDay(Math.min(m0, d30))}`, k, 5), []),
    safe(rewardsBetween(m0, now), null),
    safe(rewardsBetween(m1, m0 - 1), null),
    safe(pages(`/managers`, k, 2), []),
    safe(utmBetween(m0, now), null),
    safe(utmBetween(m1, m0 - 1), null),
  ]);
  const tpl = (st && st.tpl) || {};
  out.ready = true;
  out.card = { name: tpl.name || cs.templateName || "", type: tpl.type || "stamp", stampsForReward: num(tpl.mechanics && tpl.mechanics.stampsForReward) || null,
    live: cs.status === "live" || tpl.isActive === true, installLink: tpl.installLink || cs.installLink || "", qrLink: tpl.qrLink || cs.qrLink || "" };

  // Members
  const members = live(cards);
  const byId = new Map(members.map((c) => [c.id, c]));
  out.members = {
    total: members.length,
    thisMonth: members.filter((c) => at(c.createdAt) >= m0).length,
    lastMonth: members.filter((c) => at(c.createdAt) >= m1 && at(c.createdAt) < m0).length,
    inWallet: members.filter((c) => /install/i.test(String(c.status || ""))).length,
  };

  // Visits (from the activity log): one visit = one card at one minute, whatever events it made.
  if (ops) {
    const visits = new Map();   // key → { t, card, spend, mgr }
    let stampsThis = 0, stampsLast = 0;
    ops.forEach((o) => {
      const name = String(o.eventName || ""), t = at(o.createdAt);
      if (!t || !o.cardId || EARN_SKIP.test(name) || o.source === "auto") return;
      const earn = /(stamp|point|cashback|purchase)/i.test(name) && /(earn|add|accru|made)/i.test(name) && num(o.amount) > 0;
      const visit = /visit/i.test(name);
      if (!earn && !visit) return;
      if (earn && /stamp/i.test(name)) { if (t >= m0) stampsThis += num(o.amount); else if (t >= m1) stampsLast += num(o.amount); }
      const key = `${o.cardId}|${Math.floor(t / 60e3)}`;
      const v = visits.get(key) || { t, card: o.cardId, spend: 0, mgr: null };
      v.spend = Math.max(v.spend, num(o.purchaseSum));
      if (o.managerId) v.mgr = o.managerId;
      visits.set(key, v);
    });
    const list = [...visits.values()];
    const isRepeat = (v) => { const c = byId.get(v.card); return !!c && at(c.createdAt) && at(c.createdAt) < v.t - 6 * 3600e3; };
    const bucket = (a, b) => {
      const vs = list.filter((v) => v.t >= a && v.t < b);
      const rep = vs.filter(isRepeat);
      return { visits: vs.length, people: new Set(vs.map((v) => v.card)).size, repeat: rep.length, spend: Math.round(vs.reduce((s, v) => s + v.spend, 0)), repeatSpend: Math.round(rep.reduce((s, v) => s + v.spend, 0)) };
    };
    const thisM = bucket(m0, now + 1), lastM = bucket(m1, m0);
    out.visits = { thisMonth: thisM.visits, lastMonth: lastM.visits, peopleThisMonth: thisM.people, repeatThisMonth: thisM.repeat, repeatLastMonth: lastM.repeat };
    out.stamps = { thisMonth: stampsThis, lastMonth: stampsLast };
    const days = [];
    for (let i = 29; i >= 0; i--) days.push({ d: sastDay(now - i * 864e5), n: 0 });
    const idx = new Map(days.map((x, i) => [x.d, i]));
    list.forEach((v) => { const i = idx.get(sastDay(v.t)); if (i != null) days[i].n++; });
    out.daily = days;
    // Money: real till amounts when staff type them in, otherwise repeat visits × the average visit from Day 0.
    const money = (b) => (b.repeatSpend > 0 ? { amount: b.repeatSpend, basis: "recorded" } : avgSpend && b.repeat ? { amount: Math.round(b.repeat * avgSpend), basis: "estimate" } : null);
    out.money = { thisMonth: money(thisM), lastMonth: money(lastM), avgSpend };
    // 1 · Return on the fee
    if (fee) out.roi = { fee, thisMonth: out.money.thisMonth ? Math.round(out.money.thisMonth.amount / fee * 10) / 10 : null, lastMonth: out.money.lastMonth ? Math.round(out.money.lastMonth.amount / fee * 10) / 10 : null };
    // 4 · Busiest days and hours (last 60 days, SA time). grid[weekday Mon=0][hour]
    const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
    let heatN = 0;
    list.filter((v) => v.t >= d60).forEach((v) => { const d = new Date(v.t + SAST); grid[(d.getUTCDay() + 6) % 7][d.getUTCHours()]++; heatN++; });
    if (heatN) {
      const dayTot = grid.map((r) => r.reduce((a, b) => a + b, 0));
      const hourTot = Array.from({ length: 24 }, (_, h) => grid.reduce((a, r) => a + r[h], 0));
      const used = hourTot.map((n, h) => (n ? h : -1)).filter((h) => h >= 0);
      out.heat = { days: 60, visits: heatN, grid, from: Math.min(...used), to: Math.max(...used),
        bestDay: dayTot.indexOf(Math.max(...dayTot)), quietDay: dayTot.indexOf(Math.min(...dayTot)), bestHour: hourTot.indexOf(Math.max(...hourTot)) };
    }
    // 5 · Scans per staff member (this month vs last)
    const names = new Map((mgrs || []).map((m) => [m.id, { name: String(m.fullName || m.email || `Staff ${m.id}`).slice(0, 40), active: m.isActive !== false }]));
    const per = new Map();
    list.filter((v) => v.t >= m1).forEach((v) => {
      const id = v.mgr || "other";
      const x = per.get(id) || { name: v.mgr ? (names.get(v.mgr) || { name: `Staff ${v.mgr}` }).name : "Not linked to a staff login", thisMonth: 0, lastMonth: 0, last: 0 };
      if (v.t >= m0) x.thisMonth++; else x.lastMonth++;
      x.last = Math.max(x.last, v.t);
      per.set(id, x);
    });
    names.forEach((m, id) => { if (m.active && !per.has(id)) per.set(id, { name: m.name, thisMonth: 0, lastMonth: 0, last: 0 }); });
    if (per.size) out.staff = [...per.values()].sort((a, b) => b.thisMonth - a.thisMonth || b.lastMonth - a.lastMonth).slice(0, 12).map((x) => ({ ...x, last: x.last || null }));
  }

  // Rewards
  out.rewards = { claimedThisMonth: rwThis, claimedLastMonth: rwLast, waiting: members.reduce((s, c) => s + num(c.balance && c.balance.numberRewardsUnused), 0) };

  // Where members came from
  const src = new Map();
  members.forEach((c) => { const n = sourceName(c.utmSource); const x = src.get(n) || { name: n, total: 0, thisMonth: 0 }; x.total++; if (at(c.createdAt) >= m0) x.thisMonth++; src.set(n, x); });
  out.sources = [...src.values()].sort((a, b) => b.total - a.total).slice(0, 8);

  // 6 · Sign-up funnel: opened the join page → filled in the form → added to the wallet
  const sumUtm = (rows) => rows && rows.reduce((s, r) => ({ opened: s.opened + num(r.formVisits), filled: s.filled + num(r.customers), added: s.added + num(r.installs) }), { opened: 0, filled: 0, added: 0 });
  const fThis = sumUtm(utmThis), fLast = sumUtm(utmLast);
  if (fThis || fLast) out.funnel = { thisMonth: fThis, lastMonth: fLast };

  // Automatic messages + one-off campaigns
  if (st) {
    out.automations = AUTO_IDS.map((id) => autoRow(st, id, stats && stats.sentBy)).filter((x) => x.on || x.sent)
      .map((x) => ({ id: x.id, title: TITLES[x.id] || x.id, on: !!x.on, sent: x.id === "smart" ? null : num(x.sent) }));
  }
  if (stats) out.pushes = { sent: stats.sent, cameBack: stats.cameBack, rewards: stats.rewards, days: stats.days };
  const oneOff = pushes.filter((p) => p && p.type !== "auto" && num(p.deliveredAmount) > 0)
    .map((p) => ({ at: at(p.scheduledAt || p.createdAt), message: String(p.message || "").slice(0, 200), sent: num(p.deliveredAmount) }))
    .sort((a, b) => b.at - a.at);
  out.campaigns = oneOff.filter((p) => p.at >= d30).slice(0, 5);

  // 2 · What we did this month (the owner's own lines are added fresh on every load)
  const autoThisMonth = pushes.filter((p) => p && p.type === "auto" && at(p.scheduledAt || p.createdAt) >= m0).reduce((s, p) => s + num(p.deliveredAmount), 0);
  const log = [];
  if (cs.liveAt && cs.liveAt >= m0) log.push(`Switched your loyalty card on (${new Date(cs.liveAt + SAST).getUTCDate()} ${monthWord(cs.liveAt)})`);
  else if (cs.builtAt && cs.builtAt >= m0) log.push("Designed and built your loyalty card");
  oneOff.filter((p) => p.at >= m0).forEach((p) => log.push(`Sent a special offer to ${p.sent.toLocaleString("en-US")} members: “${p.message.slice(0, 90)}${p.message.length > 90 ? "…" : ""}”`));
  if (autoThisMonth) log.push(`Sent ${autoThisMonth.toLocaleString("en-US")} automatic ${autoThisMonth === 1 ? "message" : "messages"} to bring customers back`);
  const autoOn = (out.automations || []).filter((a) => a.on).length;
  if (autoOn) log.push(`Kept ${autoOn} automatic ${autoOn === 1 ? "message" : "messages"} running for you`);
  const gNow = out.google && out.google.now;
  if (gNow && gNow.m === sastDay(now).slice(0, 7)) log.push("Checked your Google profile and Maps position");
  out.work = { month: sastDay(now).slice(0, 7), auto: log };

  // 3 · The 90-day promise, now with the live member count
  out.promise = promiseOf(dsh.promise, base, cs, out.google, members.length, now);

  // 7 · Birthdays in the next 7 days
  const today = new Date(now + SAST);
  const bdays = [];
  members.forEach((c) => {
    const dob = String((c.customer && c.customer.dateOfBirth) || "").slice(0, 10);
    const m = dob.match(/^\d{4}-(\d{2})-(\d{2})$/);
    if (!m) return;
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
      if (d.getUTCMonth() + 1 === Number(m[1]) && d.getUTCDate() === Number(m[2])) { bdays.push({ name: shortName(c), date: `${d.getUTCDate()} ${monthWord(d.getTime() - SAST)}`, inDays: i }); break; }
    }
  });
  out.birthdays = bdays.sort((a, b) => a.inDays - b.inDays).slice(0, 15);
  out.birthdaysKnown = members.filter((c) => c.customer && c.customer.dateOfBirth).length;

  // Best customers and the ones who've gone quiet
  const score = (c) => ({ visits: num(c.countVisits), stamps: num(c.balance && c.balance.numberStampsTotal), rewards: num(c.totalRewardsEarned) });
  out.regulars = members.map((c) => ({ c, s: score(c) })).filter((x) => x.s.visits || x.s.stamps)
    .sort((a, b) => b.s.visits - a.s.visits || b.s.stamps - a.s.stamps).slice(0, 10)
    .map(({ c, s }) => ({ name: shortName(c), visits: s.visits || null, stamps: s.stamps, rewards: s.rewards, last: at(c.lastStampEarnedAt) || null }));
  const quiet = members.filter((c) => at(c.lastStampEarnedAt) && at(c.lastStampEarnedAt) < d30).sort((a, b) => at(a.lastStampEarnedAt) - at(b.lastStampEarnedAt));
  out.quiet = { count: quiet.length, list: quiet.slice(0, 8).map((c) => ({ name: shortName(c), last: at(c.lastStampEarnedAt) })),
    neverBack: members.filter((c) => !at(c.lastStampEarnedAt) && at(c.createdAt) && at(c.createdAt) < d30).length };

  // 9 · Compared with other Digital Rewards clients (only with 5+ to compare)
  const rate = returnRate(cards, now);
  if (rate != null && members.length >= 10) out.benchmark = await safe(compare(leadId, rate, lead.vertical, now), null);
  return out;
}
const monthWord = (ms) => new Date(ms + SAST).toLocaleString("en-ZA", { month: "short", timeZone: "UTC" });

function promiseOf(p, base, cs, google, membersNow, now) {
  if (!p || typeof p !== "object") return null;
  const tm = num(p.members), tr = num(p.reviews);
  if (!tm && !tr) return null;
  const start = num(base && base.at) || num(cs.liveAt) || 0;
  if (!start) return null;
  const end = start + 90 * 864e5;
  if (now > end + 60 * 864e5) return null;   // two months after the promise ends it drops off the page
  const reviews = google ? num(google.newReviewsTotal) : 0;
  const metM = !tm || (membersNow != null && membersNow >= tm), metR = !tr || reviews >= tr;
  return { members: tm ? { target: tm, now: membersNow } : null, reviews: tr ? { target: tr, now: reviews } : null,
    start, end, daysLeft: Math.max(0, Math.ceil((end - now) / 864e5)), met: metM && metR && membersNow != null };
}

// Return rate (members with a visit in the last 30 days) for every Digital Rewards client with a card.
async function compare(leadId, rate, vertical, now) {
  if (!bench || bench.until < now) {
    const rows = new Map();
    const r = await _fetch(`${SB_URL()}/rest/v1/leads?select=id,data&data->>business=eq.rewards&data->cardStrategy->>templateId=not.is.null&limit=60`, { headers: svc() });
    const list = r.ok ? await r.json() : [];
    for (const row of list || []) {
      const cs = (row.data && row.data.cardStrategy) || {};
      try {
        const k = await keyFor(cs.companyId || "main");
        const cards = await pages(`/cards?templateId=${encodeURIComponent(cs.templateId)}`, k, 3);
        if (live(cards).length >= 10) rows.set(row.id, { rate: returnRate(cards, now), vertical: String(row.data.vertical || "").trim().toLowerCase() });
      } catch (e) { /* one client's card failing doesn't stop the rest */ }
    }
    bench = { until: now + 12 * 3600e3, rows };
  }
  const others = [...bench.rows.entries()].filter(([id]) => id !== leadId).map(([, x]) => x);
  const v = String(vertical || "").trim().toLowerCase();
  const same = v ? others.filter((x) => x.vertical === v) : [];
  const peers = same.length >= 5 ? same : others;
  if (peers.length < 5) return null;
  const below = peers.filter((x) => x.rate < rate).length;
  const pct = below / peers.length;
  return { rate: Math.round(rate * 100), avg: Math.round(peers.reduce((s, x) => s + x.rate, 0) / peers.length * 100), peers: peers.length,
    group: same.length >= 5 ? v : "", band: pct >= 2 / 3 ? "top" : pct >= 1 / 3 ? "middle" : "bottom" };
}

function googleOf(base, months) {
  const last = months.length ? months[months.length - 1] : null;
  const pick = (o, k) => (o && o[k] != null && Number.isFinite(Number(o[k])) ? Number(o[k]) : null);
  const g = {
    before: base ? { rating: pick(base, "rating"), reviews: pick(base, "reviews"), rank: pick(base, "rank"), calls: pick(base, "calls"), at: num(base.at) || null } : null,
    now: last ? { m: last.m, rating: pick(last, "rating"), rank: pick(last, "rank"), calls: pick(last, "calls"), newReviews: pick(last, "newReviews") } : null,
    newReviewsTotal: months.reduce((s, r) => s + num(r.newReviews), 0),
    months: months.slice(-6).map((r) => ({ m: r.m, newReviews: pick(r, "newReviews"), rating: pick(r, "rating"), calls: pick(r, "calls") })),
  };
  const any = (o) => o && Object.entries(o).some(([key, v]) => key !== "at" && key !== "m" && v != null);
  return any(g.before) || any(g.now) ? g : null;
}

module.exports = router;
module.exports.sign = sign;
module.exports.dashData = dashData;
module.exports.GOALS = GOALS;
