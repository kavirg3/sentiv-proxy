// Sentiv Sales Hub — backend proxy
// Keeps every API key server-side. The app calls these routes; this service signs
// requests to Euphoria, VBOUT, ManyReach, RepliQ and Anthropic with env-var credentials.
// Deploy: Railway / Fly.io / Render. Node 18+. `npm install && npm start`.
const express = require("express");
const cors = require("cors");

const app = express();
// The `verify` hook keeps a copy of the raw bytes on req.rawBody. Both the WhatsApp
// and Kuration webhooks verify an HMAC over the RAW request body — once express.json()
// has parsed and discarded the stream, re-serialising the object does NOT reproduce the
// same bytes (unicode escapes and key order differ), so every signature would fail in a
// way that looks exactly like a wrong secret.
// The hiring apply form carries a PDF CV and a voice note as base64, so that one path takes up
// to 8 MB. Mounted first: once it has parsed the body, the 2 MB parser below skips the request.
app.use("/api/hire/apply", express.json({ limit: "8mb" }));
app.use(express.json({ limit: "2mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
// The Digital Rewards website posts its lead form from its own address, so this one path
// answers that site's browser check (WEBLEAD_ORIGINS) whatever ALLOWED_ORIGINS says.
app.use("/api/rewards/web-lead", cors({ origin: (req, cb) => cb(null, require("./weblead-routes").origins()), methods: ["POST"] }));
app.use("/api/rewards/partner-apply", cors({ origin: (req, cb) => cb(null, require("./weblead-routes").origins()), methods: ["POST"] }));
app.use("/api/rewards/card-brief", cors({ origin: (req, cb) => cb(null, require("./weblead-routes").origins()), methods: ["POST"] }));
app.use("/api/rewards/dash", cors({ origin: (req, cb) => cb(null, require("./weblead-routes").origins()), methods: ["GET", "POST"] }));   // the client dashboard page (client-dash-routes.js)
app.use("/api/rewards/referrer", cors({ origin: (req, cb) => cb(null, require("./weblead-routes").origins()), methods: ["POST"] }));
app.use(cors({ origin: (process.env.ALLOWED_ORIGINS || "*").split(",") }));

const need = (res, pairs) => {
  const missing = Object.entries(pairs).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) { res.status(400).json({ error: `missing: ${missing.join(", ")}` }); return true; }
  return false;
};
const envOr400 = (res, name) => {
  if (!process.env[name]) { res.status(500).json({ error: `${name} not configured on the server` }); return null; }
  return process.env[name];
};
const upstream = async (res, url, opts, label) => {
  try {
    const r = await fetch(url, opts);
    const text = await r.text();
    let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
    if (!r.ok) return res.status(502).json({ error: `${label} error ${r.status}`, detail: body });
    res.json(body);
  } catch (e) { res.status(502).json({ error: `${label} unreachable: ${e.message}` }); }
};

app.get("/health", (_req, res) => res.json({
  ok: true,
  service: "sentiv-sales-hub-proxy",
  routes: ["anthropic", "euphoria", "vbout", "manyreach", "repliq", "pcloud", "whatsapp", "kuration", "push", "boomerang", "payfast", "hire"],
}));

// ---- Sign-in gate (14 Oct 2026) ----------------------------------------------
// Every /api route now needs a signed-in Sentiv user. Until this, the Vault (pCloud) and
// the AI route answered ANYONE who knew this server's address — company files listable
// and the Anthropic key usable on our bill — and since v219 that address is in the
// public page. The only routes left open are ones that are protected another way or
// carry nothing: inbound webhooks (verified by HMAC signature), the reminder sweep
// (shared secret), and the status checks the Hub's diagnostics read.
const PUBLIC_ROUTES = [
  ["GET", /^\/api\/push\/key$/],            // VAPID PUBLIC key — public by definition
  ["GET", /^\/api\/pcloud\/open\/\d+\/\d+\/[0-9a-f]{32}$/],   // Vault Open/preview — HMAC-signed, expiring, one file (pcloud-routes.js)
  ["GET", /^\/api\/push\/health$/],
  ["POST", /^\/api\/push\/sweep$/],          // x-sweep-secret
  ["POST", /^\/api\/push\/snooze$/],         // the service worker's own push endpoint must be a saved subscription; re-sends only to it (snooze-routes.js)
  ["POST", /^\/api\/push\/alert$/],          // GitHub-signed OIDC token (health-check workflow)
  ["POST", /^\/api\/push\/weekplan$/],       // GitHub-signed OIDC token (Sunday week-plan workflow)
  ["GET", /^\/api\/push\/img\/[a-z]+-[0-9a-f]{12}\.(jpg|png|webp)$/],   // notification pictures — phones fetch them with no sign-in
  ["GET", /^\/api\/kuration\/health$/],
  ["POST", /^\/api\/kuration\/webhook$/],    // HMAC over the raw body
  ["GET", /^\/api\/whatsapp\/health$/],
  ["GET", /^\/api\/whatsapp\/webhook$/],     // Meta's verify-token handshake
  ["POST", /^\/api\/whatsapp\/webhook$/],    // HMAC over the raw body
  ["GET", /^\/api\/euphoria\/health$/],
  ["GET", /^\/api\/boomerang\/health$/],
  ["GET", /^\/api\/payfast\/health$/],
  ["GET", /^\/api\/payfast\/i\/[^/]+\/[^/]+\/[0-9a-f]{16,64}$/],   // the client's invoice page — opened by its secret key
  ["POST", /^\/api\/payfast\/itn$/],        // PayFast's payment notice: signature + PayFast's own confirmation
  ["GET", /^\/api\/rewards\/health$/],
  ["POST", /^\/api\/rewards\/partner-apply$/],
  ["POST", /^\/api\/rewards\/card-brief$/],   // the client card setup form (card-brief-routes.js): origin list + honeypot + limits
  ["POST", /^\/api\/rewards\/referrer$/],   // the website's Refer a business page: same origin list + honeypot + limits   // the website's Area Partner form: same origin list + honeypot + limits
  ["GET", /^\/api\/rewards\/dash\/[^/]{1,80}\/[0-9a-f]{32}$/],   // the client's live dashboard: opened by its HMAC key (client-dash-routes.js)
  ["POST", /^\/api\/rewards\/dash\/[^/]{1,80}\/[0-9a-f]{32}\/request$/],
  ["GET", /^\/api\/rewards\/dash\/[^/]{1,80}\/[0-9a-f]{32}\/checkin$/],   // the client's monthly check-in form (Hub v373, same key)
  ["POST", /^\/api\/rewards\/dash\/[^/]{1,80}\/[0-9a-f]{32}\/checkin$/],   // the client asks for a campaign from their dashboard (same key)
  ["POST", /^\/api\/hire\/apply$/],         // Sentiv sales consultant apply page (hire-routes.js): honeypot + limits + daily cap, files checked
  ["GET", /^\/api\/hire\/health$/],
  ["POST", /^\/api\/rewards\/web-lead$/],   // the Digital Rewards website form: origin list + honeypot + limits (weblead-routes.js)
  ["GET", /^\/api\/euphoria\/archive\/health$/],
  ["POST", /^\/api\/euphoria\/archive\/sweep$/],  // x-archive-secret (daily GitHub Action)
];
const _tokCache = new Map();   // token -> { uid, until }
async function signedInUser(req) {
  const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const hit = _tokCache.get(token);
  if (hit && hit.until > Date.now()) return hit.uid;
  const SB = (process.env.SUPABASE_URL || "").replace(/\/+$/, ""), SVC = process.env.SUPABASE_SERVICE_KEY || "";
  if (!SB || !SVC) return null;
  try {
    const r = await fetch(`${SB}/auth/v1/user`, { headers: { apikey: SVC, Authorization: `Bearer ${token}` } });
    if (!r.ok) return null;
    const u = await r.json();
    if (!u || !u.id) return null;
    _tokCache.set(token, { uid: u.id, until: Date.now() + 60e3 });   // a revoked session stops within a minute
    if (_tokCache.size > 500) _tokCache.delete(_tokCache.keys().next().value);
    return u.id;
  } catch (e) { return null; }
}
app.use("/api", async (req, res, next) => {
  if (req.method === "OPTIONS") return next();
  const full = req.baseUrl + req.path;
  if (PUBLIC_ROUTES.some(([m, re]) => m === req.method && re.test(full))) return next();
  const uid = await signedInUser(req);
  if (!uid) return res.status(401).json({ error: "Sign in to the Sentiv Hub first." });
  req.sentivUser = uid;
  next();
});

// ---- Mounted route modules -------------------------------------------------
// Each one fails closed: without its environment variables it answers with a clear
// "not configured" error rather than half-working. Mounting them costs nothing.
//   /api/kuration/health   /api/whatsapp/health   report exactly what is missing.
app.use("/api/kuration", require("./kuration-routes"));
app.use("/api/pcloud", require("./pcloud-routes"));
app.use("/api/whatsapp", require("./whatsapp-routes"));
app.use("/api/push/snooze", require("./snooze-routes"));   // before /api/push: Snooze on an alert brings it back in an hour
app.use("/api/push", require("./push-routes"));
app.use("/api/team", require("./team-routes"));
app.use("/api/payfast", require("./payfast-routes"));       // Digital Rewards invoices + card payments (PAYFAST_* keys)
app.use("/api/rewards", require("./client-dash-routes"));   // clients' live dashboards (Hub v368)
app.use("/api/rewards", require("./card-brief-routes"));    // client card setup form → card briefs (29 Nov 2026)
app.use("/api/rewards", require("./weblead-routes"));       // Digital Rewards website form → Hub leads (WEBLEAD_ORIGINS)
// Sentiv sales consultant hiring (Hub v385): public page at /join, owner routes under /api/hire.
const hireRoutes = require("./hire-routes");
hireRoutes._setPush(require("./weblead-routes")._sendPush);
app.get("/join", hireRoutes.page);
app.use("/api/hire", hireRoutes);
app.use("/api/boomerang", require("./boomerang-routes"));   // Digital Rewards loyalty cards (BOOMERANG_API_KEY)   // owner invites that survive email link-scanners

// ---- Euphoria click-to-dial: rings the agent's extension, then the client ----
// App sends: { extension, number, company } with the agent's Supabase token.
// Signed-in users only, SA numbers only — see euphoria-routes.js.
const euphoriaRoutes = require("./euphoria-routes");
app.post("/api/euphoria-originate", euphoriaRoutes.originate);
app.use("/api/euphoria", euphoriaRoutes.router);

// ---- VBOUT: add/refresh a contact on a list (partners + nurture) ----
// App sends: { email, firstName, lastName, phone, listId, tags }
app.post("/api/vbout-contact", async (req, res) => {
  const { email, listId } = req.body || {};
  if (need(res, { email, listId })) return;
  const key = envOr400(res, "VBOUT_API_KEY"); if (!key) return;
  const { firstName = "", lastName = "", phone = "", tags = [] } = req.body;
  const params = new URLSearchParams({ key, listid: String(listId), email, status: "1", ipaddress: "" });
  params.append("fields[first_name]", firstName);
  params.append("fields[last_name]", lastName);
  if (phone) params.append("fields[phone]", phone);
  if (tags.length) params.append("tags", tags.join(","));
  await upstream(res, `https://api.vbout.com/1/emailmarketing/addcontact.json?${params}`, { method: "POST" }, "VBOUT");
});

// ---- ManyReach: enroll a prospect into a cold sequence ----
// App sends: { email, firstName, lastName, company, campaignId, customFields }
app.post("/api/manyreach-enroll", async (req, res) => {
  const { email, campaignId } = req.body || {};
  if (need(res, { email, campaignId })) return;
  const key = envOr400(res, "MANYREACH_API_KEY"); if (!key) return;
  const { firstName = "", lastName = "", company = "", customFields = {} } = req.body;
  await upstream(res, `https://app.manyreach.com/api/campaigns/${encodeURIComponent(campaignId)}/prospects`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": key },
    body: JSON.stringify({ email, firstName, lastName, company, customFields }),
  }, "ManyReach");
});

// ---- RepliQ: generate a personalized asset / read stats ----
app.post("/api/repliq-generate", async (req, res) => {
  const { website, company } = req.body || {};
  if (need(res, { website, company })) return;
  const key = envOr400(res, "REPLIQ_API_KEY"); if (!key) return;
  const { assetType = "video", firstName = "", lastName = "", vertical = "" } = req.body;
  await upstream(res, "https://api.repliq.co/v1/assets", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
    body: JSON.stringify({ type: assetType, firstName, lastName, company, websiteUrl: website, meta: { vertical } }),
  }, "RepliQ");
});
app.post("/api/repliq-stats", async (req, res) => {
  const key = envOr400(res, "REPLIQ_API_KEY"); if (!key) return;
  const { assetId } = req.body || {};
  if (need(res, { assetId })) return;
  await upstream(res, `https://api.repliq.co/v1/assets/${encodeURIComponent(assetId)}/stats`, {
    headers: { "Authorization": `Bearer ${key}` },
  }, "RepliQ");
});

// ---- Anthropic passthrough: lets the app run its AI features when hosted
// outside claude.ai. The app falls back to this route automatically. ----
app.post("/api/anthropic", async (req, res) => {
  const key = envOr400(res, "ANTHROPIC_API_KEY"); if (!key) return;
  const body = req.body || {};
  if (need(res, { messages: body.messages })) return;
  body.model = body.model || "claude-sonnet-4-6";
  // 30 Nov 2026 (Hub v372): 2000 → 4000. Web-search answers spend most of 2000 on the search
  // turns themselves, so Pitch Finder's JSON was cut off on every run since 9 Nov.
  body.max_tokens = Math.min(Number(body.max_tokens) || 1000, 4000);
  await upstream(res, "https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  }, "Anthropic");
});

const port = process.env.PORT || 8787;
app.listen(port, () => console.log(`Sentiv Sales Hub proxy listening on :${port}`));
