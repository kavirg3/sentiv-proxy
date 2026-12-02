// ============================================================================
// SENTIV BACKEND — BOOMERANG (Digital Rewards loyalty cards)   Hub v266
//
// The Hub's Strategy button: the Hub turns the owner's card strategy into a Boomerang
// template with its own AI call (so the cost lands in Costs), then POSTs it here. This
// server builds it INSIDE the client's own sub-account and writes the result onto the deal.
//
// ENVIRONMENT
//   BOOMERANG_API_KEY     the AGENCY account's key (Boomerang → Settings → Integrations).
//                         Sent as `X-API-Key` to https://api.digitalwallet.cards/api/v2.
//                         The agency's GET /companies also returns each sub-account's own
//                         key; that key is what builds inside the sub-account. No key ever
//                         goes back to the browser or into a log.
//   SUPABASE_URL, SUPABASE_SERVICE_KEY   owner check, lead ownership, result write-back.
//
// Endpoints (owner only, signed in — the global gate in server.js)
//   GET  /api/boomerang/health              public, leaks nothing
//   GET  /api/boomerang/companies           [{id, name}] — the agency's sub-accounts
//   POST /api/boomerang/build               {leadId, companyId, template, summary, logoUrl, coverPng?, requestedAt, templateId?}
//   POST /api/boomerang/activate            {leadId}
//   GET  /api/boomerang/tariffs             the agency's plans, for a new sub-account
//   POST /api/boomerang/subaccounts         {name, userName, userSurname, email, phone, tariffId, tariffPeriod}
//                                           creates a client sub-account. The password is random,
//                                           made here and never returned or logged; the owner gets
//                                           in with the sign-in link below, the client with "forgot password".
//   GET  /api/boomerang/companies/:id/sso   one-hour sign-in link to that sub-account's dashboard
//   GET/POST /api/boomerang/companies/:id/managers, DELETE …/managers/:mid   staff who scan (v362)
//   GET/POST /api/boomerang/automations     the card's automatic pushes + 30-day results (v366; +unclaimed/restart/referral v367)
//   GET /api/boomerang/assist/context, POST /api/boomerang/assist/run   the Ask AI bar (v377) — see the bottom of this file
// ============================================================================
const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const BASE = "https://api.digitalwallet.cards/api/v2";
const key = () => (process.env.BOOMERANG_API_KEY || "").trim();
const SB_URL = () => (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SB_SERVICE = () => process.env.SUPABASE_SERVICE_KEY || "";
const svc = (extra = {}) => ({ apikey: SB_SERVICE(), Authorization: `Bearer ${SB_SERVICE()}`, "Content-Type": "application/json", ...extra });

let _fetch = (...a) => fetch(...a);
router._setFetch = (f) => { _fetch = f; };   // tests

async function bm(path, opts = {}, apiKey = key()) {
  const r = await _fetch(BASE + path, { ...opts, headers: { "X-API-Key": apiKey, Accept: "application/json", "Content-Type": "application/json", ...(opts.headers || {}) } });
  let body = null; try { body = await r.json(); } catch (_) {}
  return { status: r.status, ok: r.ok, body };
}
const bmError = (r, what) => {
  const msg = r && r.body && (r.body.message || r.body.error || (r.body.errors && JSON.stringify(r.body.errors)));
  return `${what}: Boomerang answered ${r ? r.status : "nothing"}${msg ? ` — ${String(msg).slice(0, 300)}` : ""}`;
};

// ---- who may call ----------------------------------------------------------
async function isOwner(uid) {
  if (!uid || !SB_URL() || !SB_SERVICE()) return false;
  const r = await _fetch(`${SB_URL()}/rest/v1/profiles?id=eq.${encodeURIComponent(uid)}&select=role`, { headers: svc() });
  if (!r.ok) return false;
  const rows = await r.json();
  return !!(rows[0] && rows[0].role === "owner");
}
async function loadLead(id) {
  const r = await _fetch(`${SB_URL()}/rest/v1/leads?id=eq.${encodeURIComponent(id)}&select=id,agent_id,data`, { headers: svc() });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows[0] || null;
}
// Owner, and the deal is his own Digital Rewards row (the same rule RLS applies to the Hub).
async function guard(req, res, leadId) {
  if (!key()) { res.status(503).json({ error: "The Boomerang key is not set on the server." }); return null; }
  if (!(await isOwner(req.sentivUser))) { res.status(403).json({ error: "Only the owner can build cards." }); return null; }
  if (!leadId) return {};
  const row = await loadLead(leadId);
  if (!row) { res.status(404).json({ error: "That deal isn't on the server yet — wait a few seconds and try again." }); return null; }
  if (row.agent_id !== req.sentivUser) { res.status(403).json({ error: "You can only build cards on your own deals." }); return null; }
  if (!row.data || row.data.business !== "rewards") { res.status(400).json({ error: "Cards are for Digital Rewards deals only." }); return null; }
  return row;
}

// ---- sub-accounts ------------------------------------------------------------
let _companies = null;   // { list: [{id, name, apiKey}], until }
async function companies(force) {
  if (!force && _companies && _companies.until > Date.now()) return _companies.list;
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const r = await bm(`/companies?itemsPerPage=200&page=${page}`);
    if (!r.ok) throw new Error(bmError(r, "Listing sub-accounts"));
    const rows = (r.body && r.body.data) || [];
    rows.forEach((c) => out.push({ id: c.id, name: c.name || `Sub-account ${c.id}`, apiKey: c.apiKey || null }));
    const total = r.body && r.body.meta && r.body.meta.totalItems;
    if (!rows.length || (total != null && out.length >= total)) break;
  }
  _companies = { list: out, until: Date.now() + 5 * 60e3 };
  return out;
}
// "" / "main" = the agency's own account.
async function keyFor(companyId) {
  if (!companyId || companyId === "main") return key();
  let c = (await companies()).find((x) => String(x.id) === String(companyId));
  if (!c) c = (await companies(true)).find((x) => String(x.id) === String(companyId));
  if (!c) throw Object.assign(new Error("That sub-account wasn't found in your Boomerang agency."), { code: 404 });
  if (!c.apiKey) throw Object.assign(new Error(`${c.name} has no API key. Open the sub-account in Boomerang → Settings → Integrations once, then try again.`), { code: 409 });
  return c.apiKey;
}

// ---- template safety -----------------------------------------------------------
// The template comes from the Hub's AI. Only known settings pass, the SA defaults and POPIA
// consent are forced, and images can only come from the logo link fetched here.
const KEEP = ["name", "type", "customFields", "appearance", "mechanics", "description", "usageDescription", "companyName",
  "localization", "expiry", "welcomeBonuses", "referralProgram", "legal", "issuer", "platforms", "installForm", "cardFace", "usefulLinks", "feedbackLinks"];
const APPEARANCE_COLOURS = ["textColor", "backgroundColor", "activeStampColor", "inactiveStampColor", "stampBackgroundColor", "stampStrokeColor", "stampsAreaBackgroundColor"];
const TYPES = ["stamp", "cashback", "subscription", "coupon", "discount", "certificate", "membership", "reward"];
function cleanTemplate(t, lead) {
  const src = t && typeof t === "object" ? (t.settings && typeof t.settings === "object" ? { ...t.settings, ...t } : t) : {};
  const out = {};
  KEEP.forEach((k) => { if (src[k] !== undefined) out[k] = src[k]; });
  const company = String((lead && lead.company) || out.companyName || "Client").slice(0, 80);
  out.type = TYPES.includes(out.type) ? out.type : "stamp";
  out.name = `${company} Rewards`;
  out.companyName = company;
  if (out.appearance && typeof out.appearance === "object") {
    const a = {};
    Object.entries(out.appearance).forEach(([k, v]) => {
      if (k === "barcodeType" && (v === "qr" || v === "pdf417")) a[k] = v;
      else if (APPEARANCE_COLOURS.includes(k) && typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v.trim())) a[k] = v.trim().toUpperCase();
    });
    out.appearance = a;
  } else out.appearance = {};
  if (!out.appearance.barcodeType) out.appearance.barcodeType = "qr";
  const fields = Array.isArray(out.customFields) ? out.customFields.filter((f) => f && f.name && f.type).map((f) => ({ name: String(f.name).slice(0, 60), type: f.type, required: !!f.required, unique: !!f.unique })) : [];
  if (!fields.some((f) => (f.type === "phone" || f.type === "email") && f.unique)) {
    const ph = fields.find((f) => f.type === "phone");
    if (ph) { ph.unique = true; ph.required = true; } else fields.push({ name: "Phone", type: "phone", required: true, unique: true });
  }
  if (!fields.some((f) => f.type === "FName")) fields.unshift({ name: "First Name", type: "FName", required: true, unique: false });
  out.customFields = fields;
  out.localization = { languageCode: "en", dateFormat: "DD/MM/YYYY", currencyId: 1, decimalSeparator: ",", thousandsSeparator: " ", phoneFormatCountryCode: "za" };
  const consent = `I agree that ${company} may keep my name and number for this loyalty card and send me card updates. I can opt out at any time.`;
  out.legal = { ...(out.legal && typeof out.legal === "object" ? out.legal : {}), privacyPolicy: { visible: true, text: consent, fullText: consent }, consentToProcessing: true };
  return out;
}
const saPhone = (p) => { const d = String(p || "").replace(/\D/g, ""); return d.startsWith("27") ? `+${d}` : d.startsWith("0") && d.length === 10 ? `+27${d.slice(1)}` : d ? `+${d}` : ""; };

async function logoBase64(url) {
  if (!url || !/^https:\/\//i.test(url)) return { note: url ? "Logo skipped: the link must start with https://" : null };
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    const r = await _fetch(url, { signal: ctl.signal, redirect: "follow" });
    clearTimeout(t);
    if (!r.ok) return { note: `Logo skipped: the link answered ${r.status}.` };
    const type = String(r.headers.get("content-type") || "").toLowerCase();
    const buf = Buffer.from(await r.arrayBuffer());
    const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (!isPng) return { note: `Logo skipped: Boomerang needs a PNG and this link is ${type.split(";")[0] || "not a PNG"}.` };
    if (buf.length > 3 * 1024 * 1024) return { note: "Logo skipped: bigger than 3 MB." };
    return { b64: buf.toString("base64") };
  } catch (e) { return { note: "Logo skipped: couldn't download it." }; }
}

// v375 — the Hub turns the client's cover photo into a 1125x432 PNG and sends it here as base64.
function coverBase64(v) {
  if (!v) return {};
  const b64 = String(v).replace(/^data:image\/png;base64,/i, "").trim();
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) return { note: "Cover photo skipped: it didn't come through." };
  const buf = Buffer.from(b64, "base64");
  const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!isPng) return { note: "Cover photo skipped: it must be a PNG." };
  if (buf.length > 3 * 1024 * 1024) return { note: "Cover photo skipped: bigger than 3 MB." };
  return { b64 };
}

// ---- write the result onto the deal (best effort; the Hub saves it too) -----------
async function writeBack(leadId, patch, requestedAt) {
  try {
    const row = await loadLead(leadId);
    if (!row || !row.data) return false;
    const cs = row.data.cardStrategy || {};
    if (requestedAt != null && cs.requestedAt != null && String(cs.requestedAt) !== String(requestedAt)) return false;   // changed meanwhile
    const now = Date.now();
    const next = { ...cs, ...patch };
    delete next.error;
    if (patch.error) next.error = patch.error;
    const data = { ...row.data, cardStrategy: next, updatedAt: now };
    const r = await _fetch(`${SB_URL()}/rest/v1/leads?id=eq.${encodeURIComponent(leadId)}`, { method: "PATCH", headers: svc({ Prefer: "return=minimal" }), body: JSON.stringify({ data, updated_at: new Date(now).toISOString() }) });
    return r.ok;
  } catch (e) { return false; }
}

// ---- routes ---------------------------------------------------------------------------
let _health = null;
router.get("/health", async (_req, res) => {
  if (!key()) return res.json({ ok: false, keyConfigured: false, error: "BOOMERANG_API_KEY is not set on the server." });
  if (_health && _health.until > Date.now()) return res.json(_health.out);
  let out;
  try {
    const list = await companies(true);
    const withKey = list.filter((c) => c.apiKey);
    // Read-only proof that a sub-account's own key opens its templates (nothing is changed).
    let subKeyWorks = null;
    if (withKey.length) { const t = await bm("/templates?itemsPerPage=1", {}, withKey[0].apiKey); subKeyWorks = t.ok; }
    out = { ok: true, keyConfigured: true, subAccounts: list.length, subAccountsWithKey: withKey.length, subKeyWorks };
  } catch (e) { out = { ok: false, keyConfigured: true, error: String(e.message || e).replace(/X-API-Key[^,]*/gi, "") }; }
  _health = { out, until: Date.now() + 60e3 };
  res.json(out);
});

router.get("/companies", async (req, res) => {
  if (!(await guard(req, res))) return;
  try {
    const list = await companies(req.query.fresh === "1");
    res.json({ companies: list.map((c) => ({ id: c.id, name: c.name, ready: !!c.apiKey })).sort((a, b) => a.name.localeCompare(b.name)) });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

router.post("/build", async (req, res) => {
  const b = req.body || {};
  const row = await guard(req, res, b.leadId);
  if (!row) return;
  const lead = row.data;
  const companyId = b.companyId ? String(b.companyId) : "main";
  try {
    const subKey = await keyFor(companyId);
    const tpl = cleanTemplate(b.template, lead);
    if (!tpl.issuer) tpl.issuer = { name: tpl.companyName, email: lead.email || "", phone: saPhone(lead.phone) };
    const notes = [];
    const logo = await logoBase64(String(b.logoUrl || "").trim());
    if (logo.b64) tpl.appearance.logoImageBase64 = logo.b64;
    if (logo.note) notes.push(logo.note);
    const cover = coverBase64(b.coverPng);   // v375 — the client's cover photo becomes the card's top picture
    if (cover.b64) tpl.appearance.backgroundImageBase64 = cover.b64;
    if (cover.note) notes.push(cover.note);

    // Same deal, same sub-account → update its card. Otherwise reuse a card of the same name
    // in that sub-account before ever creating a second one.
    let existing = null;
    const prev = lead.cardStrategy || {};
    const prevId = b.templateId || (String(prev.companyId || "main") === companyId ? prev.templateId : null);
    if (prevId) { const g = await bm(`/templates/${encodeURIComponent(prevId)}`, {}, subKey); if (g.ok && g.body && g.body.data) existing = g.body.data; }
    if (!existing) {
      const l = await bm(`/templates?itemsPerPage=200`, {}, subKey);
      if (l.ok) existing = ((l.body && l.body.data) || []).find((t) => t && t.name === tpl.name) || null;
    }
    let r;
    if (existing) {
      const patch = { ...tpl }; delete patch.customFields;   // a field list sent here would wipe customers' answers
      if (existing.type && existing.type !== tpl.type) { delete patch.type; delete patch.mechanics; notes.push(`Kept the card type (${existing.type}); a new type needs a new card.`); }
      r = await bm(`/templates/${existing.id}`, { method: "PATCH", body: JSON.stringify(patch) }, subKey);
    } else {
      r = await bm(`/templates`, { method: "POST", body: JSON.stringify(tpl) }, subKey);
    }
    if (!r.ok || !r.body || !r.body.data) throw new Error(bmError(r, existing ? "Updating the card" : "Creating the card"));
    const t = r.body.data;
    const company = companyId === "main" ? { id: "main", name: "Main account" } : ((await companies()).find((c) => String(c.id) === companyId) || { name: "" });
    const summary = [String(b.summary || "").trim(), ...notes].filter(Boolean).join("\n").slice(0, 1200);
    const result = { status: "built", templateId: t.id, templateName: t.name, installLink: t.installLink || "", qrLink: t.qrLink || "",
      companyId, companyName: company.name, summary, builtAt: Date.now(), via: "server" };
    await writeBack(row.id, result, b.requestedAt);
    res.json({ ok: true, updated: !!existing, cardStrategy: result });
  } catch (e) {
    const msg = String(e.message || e).slice(0, 400);
    await writeBack(row.id, { status: "error", error: msg }, b.requestedAt);
    res.status(e.code && e.code < 500 ? e.code : 502).json({ error: msg });
  }
});

router.post("/activate", async (req, res) => {
  const b = req.body || {};
  const row = await guard(req, res, b.leadId);
  if (!row) return;
  const cs = row.data.cardStrategy || {};
  if (!cs.templateId) return res.status(400).json({ error: "Build the card first." });
  try {
    const subKey = await keyFor(cs.companyId || "main");
    const r = await bm(`/templates/${encodeURIComponent(cs.templateId)}/activate`, { method: "POST", body: "{}" }, subKey);
    if (!r.ok) throw new Error(bmError(r, "Switching the card on"));
    const result = { status: "live", liveAt: Date.now() };
    await writeBack(row.id, result, null);
    res.json({ ok: true, cardStrategy: { ...cs, ...result } });
  } catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); }
});

router.get("/tariffs", async (req, res) => {
  if (!(await guard(req, res))) return;
  try {
    const r = await bm("/tariffs?itemsPerPage=100");
    if (!r.ok) throw new Error(bmError(r, "Listing your plans"));
    const list = ((r.body && r.body.data) || []).map((t) => ({ id: t.id, name: t.name || `Plan ${t.id}`, currency: t.currency || "", prices: t.prices || {}, limits: t.limits || {} }));
    res.json({ tariffs: list });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

const PERIODS = ["trial", "month", "two_months", "quarter", "six_months", "nine_months", "year"];
const saPhoneIntl = (p) => saPhone(p);
router.post("/subaccounts", async (req, res) => {
  if (!(await guard(req, res))) return;
  const b = req.body || {};
  const clean = (v, n = 80) => String(v == null ? "" : v).trim().slice(0, n);
  const input = { name: clean(b.name), userName: clean(b.userName, 60), userSurname: clean(b.userSurname, 60), email: clean(b.email, 120).toLowerCase(), phone: saPhoneIntl(b.phone) };
  const missing = Object.entries({ "business name": input.name, "first name": input.userName, "surname": input.userSurname, "email": input.email, "phone": input.phone }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return res.status(400).json({ error: `Fill in: ${missing.join(", ")}.` });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.email)) return res.status(400).json({ error: "That email doesn't look right." });
  const tariffId = Number(b.tariffId);
  if (!(tariffId > 0)) return res.status(400).json({ error: "Pick the plan for this client." });
  const tariffPeriod = PERIODS.includes(b.tariffPeriod) ? b.tariffPeriod : "year";
  // Random, never returned, never logged. Boomerang allows 6–20 characters.
  const password = crypto.randomBytes(12).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 14) + "a7";
  try {
    const r = await bm("/companies", { method: "POST", body: JSON.stringify({ ...input, tariffId, tariffPeriod, password, country: "ZA", language: "en" }) });
    if (!r.ok || !r.body || !r.body.data) throw new Error(bmError(r, "Creating the sub-account"));
    const c = r.body.data;
    _companies = null;   // the next list must include it
    _health = null;
    res.json({ ok: true, company: { id: c.id, name: c.name || input.name, ready: !!c.apiKey } });
  } catch (e) { res.status(502).json({ error: String(e.message || e).replace(new RegExp(password, "g"), "•••").slice(0, 400) }); }
});

router.get("/companies/:id/sso", async (req, res) => {
  if (!(await guard(req, res))) return;
  const id = String(req.params.id || "");
  if (!/^\d+$/.test(id)) return res.status(400).json({ error: "Pick a sub-account first." });
  try {
    const r = await bm(`/companies/${id}/sso-link`);
    if (!r.ok || !r.body || !r.body.data || !r.body.data.link) throw new Error(bmError(r, "Getting the sign-in link"));
    res.json({ link: r.body.data.link });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// ---- managers (staff who scan cards) inside a sub-account — Hub v362, 29 Nov 2026 ----------------
//   GET    /api/boomerang/companies/:id/managers          { managers:[{id,fullName,email,phone,isActive,locationId}], locations:[{id,name}] }
//   POST   /api/boomerang/companies/:id/managers          { fullName, email, phone?, locationId? } → Boomerang emails them a sign-in link
//   DELETE /api/boomerang/companies/:id/managers/:mid
// :id is a sub-account id or "main". Built with that sub-account's own key, so it lands in the client's account.
// No password is ever set or seen here: Boomerang makes one and emails it with the link.
const coIdOk = (id) => id === "main" || /^\d+$/.test(id);
const mgrOut = (m) => ({ id: m.id, fullName: m.fullName || "", email: m.email || "", phone: m.phone || "", isActive: m.isActive !== false, locationId: m.locationId || null });
const mgrError = (r, what) => {
  const raw = String((r && r.body && (r.body.message || r.body.error || (r.body.errors && JSON.stringify(r.body.errors)))) || "");
  if (/limit/i.test(raw)) return "This client's plan has no free staff seats. Remove someone, or move them to a plan with more managers.";
  if (/already/i.test(raw)) return "That email or phone already has a login in Boomerang. Use a different email.";
  return bmError(r, what);
};
router.get("/companies/:id/managers", async (req, res) => {
  if (!(await guard(req, res))) return;
  const id = String(req.params.id || "");
  if (!coIdOk(id)) return res.status(400).json({ error: "Pick a sub-account first." });
  try {
    const k = await keyFor(id);
    const [m, l] = await Promise.all([bm("/managers?itemsPerPage=100", {}, k), bm("/locations?itemsPerPage=100", {}, k)]);
    if (!m.ok) throw new Error(bmError(m, "Listing staff"));
    res.json({ managers: ((m.body && m.body.data) || []).map(mgrOut), locations: l.ok ? ((l.body && l.body.data) || []).map((x) => ({ id: x.id, name: x.name || x.address || `Branch ${x.id}` })) : [] });
  } catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); }
});
// v377 — shared with the Ask AI bar (assist/run "staff_add"). Throws with .code on bad input.
function managerInput(b) {
  const fullName = String(b.fullName || "").replace(/[<>\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  const email = String(b.email || "").trim().toLowerCase().slice(0, 120);
  const digits = String(b.phone || "").replace(/\D/g, "");
  const phone = digits ? (digits.startsWith("27") ? digits : digits.startsWith("0") && digits.length === 10 ? `27${digits.slice(1)}` : digits) : "";
  const locationId = Number(b.locationId) > 0 ? Number(b.locationId) : 0;
  if (fullName.length < 2) throw Object.assign(new Error("Enter the person's name."), { code: 400 });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) throw Object.assign(new Error("Enter their email. Boomerang sends their login link there."), { code: 400 });
  if (phone && !/^27\d{9}$/.test(phone)) throw Object.assign(new Error("That phone number doesn't look South African. Leave it empty or use 082 123 4567."), { code: 400 });
  return { fullName, email, isActive: true, sendRegistrationEmail: true, countryCode: "ZA", timezone: "Africa/Johannesburg", dateFormat: "DD/MM/YYYY", language: "en", ...(phone ? { phone } : {}), ...(locationId ? { locationId } : {}) };
}
async function addManager(k, body, coLabel) {
  const r = await bm("/managers", { method: "POST", body: JSON.stringify(body) }, k);
  if (!r.ok || !r.body || !r.body.data) throw new Error(mgrError(r, "Adding the staff member"));
  console.log("boomerang manager added", JSON.stringify({ company: coLabel, manager: r.body.data.id }));
  return mgrOut(r.body.data);
}
router.post("/companies/:id/managers", async (req, res) => {
  if (!(await guard(req, res))) return;
  const id = String(req.params.id || "");
  if (!coIdOk(id)) return res.status(400).json({ error: "Pick a sub-account first." });
  try {
    const body = managerInput(req.body || {});
    const k = await keyFor(id);
    res.json({ ok: true, manager: await addManager(k, body, id) });
  } catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); }
});
router.delete("/companies/:id/managers/:mid", async (req, res) => {
  if (!(await guard(req, res))) return;
  const id = String(req.params.id || ""), mid = String(req.params.mid || "");
  if (!coIdOk(id) || !/^\d+$/.test(mid)) return res.status(400).json({ error: "Unknown staff member." });
  try {
    const k = await keyFor(id);
    const r = await bm(`/managers/${mid}`, { method: "DELETE" }, k);
    if (!r.ok) throw new Error(bmError(r, "Removing the staff member"));
    console.log("boomerang manager removed", JSON.stringify({ company: id, manager: mid }));
    res.json({ ok: true });
  } catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); }
});

// ---- automations (the card's automatic pushes) — Hub v366, 29 Nov 2026 -------------------------
//   GET  /api/boomerang/automations?leadId=…   { items:[{id,on,message,n,sent}], stats:{sent,cameBack,rewards,days}, stampsForReward }
//   POST /api/boomerang/automations            { leadId, id, on?, message?, n? } → the same shape for that one row
// Each Hub row maps to Boomerang's own automatic pushes on the deal's card (lead.cardStrategy.templateId),
// in the client's sub-account with its own key:
//   welcome  custom CardInstalledTrigger        (sent a minute after they add the card)
//   almost   custom StampsAmountReachedTrigger  value = stampsForReward - n   (n stamps away)
//   reward   custom RewardsAmountReachedTrigger value = 1
//   comeback built-in NextVisitReminder         period n days with no visit
//   review   built-in Feedback                  period n hours after a visit (asks them to rate; the card's
//                                               feedback link sends happy customers to Google)
//   birthday built-in Birthday                  message only
//   smart    built-in Rfm* (9)                  all on / all off together
// Custom pushes the Hub made carry the title "Hub · <id>" so we find them again and never make a second.
const AUTO = {
  welcome: { custom: "CardInstalledTrigger", msg: "Welcome to the club! Show this card every visit to collect your stamps." },
  almost: { custom: "StampsAmountReachedTrigger", n: 1, msg: "Nearly there! One more visit and your reward is yours." },
  reward: { custom: "RewardsAmountReachedTrigger", msg: "Your reward is ready! Show your card on your next visit to claim it." },
  comeback: { builtIn: "NextVisitReminder", n: 21, msg: "We miss you! Pop in soon, your card is waiting." },
  review: { builtIn: "Feedback", n: 1, msg: "Thanks for visiting! Tell us how we did, it takes 10 seconds." },
  birthday: { builtIn: "Birthday", msg: "Happy birthday! Pop in and celebrate with us." },
  smart: { rfm: true },
  // v367 — three more, 29 Nov 2026
  //   unclaimed  workflow "Hub · unclaimed · <templateId>": reward earned → wait n days → still unused? → push
  //   restart    custom RewardsUsedAmountReachedTrigger ×3 (values 1, 2, 3): after each of their first 3 rewards
  //   referral   built-in Referral push + the card's referralProgram (n stamps/points for both people)
  unclaimed: { workflow: true, n: 3, msg: "Your reward is still waiting for you! Pop in and claim it before you forget." },
  restart: { customMany: "RewardsUsedAmountReachedTrigger", values: [1, 2, 3], msg: "Enjoy your reward! Your next card has already started, see you soon." },
  referral: { builtIn: "Referral", referral: true, n: 1, msg: "Bring a friend! Share your card and you both get a free stamp when they join. The link is on the back of your card." },
};
const AUTO_IDS = Object.keys(AUTO);
const cleanMsg = (m) => String(m == null ? "" : m).replace(/[<>\u0000-\u0009\u000b-\u001f]/g, " ").replace(/[ \t]+/g, " ").trim().slice(0, 300);
const statsCache = new Map();   // templateId → { until, stats }
async function autoCtx(req, res, leadId) {
  const row = await guard(req, res, leadId);
  if (!row) return null;
  const cs = row.data.cardStrategy || {};
  if (!cs.templateId) { res.status(400).json({ error: "Build the card first (step 3). Automations live on the card." }); return null; }
  try {
    const k = await keyFor(cs.companyId || "main");
    return { row, cs, k, tid: encodeURIComponent(cs.templateId) };
  } catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); return null; }
}
async function autoState(ctx) {
  const [a, t] = await Promise.all([bm(`/templates/${ctx.tid}/autopushes`, {}, ctx.k), bm(`/templates/${ctx.tid}`, {}, ctx.k)]);
  if (!a.ok || !a.body || !a.body.data) throw new Error(bmError(a, "Reading the card's automatic messages"));
  const tpl = (t.ok && t.body && t.body.data) || {};
  const spr = Number(tpl.mechanics && tpl.mechanics.stampsForReward) || 0;
  let workflows = [];
  const w = await bm(`/workflows?itemsPerPage=200`, {}, ctx.k);
  if (w.ok) workflows = ((w.body && w.body.data) || []).filter((x) => x && x.status !== "deleted");
  return { builtIn: a.body.data.builtIn || [], custom: a.body.data.custom || [], spr, tpl, workflows, wfOk: w.ok, tid: ctx.tid };
}
const wfName = (st) => `Hub · unclaimed · ${decodeURIComponent(st.tid)}`;
const findWf = (st) => st.workflows.find((x) => x.name === wfName(st)) || null;
const refUnit = (st) => (st.tpl && st.tpl.type && st.tpl.type !== "stamp" ? "points" : "stamps");
function wfDefinition(tid, days, message) {
  return {
    startTransitionRefId: "wait",
    event: { trigger: "rewardsAmountReached", parameters: { templateId: Number(decodeURIComponent(tid)), threshold: 1 } },
    transitions: [
      { refId: "wait", action: "delay", parameters: { delayMinutes: days * 1440 }, next: "check" },
      { refId: "check", action: "condition", conditions: [[{ filterName: "NumberRewardsUnused", operator: "gt", value: "0" }]], trueNext: "push" },
      { refId: "push", action: "sendPush", parameters: { message } },
    ],
  };
}
const findCustom = (st, id) => st.custom.find((c) => c.title === `Hub · ${id}`) || null;
function autoRow(st, id, sentBy) {
  const d = AUTO[id];
  let on = false, message = d.msg || "", n = d.n == null ? null : d.n, extra = {};
  if (d.workflow) {
    const wf = findWf(st);
    if (wf) {
      on = wf.status === "active";
      const tr = (wf.definition && wf.definition.transitions) || [];
      const push = tr.find((x) => x.action === "sendPush"), wait = tr.find((x) => x.action === "delay");
      if (push && push.parameters && push.parameters.message) message = push.parameters.message;
      if (wait && wait.parameters && Number(wait.parameters.delayMinutes)) n = Math.max(1, Math.round(Number(wait.parameters.delayMinutes) / 1440));
    }
  } else if (d.customMany) {
    const c = st.custom.find((x) => x.title === `Hub · ${id} · ${d.values[0]}`);
    if (c) { on = !!c.enabled; message = c.message || message; }
  } else if (d.referral) {
    const b = st.builtIn.find((x) => x.type === d.builtIn);
    const rp = (st.tpl && st.tpl.referralProgram) || {};
    on = !!(b && b.isActive && rp.enabled);
    if (b && b.message) message = b.message;
    const unit = refUnit(st);
    n = Number(rp.referrer && rp.referrer[unit]) || d.n;
    extra = { unit };
  } else if (d.rfm) {
    const rfm = st.builtIn.filter((b) => /^Rfm/.test(b.type));
    on = rfm.length > 0 && rfm.some((b) => b.isActive); message = ""; extra = { count: rfm.length };
  } else if (d.builtIn) {
    const b = st.builtIn.find((x) => x.type === d.builtIn);
    if (b) { on = !!b.isActive; message = b.message || message; if (n != null) n = Number(b.period) || n; }
  } else {
    const c = findCustom(st, id);
    if (c) { on = !!c.enabled; message = c.message || message; if (id === "almost" && st.spr) n = Math.max(1, st.spr - (Number(c.value) || st.spr - 1)); }
  }
  return { id, on, message, n, sent: message && sentBy ? (sentBy.get(message) || 0) : 0, ...extra };
}
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
// Last 30 days: pushes sent automatically, customers who got one and then earned a stamp, rewards claimed.
async function autoStats(ctx) {
  const hit = statsCache.get(ctx.tid);
  if (hit && hit.until > Date.now()) return hit.stats;
  const since = Date.now() - 30 * 864e5;
  const pushes = [];
  for (let page = 1; page <= 5; page++) {
    const r = await bm(`/pushes?templateId=${ctx.tid}&startDate=${ymd(since)}&itemsPerPage=1000&page=${page}`, {}, ctx.k);
    if (!r.ok) break;
    const rows = (r.body && r.body.data) || [];
    pushes.push(...rows);
    if (rows.length < 1000) break;
  }
  const auto = pushes.filter((p) => p && p.type === "auto");
  const sentBy = new Map();
  let sent = 0;
  const firstTo = new Map();   // cardId → earliest auto push time
  auto.forEach((p) => {
    const n = Number(p.deliveredAmount) || 0; sent += n;
    sentBy.set(p.message, (sentBy.get(p.message) || 0) + n);
    const at = Date.parse(p.scheduledAt || p.createdAt);
    if (p.cardId && at && (!firstTo.has(p.cardId) || at < firstTo.get(p.cardId))) firstTo.set(p.cardId, at);
  });
  let cameBack = 0;
  if (firstTo.size) {
    for (let page = 1; page <= 10; page++) {
      const r = await bm(`/cards?templateId=${ctx.tid}&itemsPerPage=1000&page=${page}`, {}, ctx.k);
      if (!r.ok) break;
      const rows = (r.body && r.body.data) || [];
      rows.forEach((c) => { const at = firstTo.get(c.id); const last = Date.parse(c.lastStampEarnedAt || ""); if (at && last && last > at && at <= Date.now()) cameBack++; });
      if (rows.length < 1000) break;
    }
  }
  let rewards = 0;
  const rw = await bm(`/templates/${ctx.tid}/statistics/rewards?startDate=${ymd(since)}&endDate=${ymd(Date.now())}`, {}, ctx.k);
  if (rw.ok) ((rw.body && rw.body.data) || []).forEach((x) => { rewards += Number(x.redeemed) || 0; });
  const stats = { sent, cameBack, rewards, days: 30, sentBy };
  statsCache.set(ctx.tid, { until: Date.now() + 10 * 60e3, stats });
  return stats;
}
router.get("/automations", async (req, res) => {
  const ctx = await autoCtx(req, res, String(req.query.leadId || ""));
  if (!ctx) return;
  try {
    const st = await autoState(ctx);
    let stats = null;
    try { stats = await autoStats(ctx); } catch (_) { /* the rows still work without numbers */ }
    res.json({ items: AUTO_IDS.map((id) => autoRow(st, id, stats && stats.sentBy)), stats: stats && { sent: stats.sent, cameBack: stats.cameBack, rewards: stats.rewards, days: stats.days }, stampsForReward: st.spr });
  } catch (e) { res.status(502).json({ error: String(e.message || e).slice(0, 400) }); }
});
// v377 — the switch logic is shared with the Ask AI bar (assist/run "automation").
const httpErr = (msg, code) => Object.assign(new Error(msg), { code });
async function setAutomation(ctx, b) {
  const id = String(b.id || "");
  if (!AUTO[id]) throw httpErr("Unknown automation.", 400);
  const d = AUTO[id];
  {
    const st = await autoState(ctx);
    const prev = autoRow(st, id, null);
    const on = typeof b.on === "boolean" ? b.on : prev.on;
    const message = b.message !== undefined ? cleanMsg(b.message) : prev.message;
    let n = b.n !== undefined ? Math.round(Number(b.n)) : prev.n;
    if (on && !d.rfm && !message) throw httpErr("Write the message first.", 400);
    if (d.n != null) {
      const max = id === "comeback" ? 365 : id === "review" ? 72 : id === "unclaimed" ? 60 : id === "referral" ? 10 : Math.max(1, st.spr - 1);
      if (!(n >= 1 && n <= max)) throw httpErr(id === "comeback" ? "Pick between 1 and 365 days." : id === "review" ? "Pick between 1 and 72 hours." : id === "unclaimed" ? "Pick between 1 and 60 days." : id === "referral" ? "Pick between 1 and 10." : `Pick between 1 and ${max} stamps.`, 400);
    }
    const planMsg = (r, what) => {
      const raw = String((r.body && (r.body.message || r.body.error || (r.body.errors && JSON.stringify(r.body.errors)))) || "");
      if (on && /tariff|plan|upgrade|not available|permission/i.test(raw)) return Object.assign(new Error(`This client's Boomerang plan doesn't include ${what}. Move them to a plan that has it (Business).`), { code: 409 });
      return new Error(bmError(r, "Saving the automatic message"));
    };
    if (d.workflow) {
      if (!st.wfOk) throw new Error("Couldn't read this client's Boomerang workflows. Try again in a minute.");
      const wf = findWf(st);
      const body = { name: wfName(st), definition: wfDefinition(ctx.tid, n, message || d.msg) };
      let r;
      if (wf) {
        r = await bm(`/workflows/${encodeURIComponent(wf.id)}`, { method: "PUT", body: JSON.stringify({ ...body, activate: on }) }, ctx.k);
        if (r.ok && !on && wf.status === "active") r = await bm(`/workflows/${encodeURIComponent(wf.id)}/pause`, { method: "POST", body: "{}" }, ctx.k);
      } else r = on ? await bm(`/workflows`, { method: "POST", body: JSON.stringify({ ...body, activate: true }) }, ctx.k) : { ok: true };
      if (!r.ok) throw planMsg(r, "workflows");
    } else if (d.customMany) {
      for (const v of d.values) {
        const c = st.custom.find((x) => x.title === `Hub · ${id} · ${v}`);
        const body = { message: message || d.msg, enabled: on, timeUnit: 1, delay: 1, value: v };
        const r = c ? await bm(`/templates/${ctx.tid}/custom-autopushes/${c.id}`, { method: "PATCH", body: JSON.stringify(body) }, ctx.k)
          : on ? await bm(`/templates/${ctx.tid}/custom-autopushes`, { method: "POST", body: JSON.stringify({ ...body, title: `Hub · ${id} · ${v}`, triggerClass: d.customMany }) }, ctx.k)
            : { ok: true };
        if (!r.ok) throw planMsg(r, "custom automatic messages");
      }
    } else if (d.referral) {
      const unit = refUnit(st);
      const gift = { stamps: unit === "stamps" ? n : 0, points: unit === "points" ? n : 0 };
      const t = await bm(`/templates/${ctx.tid}`, { method: "PATCH", body: JSON.stringify({ name: st.tpl.name, type: st.tpl.type, referralProgram: { enabled: on, referrer: gift, referral: gift } }) }, ctx.k);
      if (!t.ok) throw new Error(bmError(t, "Saving the bring-a-friend gift on the card"));
      const r = await bm(`/templates/${ctx.tid}/autopushes/${d.builtIn}`, { method: "PATCH", body: JSON.stringify({ isActive: on, ...(message ? { message } : {}) }) }, ctx.k);
      if (!r.ok) throw new Error(bmError(r, "Saving the automatic message"));
    } else if (d.rfm) {
      for (const x of st.builtIn.filter((x) => /^Rfm/.test(x.type))) {
        const r = await bm(`/templates/${ctx.tid}/autopushes/${x.type}`, { method: "PATCH", body: JSON.stringify({ isActive: on }) }, ctx.k);
        if (!r.ok) throw new Error(bmError(r, "Saving the smart nudges"));
      }
    } else if (d.builtIn) {
      const body = { isActive: on, ...(message ? { message } : {}), ...(d.n != null ? { period: n } : {}) };
      const r = await bm(`/templates/${ctx.tid}/autopushes/${d.builtIn}`, { method: "PATCH", body: JSON.stringify(body) }, ctx.k);
      if (!r.ok) throw new Error(bmError(r, "Saving the automatic message"));
    } else {
      if (id === "almost" && !st.spr) throw httpErr("This card has no stamp count, so 'almost there' can't work on it.", 400);
      const value = id === "almost" ? st.spr - n : id === "reward" ? 1 : 0;
      const c = findCustom(st, id);
      const body = { message: message || d.msg, enabled: on, timeUnit: 1, delay: 1, value };
      const r = c ? await bm(`/templates/${ctx.tid}/custom-autopushes/${c.id}`, { method: "PATCH", body: JSON.stringify(body) }, ctx.k)
        : on ? await bm(`/templates/${ctx.tid}/custom-autopushes`, { method: "POST", body: JSON.stringify({ ...body, title: `Hub · ${id}`, triggerClass: d.custom }) }, ctx.k)
          : { ok: true };
      if (!r.ok) {
        const raw = String((r.body && (r.body.message || r.body.error || (r.body.errors && JSON.stringify(r.body.errors)))) || "");
        if (on && /tariff|plan|upgrade|not available|permission/i.test(raw)) throw Object.assign(new Error("This client's Boomerang plan doesn't include custom automatic messages. Move them to a plan that has them (Business), or use Come back, Review and Birthday, which every plan has."), { code: 409 });
        throw new Error(bmError(r, "Saving the automatic message"));
      }
    }
    console.log("boomerang automation", JSON.stringify({ lead: ctx.row.id, template: ctx.cs.templateId, id, on }));
    const after = await autoState(ctx);
    const hit = statsCache.get(ctx.tid);
    return autoRow(after, id, hit && hit.stats.sentBy);
  }
}
router.post("/automations", async (req, res) => {
  const b = req.body || {};
  if (!AUTO[String(b.id || "")]) return res.status(400).json({ error: "Unknown automation." });
  const ctx = await autoCtx(req, res, b.leadId);
  if (!ctx) return;
  try { res.json({ ok: true, item: await setAutomation(ctx, b) }); }
  catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); }
});

// ---- Ask AI bar — Hub v377, 1 Dec 2026 ---------------------------------------------------------
// The owner types or says what he needs for this client's card. The Hub's own AI call (so the cost
// lands in Costs) turns it into a short plan of steps; nothing runs until he taps Approve. Then each
// step comes here ONE at a time and only these actions exist — anything else is refused:
//   GET  /api/boomerang/assist/context?leadId=…    the card's facts, members, automations, staff, 30-day numbers
//   POST /api/boomerang/assist/run {leadId, action, args}
//     push_all     {message, at?}             push to every member of the card (at = ISO time to schedule)
//     push_one     {who, message}             push to one member (who = card number, phone or name)
//     stamps       {who, n, note?}            n = 1..20 to add, -1..-20 to take off
//     find         {who}                      read only: that member's card
//     card_update  {description?, howToUse?, stampsForReward?, rewardName?, rewardText?, colours?, links?, welcomeStamps?, birthdayStamps?}
//     automation   {id, on?, message?, n?}    the same switches as step 5
//     staff_add    {fullName, email, phone?}  Boomerang emails them a login link
//     api          {method, path, query?, body?}   (Hub v383) ANY Boomerang v2 call inside THIS client's
//                  sub-account (its own key, so nothing else is reachable). Agency-level paths (companies,
//                  tariffs, white label, agency profile, marketplace, webhooks, integrations) are refused, and
//                  so is deleting the client's own card. Keys/secrets are stripped from what comes back.
//     api_docs     {method?, path}            (Hub v383) read only: that endpoint's fields from Boomerang's own spec
// Same rules as everything here: owner, his own Rewards deal, built card, the sub-account's own key.
const ASSIST_ACTIONS = ["push_all", "push_one", "stamps", "find", "card_update", "automation", "staff_add", "api", "api_docs"];
const digits = (v) => String(v == null ? "" : v).replace(/\D/g, "");
const za9 = (v) => { const d = digits(v); return d.length >= 9 ? d.slice(-9) : ""; };   // last 9 digits: 082… / 27 82… / +27 82… all match
const memberOut = (c) => {
  const cu = c.customer || {}, b = c.balance || {};
  return { id: c.id, card: c.id, name: [cu.firstName, cu.surname].filter(Boolean).join(" ").trim() || "(no name)", phone: cu.phone || "", email: cu.email || "",
    stamps: b.numberStampsTotal != null ? Number(b.numberStampsTotal) : null, toReward: b.stampsBeforeReward != null ? Number(b.stampsBeforeReward) : null,
    rewardsWaiting: Number(b.numberRewardsUnused) || 0, points: b.bonusBalance != null ? Number(b.bonusBalance) : null, joined: c.createdAt || null };
};
async function allCards(ctx, max = 3) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const r = await bm(`/cards?templateId=${ctx.tid}&itemsPerPage=1000&page=${page}`, {}, ctx.k);
    if (!r.ok) { if (page === 1) throw new Error(bmError(r, "Reading the card's members")); break; }
    const rows = (r.body && r.body.data) || [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}
// One member by card number (Boomerang serial, e.g. 430556-818-972), phone (any SA format) or name —
// or a mix, e.g. "Kavir 430556-818-972". Card number wins, then phone, then name. Two or more names
// match → ask which one. (Hub v380: a card number used to be read as a phone number and found nobody.)
async function findMember(ctx, who) {
  const w = String(who || "").trim();
  if (!w) throw httpErr("Say whose card: their card number, phone number or name.", 400);
  const cards = await allCards(ctx);
  const runs = (w.match(/\d[\d\s-]*\d/g) || []).map(digits).filter((d) => d.length >= 6);
  const all = digits(w);
  const serials = [...new Set([...runs, ...(all.length >= 6 ? [all] : [])])];
  let hits = serials.length ? cards.filter((c) => serials.includes(digits(c.id))) : [];
  if (!hits.length) {
    const phs = [...new Set(serials.map(za9).filter(Boolean))];
    if (phs.length) hits = cards.filter((c) => phs.includes(za9(c.customer && c.customer.phone)));
  }
  const q = w.replace(/[\d+()-]+/g, " ").replace(/[,;:#.]/g, " ").toLowerCase()
    .replace(/\b(card|cards|number|num|no|nr|phone|cell|tel|serial|on|with|the)\b/g, " ").replace(/\s+/g, " ").trim();
  if (!hits.length && q.length >= 2) {
    const nameOf = (c) => [c.customer && c.customer.firstName, c.customer && c.customer.surname].filter(Boolean).join(" ").toLowerCase();
    hits = cards.filter((c) => nameOf(c) === q);
    if (!hits.length) hits = cards.filter((c) => nameOf(c).includes(q) || String((c.customer && c.customer.email) || "").toLowerCase() === q);
  }
  if (!hits.length) throw httpErr(`No member found for "${w.slice(0, 60)}" on this card.`, 404);
  if (hits.length > 1) throw httpErr(`${hits.length} members match "${w.slice(0, 60)}": ${hits.slice(0, 5).map((c) => memberOut(c).name).join(", ")}. Use their card number or phone number.`, 409);
  return hits[0];
}
const cleanHex = (v) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim().toUpperCase() : null);
const cleanUrl = (v) => { const u = String(v || "").trim(); return /^https:\/\/[^\s<>"]{3,300}$/i.test(u) ? u : null; };
const cleanText = (v, n) => String(v == null ? "" : v).replace(/[<>\u0000-\u0009\u000b-\u001f]/g, " ").replace(/[ \t]+/g, " ").trim().slice(0, n);
// The card change as a PARTIAL template patch (Boomerang keeps omitted keys). Mechanics and bonuses are
// merged onto what the card has now, so changing the reward name never drops the stamp count.
function cardPatch(tpl, a) {
  const patch = { name: tpl.name, type: tpl.type }, did = [];
  if (a.description != null) { patch.description = cleanText(a.description, 500); did.push("description"); }
  if (a.howToUse != null) { patch.usageDescription = cleanText(a.howToUse, 500); did.push("how to use"); }
  const mech = tpl.mechanics && typeof tpl.mechanics === "object" ? JSON.parse(JSON.stringify(tpl.mechanics)) : {};
  let mechChanged = false;
  if (a.stampsForReward != null) {
    if (tpl.type !== "stamp") throw httpErr("Only stamp cards have a stamp count.", 400);
    const n = Math.round(Number(a.stampsForReward));
    if (!(n >= 2 && n <= 30)) throw httpErr("Stamps for the reward must be between 2 and 30.", 400);
    mech.stampsForReward = n; mechChanged = true; did.push(`${n} stamps for the reward`);
    if (mech.reward && typeof mech.reward === "object") mech.reward.stamps = String(n);
  }
  if (a.rewardName != null || a.rewardText != null) {
    if (tpl.type !== "stamp") throw httpErr("Changing the reward here works on stamp cards. Change it in Boomerang for this card type.", 400);
    const r0 = mech.reward && typeof mech.reward === "object" ? mech.reward : {};
    const name = a.rewardName != null ? cleanText(a.rewardName, 60) : r0.name;
    if (!name) throw httpErr("Say what the reward is.", 400);
    mech.reward = { ...r0, name, description: a.rewardText != null ? cleanText(a.rewardText, 200) : r0.description || name,
      newStampText: r0.newStampText && /\{#\}/.test(r0.newStampText) ? r0.newStampText : "You got a stamp! {#} more to your reward.",
      newRewardText: r0.newRewardText || `Your reward is ready: ${name}!`, stamps: String(mech.stampsForReward || r0.stamps || 10) };
    delete mech.reward.id;
    mechChanged = true; did.push(`reward: ${name}`);
  }
  if (mechChanged) patch.mechanics = mech;
  if (a.colours && typeof a.colours === "object") {
    const ap = {};
    APPEARANCE_COLOURS.forEach((k) => { const v = cleanHex(a.colours[k]); if (v) ap[k] = v; });
    if (Object.keys(ap).length) { patch.appearance = ap; did.push("colours"); }
  }
  // Links on the back of the card: the card's own links are sent back as they are (a list replaces them),
  // a link with the same label is updated, new ones go at the end. Web links only.
  if (Array.isArray(a.links)) {
    const add = a.links.slice(0, 5).map((l) => ({ label: cleanText(l && (l.label || l.title), 40), value: cleanUrl(l && (l.url || l.value)) })).filter((l) => l.label && l.value);
    if (add.length) {
      const have = Array.isArray(tpl.usefulLinks) ? tpl.usefulLinks : [];
      if (have.some((l) => !l || !l.type || l.type === "none")) throw httpErr("This card has an old-style link Boomerang won't take back. Add the link in Boomerang instead.", 409);
      const list = have.map((l) => ({ ...(l.id != null ? { id: l.id } : {}), type: l.type, label: l.label || "", value: l.value || "" }));
      add.forEach((l) => { const i = list.findIndex((x) => x.label.toLowerCase() === l.label.toLowerCase()); if (i >= 0) list[i] = { ...list[i], type: "url", value: l.value }; else list.push({ type: "url", label: l.label, value: l.value }); });
      patch.usefulLinks = list.slice(0, 10); did.push(`link${add.length === 1 ? "" : "s"}: ${add.map((l) => l.label).join(", ")}`);
    }
  }
  const wb0 = tpl.welcomeBonuses && typeof tpl.welcomeBonuses === "object" ? tpl.welcomeBonuses : {};
  const unit = tpl.type === "stamp" ? "stamps" : "points";
  const bonus = (v, what) => { const n = Math.round(Number(v)); if (!(n >= 0 && n <= 20)) throw httpErr(`The ${what} gift must be 0 to 20.`, 400); return { stamps: unit === "stamps" ? n : 0, points: unit === "points" ? n : 0 }; };
  if (a.welcomeStamps != null || a.birthdayStamps != null) {
    const wb = { ...wb0, trigger: wb0.trigger || "cardIssue" };
    if (a.welcomeStamps != null) { wb.initial = bonus(a.welcomeStamps, "welcome"); did.push(`welcome gift ${a.welcomeStamps}`); }
    if (a.birthdayStamps != null) { wb.birthday = bonus(a.birthdayStamps, "birthday"); did.push(`birthday gift ${a.birthdayStamps}`); }
    patch.welcomeBonuses = wb;
  }
  if (!did.length) throw httpErr("Nothing to change on the card.", 400);
  return { patch, did };
}

// ---- Ask AI: the whole Boomerang API (Hub v383, 2 Dec 2026) ----------------------------------------
// Kavir expected Ask AI to run Boomerang for him ("change the daily stamp limit" was refused). The 7
// shortcuts above stay; "api" opens every endpoint of the client's sub-account. Safety: the sub-account's
// own key (one client only), a short block list, path shape checked, secrets stripped, Approve in the Hub
// for anything that isn't a GET.
const API_METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"];
const API_BLOCK = [/^\/companies(\/|$)/, /^\/tariffs(\/|$)/, /^\/white-label(\/|$)/, /^\/profile\/agency(\/|$)/, /^\/marketplace(\/|$)/, /^\/webhooks(\/|$)/];
function apiPath(ctx, method, rawPath, query) {
  let p = String(rawPath || "").trim();
  if (/^[a-z]+:\/\//i.test(p)) { if (!/^https:\/\/api\.digitalwallet\.cards\//i.test(p)) throw httpErr("That isn't a Boomerang API path.", 400); p = p.replace(/^https:\/\/[^/]+/i, ""); }
  p = p.replace(/^\/?api\/v2(?=\/)/, "");
  if (!p.startsWith("/")) p = "/" + p;
  let qs = "";
  const qi = p.indexOf("?"); if (qi >= 0) { qs = p.slice(qi + 1); p = p.slice(0, qi); }
  p = p.replace(/\{(templateId|template_id|tid)\}/gi, String(ctx.tid)).replace(/\/+$/, "") || "/";
  if (!/^\/[A-Za-z0-9/_.-]*$/.test(p) || /\.\./.test(p) || p.length > 200) throw httpErr("That isn't a Boomerang API path.", 400);
  if (API_BLOCK.some((re) => re.test(p))) throw httpErr("That part of Boomerang is the agency's own account (sub-accounts, plans, white label, webhooks). Do it in Boomerang.", 403);
  if (/^\/external-services(\/|$)/.test(p) && method !== "GET") throw httpErr("Connecting outside services is done in Boomerang.", 403);
  if (method === "DELETE" && p === `/templates/${ctx.tid}`) throw httpErr("Deleting the client's whole card is done in Boomerang, not here.", 403);
  const params = new URLSearchParams(qs);
  if (query && typeof query === "object") Object.entries(query).slice(0, 20).forEach(([k, v]) => { if (v != null && v !== "") params.set(String(k).slice(0, 60), String(v).slice(0, 200)); });
  const q = params.toString();
  return p + (q ? `?${q}` : "");
}
const SECRET_KEY = /api[-_]?key|secret|password|token|signature/i;
function scrub(v, depth = 0) {
  if (depth > 12) return null;
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  if (v && typeof v === "object") { const o = {}; Object.entries(v).forEach(([k, x]) => { if (!SECRET_KEY.test(k)) o[k] = scrub(x, depth + 1); }); return o; }
  if (typeof v === "string" && v.length > 400 && /^[A-Za-z0-9+/=]+$/.test(v.slice(0, 400))) return `[${v.length} chars of image data]`;
  return v;
}
// Boomerang's own OpenAPI spec (public). Read once, kept 12 hours.
let _spec = null;
async function apiSpec() {
  if (_spec && _spec.until > Date.now()) return _spec.doc;
  const r = await _fetch(`${BASE}/docs/json`, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`Boomerang's API docs answered ${r.status}.`);
  const doc = await r.json();
  _spec = { doc, until: Date.now() + 12 * 3600e3 };
  return doc;
}
function specDeref(doc, node, depth = 0, seen = new Set()) {
  if (!node || typeof node !== "object" || depth > 7) return node;
  if (node.$ref) {
    if (seen.has(node.$ref)) return { ref: node.$ref.split("/").pop() };
    const t = node.$ref.replace(/^#\//, "").split("/").reduce((o, k) => (o ? o[k] : null), doc);
    return specDeref(doc, t, depth + 1, new Set([...seen, node.$ref]));
  }
  if (Array.isArray(node)) return node.map((x) => specDeref(doc, x, depth + 1, seen));
  const o = {};
  Object.entries(node).forEach(([k, v]) => { if (k !== "example" && k !== "examples" && k !== "xml") o[k] = specDeref(doc, v, depth + 1, seen); });
  return o;
}
// A dereferenced schema as a short shape: {field: "type — note"}, arrays as [shape]. Fits big bodies (the
// template PATCH) into what the AI reads.
function shape(n, depth = 0) {
  if (!n || typeof n !== "object") return "any";
  if (depth > 6) return "object";
  if (n.ref) return n.ref;
  if (Array.isArray(n.allOf)) { const o = {}; n.allOf.forEach((x) => { const sh = shape(x, depth); if (sh && typeof sh === "object" && !Array.isArray(sh)) Object.assign(o, sh); }); return o; }
  const alt = n.oneOf || n.anyOf;
  if (Array.isArray(alt)) { const xs = alt.filter((x) => x && x.type !== "null").slice(0, 3).map((x) => shape(x, depth)); return xs.length === 1 ? xs[0] : { oneOf: xs }; }
  const t = Array.isArray(n.type) ? n.type.filter((x) => x !== "null")[0] : n.type;
  if (t === "array" || n.items) return [shape(n.items, depth + 1)];
  if (t === "object" || n.properties) {
    const o = {}, req = new Set(n.required || []);
    Object.entries(n.properties || {}).forEach(([k, v]) => { o[req.has(k) ? k + "*" : k] = shape(v, depth + 1); });
    return Object.keys(o).length ? o : "object";
  }
  const note = String(n.description || "").replace(/\s+/g, " ").trim().slice(0, 90);
  return `${n.enum ? n.enum.slice(0, 12).join("|") : t || "any"}${note ? ` — ${note}` : ""}`;
}
async function apiDocs(method, rawPath) {
  const doc = await apiSpec();
  const want = String(rawPath || "").trim().replace(/^\/?api\/v2(?=\/)/, "").split("?")[0].replace(/\/+$/, "");
  const segs = want.split("/").filter(Boolean);
  const m = method ? String(method).toLowerCase() : "";
  const hits = [];
  Object.entries(doc.paths || {}).forEach(([p, ops]) => {
    const ps = p.replace(/^\/api\/v2/, "").split("/").filter(Boolean);
    if (ps.length !== segs.length || !ps.every((s, i) => /^\{.+\}$/.test(s) || /^\{.+\}$/.test(segs[i]) || s === segs[i])) return;
    Object.entries(ops).forEach(([meth, op]) => { if (API_METHODS.includes(meth.toUpperCase()) && (!m || m === meth)) hits.push({ method: meth.toUpperCase(), path: p.replace(/^\/api\/v2/, ""), op }); });
  });
  if (!hits.length) throw httpErr(`Boomerang's API has no ${method ? method.toUpperCase() + " " : ""}${want || "(no path)"}.`, 404);
  const out = hits.slice(0, 3).map(({ method: mm, path, op }) => {
    const body = op.requestBody && op.requestBody.content && (op.requestBody.content["application/json"] || Object.values(op.requestBody.content)[0]);
    return { method: mm, path, summary: op.summary || "", about: String(op.description || "").slice(0, 1200),
      params: (op.parameters || []).map((x) => specDeref(doc, x)).map((x) => ({ name: x.name, in: x.in, required: !!x.required, about: String(x.description || "").slice(0, 160), type: x.schema && (x.schema.type || x.schema.enum) })),
      body: body && body.schema ? shape(specDeref(doc, body.schema)) : null };
  });
  const txt = JSON.stringify(out);
  return txt.length > 12000 ? txt.slice(0, 12000) + "…(cut)" : txt;
}
// Only what the AI needs, never keys or customer lists.
async function assistContext(ctx) {
  const t = await bm(`/templates/${ctx.tid}`, {}, ctx.k);
  if (!t.ok || !t.body || !t.body.data) throw new Error(bmError(t, "Reading the card"));
  const tpl = t.body.data, m = tpl.mechanics || {}, rw = m.reward || {};
  const card = { templateId: tpl.id != null ? tpl.id : Number(decodeURIComponent(ctx.tid)), name: tpl.name, type: tpl.type, status: tpl.status || null, isActive: tpl.isActive != null ? !!tpl.isActive : null,
    scannerLimits: m.scanner ? { stampAccrualLimitPerDay: m.scanner.stampAccrualLimitPerDay ?? null, usageLimitPerDay: m.scanner.usageLimitPerDay ?? null, requirePurchaseSum: m.scanner.requirePurchaseSum ?? null } : null,
    accrual: m.accrual || null, stampsForReward: m.stampsForReward || null,
    reward: rw.name ? { name: rw.name, text: rw.description || "" } : null, description: tpl.description || "", howToUse: tpl.usageDescription || "",
    colours: Object.fromEntries(APPEARANCE_COLOURS.map((k) => [k, (tpl.appearance || {})[k]]).filter(([, v]) => v)),
    links: (tpl.usefulLinks || []).map((l) => ({ type: l.type, label: l.label || "", value: l.value || "" })).filter((l) => l.value),
    welcomeGift: tpl.welcomeBonuses && tpl.welcomeBonuses.initial || null, birthdayGift: tpl.welcomeBonuses && tpl.welcomeBonuses.birthday || null,
    referral: tpl.referralProgram ? { on: !!tpl.referralProgram.enabled } : null };
  const [cards, st, mg] = await Promise.all([
    allCards(ctx).catch(() => null),
    autoState(ctx).catch(() => null),
    bm("/managers?itemsPerPage=100", {}, ctx.k).catch(() => null),
  ]);
  let stats = null; try { stats = await autoStats(ctx); } catch (_) { /* fine */ }
  const now = Date.now(), m0 = new Date(new Date(now + 2 * 3600e3).toISOString().slice(0, 7) + "-01T00:00:00+02:00").getTime();
  const members = cards ? {
    total: cards.length,
    joinedThisMonth: cards.filter((c) => Date.parse(c.createdAt || "") >= m0).length,
    rewardsWaiting: cards.reduce((s, c) => s + (Number(c.balance && c.balance.numberRewardsUnused) || 0), 0),
    oneAway: cards.filter((c) => Number(c.balance && c.balance.stampsBeforeReward) === 1).length,
    quiet30: cards.filter((c) => { const l = Date.parse(c.lastStampEarnedAt || c.createdAt || ""); return l && now - l > 30 * 864e5; }).length,
  } : null;
  return { card, members,
    automations: st ? AUTO_IDS.map((id) => { const r = autoRow(st, id, stats && stats.sentBy); return { id, on: !!r.on, message: r.message || "", n: r.n }; }) : null,
    staff: mg && mg.ok ? ((mg.body && mg.body.data) || []).map((x) => ({ name: x.fullName || "", email: x.email || "", active: x.isActive !== false })) : null,
    last30: stats ? { autoPushesSent: stats.sent, cameBack: stats.cameBack, rewardsClaimed: stats.rewards } : null,
    installLink: ctx.cs.installLink || "", companyName: ctx.cs.companyName || "" };
}
router.get("/assist/context", async (req, res) => {
  const ctx = await autoCtx(req, res, String(req.query.leadId || ""));
  if (!ctx) return;
  try { res.json(await assistContext(ctx)); }
  catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); }
});
router.post("/assist/run", async (req, res) => {
  const b = req.body || {};
  const action = String(b.action || ""), a = b.args && typeof b.args === "object" ? b.args : {};
  if (!ASSIST_ACTIONS.includes(action)) return res.status(400).json({ error: "The AI asked for something this bar can't do. Do it in Boomerang." });
  const ctx = await autoCtx(req, res, b.leadId);
  if (!ctx) return;
  const log = (extra) => console.log("boomerang assist", JSON.stringify({ lead: ctx.row.id, template: ctx.cs.templateId, action, ...extra }));
  try {
    let out;
    if (action === "push_all" || action === "push_one") {
      const message = cleanText(a.message, 300);
      if (message.length < 3) throw httpErr("Write the message first.", 400);
      const body = { message, templateId: Number(decodeURIComponent(ctx.tid)) };
      if (a.at) {
        const at = Date.parse(a.at);
        if (!at || at < Date.now() - 60e3 || at > Date.now() + 60 * 864e5) throw httpErr("The send time must be within the next 60 days.", 400);
        if (at > Date.now() + 2 * 60e3) body.scheduledAt = new Date(at).toISOString().replace(/\.\d{3}Z$/, "+00:00");
      }
      let to = "every member", n = null;
      if (action === "push_one") { const c = await findMember(ctx, a.who); body.cardId = c.id; to = memberOut(c).name; }
      else { try { n = (await allCards(ctx)).length; } catch (_) { /* send anyway */ } if (n === 0) throw httpErr("This card has no members yet, so there's no one to send to.", 400); }
      const r = await bm("/pushes", { method: "POST", body: JSON.stringify(body) }, ctx.k);
      if (!r.ok) throw new Error(bmError(r, "Sending the message"));
      log({ to: action === "push_one" ? "one" : "all", scheduled: !!body.scheduledAt });
      out = { done: `${body.scheduledAt ? "Scheduled" : "Sent"} to ${to}${n != null ? ` (${n})` : ""}: “${message.slice(0, 80)}${message.length > 80 ? "…" : ""}”`, members: n, scheduledAt: body.scheduledAt || null };
    } else if (action === "stamps") {
      const n = Math.round(Number(a.n));
      if (!n || Math.abs(n) > 20) throw httpErr("Give 1 to 20 stamps (or take off 1 to 20).", 400);
      const c = await findMember(ctx, a.who);
      if (c.type && c.type !== "stamp") throw httpErr("This card doesn't use stamps.", 400);
      const r = await bm(`/cards/${encodeURIComponent(c.id)}/${n > 0 ? "add-stamp" : "subtract-stamp"}`, { method: "POST", body: JSON.stringify({ stamps: Math.abs(n), comment: cleanText(a.note || "From the Hub", 120) }) }, ctx.k);
      if (!r.ok) throw new Error(bmError(r, n > 0 ? "Adding the stamps" : "Taking off the stamps"));
      const after = r.body && r.body.data ? memberOut(r.body.data) : memberOut(c);
      log({ n });
      out = { done: `${n > 0 ? `Added ${n}` : `Took off ${-n}`} stamp${Math.abs(n) === 1 ? "" : "s"} for ${after.name}${after.stamps != null ? ` (now ${after.stamps})` : ""}`, member: after };
    } else if (action === "find") {
      const c = await findMember(ctx, a.who);
      out = { done: "Found them", member: memberOut(c) };
    } else if (action === "card_update") {
      const t = await bm(`/templates/${ctx.tid}`, {}, ctx.k);
      if (!t.ok || !t.body || !t.body.data) throw new Error(bmError(t, "Reading the card"));
      const { patch, did } = cardPatch(t.body.data, a);
      const r = await bm(`/templates/${ctx.tid}`, { method: "PATCH", body: JSON.stringify(patch) }, ctx.k);
      if (!r.ok) throw new Error(bmError(r, "Changing the card"));
      log({ did });
      out = { done: `Card changed: ${did.join(", ")}` };
    } else if (action === "automation") {
      const item = await setAutomation(ctx, a);
      out = { done: `${item.id} is ${item.on ? "on" : "off"}`, item };
    } else if (action === "api") {
      const method = String(a.method || "GET").toUpperCase();
      if (!API_METHODS.includes(method)) throw httpErr("Method must be GET, POST, PATCH, PUT or DELETE.", 400);
      const path = apiPath(ctx, method, a.path, a.query);
      let body;
      if (method !== "GET" && method !== "DELETE" && a.body != null) {
        if (typeof a.body !== "object") throw httpErr("The body must be JSON.", 400);
        body = JSON.stringify(a.body);
        if (body.length > 60000) throw httpErr("That change is too big to send in one go.", 400);
      }
      const r = await bm(path, { method, ...(body ? { body } : {}) }, ctx.k);
      log({ api: `${method} ${path.split("?")[0]}`, status: r.status });
      if (!r.ok) throw new Error(bmError(r, `${method} ${path.split("?")[0]}`));
      const data = scrub(r.body);
      const txt = JSON.stringify(data == null ? {} : data);
      out = { done: method === "GET" ? `Read ${path.split("?")[0]}` : `${method} ${path.split("?")[0]} → ${r.status} OK`, status: r.status,
        data: txt.length > 9000 ? txt.slice(0, 9000) + "…(cut)" : txt };
    } else if (action === "api_docs") {
      out = { done: "Read the API docs", data: await apiDocs(a.method, a.path) };
    } else if (action === "staff_add") {
      const body = managerInput(a);
      const m = await addManager(ctx.k, body, ctx.cs.companyId || "main");
      out = { done: `Added ${m.fullName}. Boomerang emailed them a login link.`, manager: m };
    }
    res.json({ ok: true, action, ...out });
  } catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); }
});

module.exports = router;
module.exports.cleanTemplate = cleanTemplate;
module.exports.coverBase64 = coverBase64;
// Shared with client-dash-routes.js (the client's live dashboard, Hub v368).
module.exports.internals = { apiPath, scrub, bm, keyFor, loadLead, isOwner, autoState, autoRow, autoStats, AUTO_IDS, cardPatch };
