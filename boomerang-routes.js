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
router.post("/companies/:id/managers", async (req, res) => {
  if (!(await guard(req, res))) return;
  const id = String(req.params.id || "");
  if (!coIdOk(id)) return res.status(400).json({ error: "Pick a sub-account first." });
  const b = req.body || {};
  const fullName = String(b.fullName || "").replace(/[<>\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  const email = String(b.email || "").trim().toLowerCase().slice(0, 120);
  const digits = String(b.phone || "").replace(/\D/g, "");
  const phone = digits ? (digits.startsWith("27") ? digits : digits.startsWith("0") && digits.length === 10 ? `27${digits.slice(1)}` : digits) : "";
  const locationId = Number(b.locationId) > 0 ? Number(b.locationId) : 0;
  if (fullName.length < 2) return res.status(400).json({ error: "Enter the person's name." });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return res.status(400).json({ error: "Enter their email. Boomerang sends their login link there." });
  if (phone && !/^27\d{9}$/.test(phone)) return res.status(400).json({ error: "That phone number doesn't look South African. Leave it empty or use 082 123 4567." });
  try {
    const k = await keyFor(id);
    const body = { fullName, email, isActive: true, sendRegistrationEmail: true, countryCode: "ZA", timezone: "Africa/Johannesburg", dateFormat: "DD/MM/YYYY", language: "en", ...(phone ? { phone } : {}), ...(locationId ? { locationId } : {}) };
    const r = await bm("/managers", { method: "POST", body: JSON.stringify(body) }, k);
    if (!r.ok || !r.body || !r.body.data) throw new Error(mgrError(r, "Adding the staff member"));
    console.log("boomerang manager added", JSON.stringify({ company: id, manager: r.body.data.id }));
    res.json({ ok: true, manager: mgrOut(r.body.data) });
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
router.post("/automations", async (req, res) => {
  const b = req.body || {};
  const id = String(b.id || "");
  if (!AUTO[id]) return res.status(400).json({ error: "Unknown automation." });
  const ctx = await autoCtx(req, res, b.leadId);
  if (!ctx) return;
  const d = AUTO[id];
  try {
    const st = await autoState(ctx);
    const prev = autoRow(st, id, null);
    const on = typeof b.on === "boolean" ? b.on : prev.on;
    const message = b.message !== undefined ? cleanMsg(b.message) : prev.message;
    let n = b.n !== undefined ? Math.round(Number(b.n)) : prev.n;
    if (on && !d.rfm && !message) return res.status(400).json({ error: "Write the message first." });
    if (d.n != null) {
      const max = id === "comeback" ? 365 : id === "review" ? 72 : id === "unclaimed" ? 60 : id === "referral" ? 10 : Math.max(1, st.spr - 1);
      if (!(n >= 1 && n <= max)) return res.status(400).json({ error: id === "comeback" ? "Pick between 1 and 365 days." : id === "review" ? "Pick between 1 and 72 hours." : id === "unclaimed" ? "Pick between 1 and 60 days." : id === "referral" ? "Pick between 1 and 10." : `Pick between 1 and ${max} stamps.` });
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
      if (id === "almost" && !st.spr) return res.status(400).json({ error: "This card has no stamp count, so 'almost there' can't work on it." });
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
    res.json({ ok: true, item: autoRow(after, id, hit && hit.stats.sentBy) });
  } catch (e) { res.status(e.code && e.code < 500 ? e.code : 502).json({ error: String(e.message || e).slice(0, 400) }); }
});

module.exports = router;
module.exports.cleanTemplate = cleanTemplate;
module.exports.coverBase64 = coverBase64;
// Shared with client-dash-routes.js (the client's live dashboard, Hub v368).
module.exports.internals = { bm, keyFor, loadLead, isOwner, autoState, autoRow, autoStats, AUTO_IDS };
