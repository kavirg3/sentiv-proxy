// Client card setup form → card brief (29 Nov 2026).
//
// digitalrewards.co.za/card-setup asks a client everything needed to build their loyalty card:
// business, logo, colours, card type + reward, extras, back-of-card details and goals.
//
//   POST /api/rewards/card-brief            public — the website form (origin list, honeypot, limits)
//   GET  /api/rewards/card-briefs           owner — every brief, newest first (short rows)
//   GET  /api/rewards/card-briefs/:id       owner — one brief + signed links to its logo/photo + ready strategy text
//   POST /api/rewards/card-briefs           owner — the owner fills the same form in the Hub for the client (Hub v365):
//                                           same checks, logo optional, no push, the Hub tags its own deal
//
// Saved in the private "backups" bucket: card-briefs/<id>.json, <id>-logo.png, <id>-cover.jpg.
// id = <SAST day>-<sha12(phone|business)>, so a client who sends again the same day replaces their answers.
// The link can carry ?d=<deal id>; else the deal is matched by WhatsApp number. A matched Rewards deal gets
// data.cardBrief = {id, at} (best effort) and the owner's push opens it.
//   WEBLEAD_ORIGINS, SUPABASE_URL, SUPABASE_SERVICE_KEY — same as weblead-routes.js.
const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const wl = require("./weblead-routes");

const env = (k) => (process.env[k] || "").trim();
const SB_URL = () => env("SUPABASE_URL").replace(/\/+$/, "");
const SB_SERVICE = () => env("SUPABASE_SERVICE_KEY");
const svc = (extra = {}) => ({ apikey: SB_SERVICE(), Authorization: `Bearer ${SB_SERVICE()}`, "Content-Type": "application/json", ...extra });
const DIR = "backups/card-briefs";
const MAX_BODY = 1900 * 1024;

let _fetch = (...a) => fetch(...a);
router._setFetch = (f) => { _fetch = f; };
let _now = () => Date.now();
router._setNow = (f) => { _now = f; };
let _push = null;   // tests swap it; null = weblead's sender
router._setPush = (f) => { _push = f; };

const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u0009\u000b-\u001f\u007f<>]/g, " ").replace(/[ \t]+/g, " ").trim().slice(0, max);
const one = (v, max) => clean(v, max).replace(/\s+/g, " ");
const num = (v, lo, hi) => { const n = Number(String(v == null ? "" : v).replace(/[^\d.]/g, "")); return String(v ?? "").trim() !== "" && n >= lo && n <= hi ? Math.round(n * 100) / 100 : null; };
const pick = (v, list) => (list.includes(v) ? v : "");
const pickMany = (v, list) => { const a = Array.isArray(v) ? v : String(v || "").split(","); return list.filter((x) => a.map((y) => one(y, 60)).includes(x)); };
const sastDay = (ms) => new Date(ms + 2 * 3600e3).toISOString().slice(0, 10);
const dmy = (day) => day.split("-").reverse().join("/");

const BIZ_TYPES = ["Café or coffee shop", "Restaurant or takeaway", "Salon or barber", "Spa or beauty", "Gym or fitness", "Butchery or deli", "Retail store", "Car wash", "Other"];
const CARD_TYPES = ["stamp", "points", "cashback", "discount", "membership", "unsure"];
const EARN = ["visit", "purchase", "spend"];
const ASK = ["Surname", "Email", "Birthday", "Gender"];
const GOALS = ["Bring customers back more often", "Fill quiet days", "Get customers to spend more", "Win new customers", "Get more Google reviews", "Build a customer list I can message"];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const EXPIRY = ["never", "6 months", "12 months"];
const HEX = (v, d) => (/^#[0-9a-f]{6}$/i.test(String(v || "").trim()) ? String(v).trim().toUpperCase() : d);

// data:image/...;base64 → { buf, ext } after checking the bytes really are that picture.
function picture(v, kinds, maxBytes) {
  const m = String(v || "").match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/);
  if (!m || !kinds.includes(m[1])) return null;
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length || buf.length > maxBytes) return null;
  const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const jpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (m[1] === "png" ? !png : !jpg) return null;
  return { buf, ext: m[1] === "png" ? "png" : "jpg", type: `image/${m[1]}` };
}

// Pure — the tests call it. Returns { brief, logo, cover } or { error }.
function buildBrief(body, now, opts = {}) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const business = one(b.business, 80), contact = one(b.contact, 80), phone = wl.saPhone(b.whatsapp);
  const email = one(b.email, 120).toLowerCase(), type = pick(one(b.type, 40), BIZ_TYPES);
  if (business.length < 2) return { error: "Please enter your business name." };
  if (contact.length < 2) return { error: "Please enter your name." };
  if (!phone) return { error: "Please enter a valid South African WhatsApp number." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: "Please enter a valid email address." };
  if (!type) return { error: "Please choose your type of business." };
  const logo = b.logo || !opts.byOwner ? picture(b.logo, ["png"], 1200 * 1024) : null;
  if (!logo && !(opts.byOwner && !b.logo)) return { error: "Please add your logo again (PNG or JPG)." };
  const cover = b.cover ? picture(b.cover, ["jpeg"], 800 * 1024) : null;
  if (b.cover && !cover) return { error: "That cover photo didn't come through. Please add it again or leave it out." };
  const cardType = pick(one(b.cardType, 20), CARD_TYPES) || "unsure";
  const card = { type: cardType };
  if (cardType === "stamp") {
    card.earnOn = pick(one(b.earnOn, 10), EARN) || "visit";
    card.earnSpend = card.earnOn === "spend" ? num(b.earnSpend, 1, 100000) : null;
    card.minSpend = num(b.minSpend, 1, 100000);
    card.reward = one(b.reward, 80); card.rewardAt = num(b.rewardAt, 2, 30);
    if (!card.reward) return { error: "Please say what the reward is." };
    if (!card.rewardAt) return { error: "Please say after how many stamps (2 to 30)." };
    if (card.earnOn === "spend" && !card.earnSpend) return { error: "Please say how many rand earns 1 stamp." };
  } else if (cardType === "points") {
    card.pointsPer10 = num(b.pointsPer10, 1, 10000) || 1; card.pointsAt = num(b.pointsAt, 1, 1000000); card.reward = one(b.pointsReward, 80);
    if (!card.reward || !card.pointsAt) return { error: "Please fill in the points reward and how many points it takes." };
  } else if (cardType === "cashback") {
    card.pct = num(b.cashbackPct, 1, 50); card.minSpend = num(b.cashbackMin, 1, 100000);
    if (!card.pct) return { error: "Please enter the cashback % (1 to 50)." };
  } else if (cardType === "discount") {
    card.pct = num(b.discountPct, 1, 50); card.on = one(b.discountOn, 80);
    if (!card.pct) return { error: "Please enter the discount % (1 to 50)." };
  } else if (cardType === "membership") {
    card.price = num(b.memberPrice, 0, 100000); card.name = one(b.memberName, 60); card.perks = clean(b.memberPerks, 500);
    if (!card.perks) return { error: "Please say what members get." };
  }
  const other = (k, t) => { const v = one(b[k], 40); return v === "other" ? one(b[t], 120) : v === "none" || !v ? "" : v.slice(0, 40); };
  const extras = {
    welcome: other("welcome", "welcomeText"), birthday: other("birthday", "birthdayText"), referral: other("referral", "referralText"),
    expiry: pick(one(b.expiry, 20), EXPIRY) || "never", askFor: pickMany(b.askFor, ASK),
  };
  if (extras.birthday && !extras.askFor.includes("Birthday")) extras.askFor.push("Birthday");
  let site = one(b.site, 200); if (site && !/^https?:\/\//i.test(site)) site = `https://${site.replace(/^\/+/, "")}`;
  let google = one(b.google, 300); if (google && !/^https?:\/\//i.test(google)) google = `https://${google}`;
  const details = {
    shopPhone: one(b.shopPhone, 30), site: /^https?:\/\/[^\s]+\.[^\s]+$/i.test(site) ? site : "", address: one(b.address, 200), hours: one(b.hours, 200),
    instagram: one(b.instagram, 100), facebook: one(b.facebook, 200), google: /^https:\/\/[^\s]+$/i.test(google) ? google : "", terms: clean(b.terms, 500),
  };
  const goals = { goals: pickMany(b.goals, GOALS), quietDays: pickMany(b.quietDays, DAYS), avgSpend: num(b.avgSpend, 1, 1000000), perDay: num(b.perDay, 1, 100000), push: one(b.push, 200), notes: clean(b.notes, 1000) };
  if (!(b.consent === true || b.consent === "on" || b.consent === "true")) return { error: opts.byOwner ? "Please tick the box to say the client agreed." : "Please tick the consent box." };
  // v363 — the people who will scan at the till: [{name, email, phone}], up to 20. A row needs a name and a valid email.
  const staffIn = Array.isArray(b.staffList) ? b.staffList.slice(0, 20) : [];
  const staffList = [], seen = new Set();
  for (const r of staffIn) {
    const x = r && typeof r === "object" ? r : {};
    const name = one(x.name, 80), em = one(x.email, 120).toLowerCase(), ph = wl.saPhone(x.phone);
    if (!name && !em) continue;
    if (name.length < 2) return { error: "Please give each staff member a name." };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(em)) return { error: `Please enter a valid email for ${name}.` };
    if (seen.has(em)) continue;
    seen.add(em); staffList.push({ name, email: em, phone: ph || "" });
  }
  const day = sastDay(now);
  const id = `${day}-${crypto.createHash("sha256").update(`${phone}|${business.toLowerCase()}`).digest("hex").slice(0, 12)}`;
  const page = (one(b.page, 80).match(/^\/[a-z0-9\-./]*$/i) || [""])[0];
  const brief = {
    id, at: now, day, leadId: String(b.d || "").replace(/[^A-Za-z0-9_\-]/g, "").slice(0, 60),
    business, contact, phone, email, type, branches: num(b.branches, 1, 500) || 1, staff: Math.max(num(b.staff, 1, 500) || 1, staffList.length), staffList,
    look: { bg: HEX(b.colorBg, "#5B49E0"), text: HEX(b.colorText, "#FFFFFF"), logo: logo ? `${id}-logo.png` : "", cover: cover ? `${id}-cover.jpg` : "" },
    card, extras, details, goals: goals,
    consent: opts.byOwner ? `Filled in by ${opts.byOwner} in the Sentiv Hub for the client, ${dmy(day)} — client's agreement confirmed (POPIA)`
      : `Card setup form${page ? ` (${page})` : ""}, ${dmy(day)} — ticked the POPIA consent box`,
    ...(opts.byOwner ? { filledBy: opts.byOwner } : {}),
  };
  return { brief, logo, cover };
}

// The plain-English strategy the Hub's Build button reads (owner can edit it before building).
const EARN_TXT = { visit: "every visit", purchase: "every item bought" };
function briefStrategy(x) {
  const c = x.card || {}, e = x.extras || {}, d = x.details || {}, g = x.goals || {}, L = [];
  L.push(`${x.type}. ${x.branches > 1 ? `${x.branches} branches. ` : ""}Filled in by ${x.filledBy ? `${x.filledBy} for ${x.contact}` : x.contact} on ${dmy(x.day)}.`);
  if (c.type === "stamp") L.push(`Stamp card: 1 stamp for ${c.earnOn === "spend" ? `every R${c.earnSpend} spent` : EARN_TXT[c.earnOn] || "every visit"}${c.minSpend ? ` (minimum spend R${c.minSpend})` : ""}. ${c.rewardAt} stamps = ${c.reward}.`);
  if (c.type === "points") L.push(`Points card: ${c.pointsPer10} point${c.pointsPer10 === 1 ? "" : "s"} for every R10 spent. ${c.pointsAt} points = ${c.reward}.`);
  if (c.type === "cashback") L.push(`Cashback card: ${c.pct}% back${c.minSpend ? ` on spends over R${c.minSpend}` : ""}.`);
  if (c.type === "discount") L.push(`Discount card: ${c.pct}% off${c.on ? ` (${c.on})` : ""}.`);
  if (c.type === "membership") L.push(`Membership${c.name ? ` "${c.name}"` : ""}${c.price != null ? ` at R${c.price} a month` : ""}: ${c.perks}.`);
  if (c.type === "unsure") L.push("Client is not sure which card type: suggest the best one for this business and its goals.");
  if (e.welcome) L.push(`Welcome gift: ${e.welcome}.`);
  if (e.birthday) L.push(`Birthday gift: ${e.birthday}.`);
  if (e.referral) L.push(`Bring a friend: ${e.referral}.`);
  if (e.expiry && e.expiry !== "never") L.push(`Stamps/points expire after ${e.expiry}.`);
  if (e.askFor && e.askFor.length) L.push(`Sign-up form also asks: ${e.askFor.join(", ")}.`);
  L.push(`Colours: card ${x.look.bg}, text ${x.look.text}.`);
  const back = [d.shopPhone && `phone ${d.shopPhone}`, d.address && `address ${d.address}`, d.hours && `hours ${d.hours}`, d.site && `website ${d.site}`,
    d.instagram && `Instagram ${d.instagram}`, d.facebook && `Facebook ${d.facebook}`, d.google && `Google reviews ${d.google}`].filter(Boolean);
  if (back.length) L.push(`Back of card: ${back.join("; ")}.`);
  if (d.terms) L.push(`Fine print: ${d.terms}`);
  const gl = [g.goals && g.goals.length && `wants to ${g.goals.join(", ").toLowerCase()}`, g.quietDays && g.quietDays.length && `quiet days ${g.quietDays.join(", ")}`,
    g.avgSpend && `average spend R${g.avgSpend}`, g.perDay && `${g.perDay} customers a day`, g.push && `push: ${g.push}`].filter(Boolean);
  if (gl.length) L.push(`Goals: ${gl.join("; ")}.`);
  if (g.notes) L.push(`Client notes: ${g.notes}`);
  return L.join("\n");
}

const hits = new Map();
function limited(ip, now) {
  const recent = (hits.get(ip) || []).filter((t) => now - t < 600e3);
  if (recent.length >= 6) { hits.set(ip, recent); return "Too many tries. Please wait a few minutes."; }
  recent.push(now); hits.set(ip, recent);
  if (hits.size > 2000) hits.delete(hits.keys().next().value);
  return "";
}
router._resetLimits = () => hits.clear();
const clientIp = (req) => { const xff = String(req.get("x-forwarded-for") || "").split(",").map((s) => s.trim()).filter(Boolean); return req.get("x-real-ip") || xff[xff.length - 1] || req.ip || "?"; };

async function put(path, buf, type) {
  return _fetch(`${SB_URL()}/storage/v1/object/${DIR}/${path}`, { method: "POST", headers: { apikey: SB_SERVICE(), Authorization: `Bearer ${SB_SERVICE()}`, "Content-Type": type, "x-upsert": "true" }, body: buf });
}
async function findLead(brief) {
  const sel = "select=id,agent_id,data";
  if (brief.leadId) {
    const r = await _fetch(`${SB_URL()}/rest/v1/leads?id=eq.${encodeURIComponent(brief.leadId)}&${sel}&limit=1`, { headers: svc() });
    const rows = r.ok ? await r.json() : [];
    if (rows && rows[0]) return rows[0];
  }
  const r = await _fetch(`${SB_URL()}/rest/v1/leads?${sel}&data->>business=eq.rewards&data->>phone=eq.${encodeURIComponent(brief.phone)}&limit=1`, { headers: svc() });
  const rows = r.ok ? await r.json() : [];
  return (rows && rows[0]) || null;
}
async function tagLead(row, brief) {
  try {
    const now = _now();
    const data = { ...row.data, cardBrief: { id: brief.id, at: brief.at }, updatedAt: now };
    const r = await _fetch(`${SB_URL()}/rest/v1/leads?id=eq.${encodeURIComponent(row.id)}`, { method: "PATCH", headers: svc({ Prefer: "return=minimal" }), body: JSON.stringify({ data, updated_at: new Date(now).toISOString() }) });
    return r.ok;
  } catch (e) { return false; }
}
async function tellOwner(brief, leadId) {
  try {
    const r0 = await _fetch(`${SB_URL()}/rest/v1/profiles?select=id&role=eq.owner&limit=1`, { headers: svc() });
    const o = r0.ok ? await r0.json() : [];
    const owner = o && o[0] && o[0].id;
    if (!owner) return 0;
    const r = await _fetch(`${SB_URL()}/rest/v1/push_subscriptions?select=endpoint,p256dh,auth&user_id=eq.${owner}`, { headers: svc() });
    const subs = r.ok ? await r.json() : [];
    if (!Array.isArray(subs) || !subs.length) return 0;
    const hub = env("PUSH_APP_URL").replace(/\/+$/, "") || "https://sentiv-sales-hub.pages.dev";
    const c = brief.card;
    const what = c.type === "stamp" ? `${c.rewardAt} stamps = ${c.reward}` : c.type === "points" ? `${c.pointsAt} pts = ${c.reward}` : c.type === "unsure" ? "needs a card type" : c.type;
    const send = _push || wl._sendPush;
    return await send(subs, {
      title: `Card form in: ${brief.business}`,
      body: `${brief.contact} · ${what}${leadId ? "" : " · no deal matched"}`,
      tag: `cardbrief-${brief.id}`, url: leadId ? `${hub}/?lead=${encodeURIComponent(leadId)}` : `${hub}/`, ...(leadId ? { leadId } : {}), brand: "rewards",
      actions: [{ action: "open", title: leadId ? "Open deal" : "Open" }],
    });
  } catch (e) { console.warn("card-brief push error", e.message); return 0; }
}

router.post("/card-brief", async (req, res) => {
  try {
    const allow = wl.origins();
    if (!allow.length || !SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "The form is not switched on yet. Please WhatsApp us." });
    const origin = String(req.get("origin") || "").replace(/\/+$/, "");
    if (!allow.includes(origin)) return res.status(403).json({ error: "Not allowed from this website." });
    if (req.rawBody && req.rawBody.length > MAX_BODY) return res.status(413).json({ error: "The pictures are too big. Please use smaller ones." });
    const body = req.body || {};
    if (one(body.website, 200)) return res.json({ ok: true });   // honeypot
    const now = _now();
    const built = buildBrief(body, now);
    if (built.error) return res.status(400).json({ error: built.error });
    const why = limited(clientIp(req), now);
    if (why) return res.status(429).json({ error: why });
    const { brief, logo, cover } = built;
    const lr = await put(brief.look.logo, logo.buf, logo.type);
    if (!lr.ok) { console.error("card-brief logo save failed", lr.status); return res.status(502).json({ error: "Could not save your logo. Please try again or WhatsApp us." }); }
    if (cover) { const cr = await put(brief.look.cover, cover.buf, cover.type); if (!cr.ok) { brief.look.cover = ""; console.warn("card-brief cover save failed", cr.status); } }
    const row = await findLead(brief).catch(() => null);
    if (row) brief.leadId = row.id; else brief.leadId = "";
    const jr = await put(`${brief.id}.json`, Buffer.from(JSON.stringify(brief)), "application/json");
    if (!jr.ok) { console.error("card-brief save failed", jr.status); return res.status(502).json({ error: "Could not save your answers. Please try again or WhatsApp us." }); }
    const tagged = row ? await tagLead(row, brief) : false;
    res.json({ ok: true });
    tellOwner(brief, row && row.id).then((n) => console.log("card-brief saved", JSON.stringify({ id: brief.id, lead: brief.leadId || null, tagged, pushed: n })));
  } catch (e) {
    console.error("card-brief error", e.message);
    res.status(502).json({ error: "Could not send. Please WhatsApp us." });
  }
});

// ---- owner side (signed in through the server.js gate) ----
async function ownerOnly(req, res) {
  const uid = req.sentivUser;
  if (!uid) { res.status(401).json({ error: "Sign in again." }); return false; }
  const r = await _fetch(`${SB_URL()}/rest/v1/profiles?id=eq.${encodeURIComponent(uid)}&select=role`, { headers: svc() });
  const rows = r.ok ? await r.json() : [];
  if (!(rows[0] && rows[0].role === "owner")) { res.status(403).json({ error: "Only the owner can see card forms." }); return false; }
  return true;
}
const ID_RE = /^\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/;
async function readBrief(id) {
  const r = await _fetch(`${SB_URL()}/storage/v1/object/${DIR}/${id}.json`, { headers: svc() });
  if (!r.ok) return null;
  try { return JSON.parse(await r.text()); } catch (e) { return null; }
}
async function signed(path) {
  if (!path) return "";
  const r = await _fetch(`${SB_URL()}/storage/v1/object/sign/${DIR}/${path}`, { method: "POST", headers: svc(), body: JSON.stringify({ expiresIn: 365 * 24 * 3600 }) });
  if (!r.ok) return "";
  const j = await r.json().catch(() => ({}));
  const s = j && (j.signedURL || j.signedUrl);
  return s ? `${SB_URL()}/storage/v1${s.startsWith("/") ? "" : "/"}${s}` : "";
}
const short = (x) => ({ id: x.id, at: x.at, business: x.business, contact: x.contact, phone: x.phone, leadId: x.leadId || "", cardType: x.card && x.card.type, ...(x.filledBy ? { filledBy: x.filledBy } : {}) });
// v365 — the owner fills the form in the Hub on the client's behalf. Same checks as the website, but the logo is
// optional, nothing is pushed, and the Hub tags its own deal (it holds the deal; a server PATCH here would race it).
router.post("/card-briefs", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    if (req.rawBody && req.rawBody.length > MAX_BODY) return res.status(413).json({ error: "The pictures are too big. Please use smaller ones." });
    const body = req.body || {};
    const by = one(body.filledBy, 60) || "the owner";
    const built = buildBrief(body, _now(), { byOwner: by });
    if (built.error) return res.status(400).json({ error: built.error });
    const { brief, logo, cover } = built;
    if (logo) { const lr = await put(brief.look.logo, logo.buf, logo.type); if (!lr.ok) return res.status(502).json({ error: "Could not save the logo. Please try again." }); }
    if (cover) { const cr = await put(brief.look.cover, cover.buf, cover.type); if (!cr.ok) brief.look.cover = ""; }
    const jr = await put(`${brief.id}.json`, Buffer.from(JSON.stringify(brief)), "application/json");
    if (!jr.ok) return res.status(502).json({ error: "Could not save the answers. Please try again." });
    console.log("card-brief saved by owner", JSON.stringify({ id: brief.id, lead: brief.leadId || null }));
    res.json({ ok: true, id: brief.id, at: brief.at, strategy: briefStrategy(brief) });
  } catch (e) { console.error("card-brief owner save error", e.message); res.status(502).json({ error: "Could not save the card form." }); }
});
router.get("/card-briefs", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    const l = await _fetch(`${SB_URL()}/storage/v1/object/list/backups`, { method: "POST", headers: svc(),
      body: JSON.stringify({ prefix: "card-briefs/", limit: 500, offset: 0, sortBy: { column: "name", order: "desc" } }) });
    if (!l.ok) return res.status(502).json({ error: `Could not list card forms (${l.status}).` });
    const ids = ((await l.json()) || []).map((o) => String((o && o.name) || "").replace(/\.json$/, "")).filter((n) => ID_RE.test(n)).slice(0, 100);
    const out = [];
    for (let i = 0; i < ids.length; i += 10) out.push(...(await Promise.all(ids.slice(i, i + 10).map(readBrief))).filter(Boolean).map(short));
    out.sort((a, b) => (b.at || 0) - (a.at || 0));
    res.json({ ok: true, briefs: out });
  } catch (e) { console.error("card-briefs list error", e.message); res.status(502).json({ error: "Could not load card forms." }); }
});
router.get("/card-briefs/:id", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    const id = String(req.params.id || "");
    if (!ID_RE.test(id)) return res.status(400).json({ error: "Unknown card form." });
    const x = await readBrief(id);
    if (!x) return res.status(404).json({ error: "That card form is gone." });
    const [logoUrl, coverUrl] = await Promise.all([signed(x.look && x.look.logo), signed(x.look && x.look.cover)]);
    res.json({ ok: true, brief: x, logoUrl, coverUrl, strategy: briefStrategy(x) });
  } catch (e) { console.error("card-brief read error", e.message); res.status(502).json({ error: "Could not load that card form." }); }
});

module.exports = router;
Object.assign(module.exports, { buildBrief, briefStrategy, picture, BIZ_TYPES, CARD_TYPES });
