// Sentiv sales consultant hiring (2 Dec 2026, Hub v385).
//
// Kavir hires sales consultants for his own role. People apply on a public page this server
// serves itself, the application is kept as a private file, AI scores it against Kavir's
// scorecard, and only the owner sees it in the Hub (Sales Tools → Hire).
//
//   GET  /join                       public — the apply page (HTML, same origin as the form post)
//   POST /api/hire/apply             public — the apply form: honeypot + per-address limits + daily cap
//   GET  /api/hire/apps              owner — every application, newest first
//   POST /api/hire/apps/status       owner — { file, status?, note?, ride? } saved on the file
//   POST /api/hire/score             owner — { file } (re)score one application with AI
//   GET  /api/hire/file?file=&kind=  owner — the CV (pdf) or voice note of one application
//   GET  /api/hire/scorecard         owner — the scorecard (defaults until Kavir edits it)
//   POST /api/hire/scorecard         owner — { traits:[{name,hint,weight}], mustCar, mustGauteng }
//   GET  /api/hire/health            public — what is configured, no secrets
//
// Applicants are NOT leads, so nothing goes in the leads table. Storage, private "backups" bucket:
//   hire-apps/<day>-<sha12(phone)>.json      the application (same number, same day = one file)
//   hire-files/<day>-<sha12>-cv.pdf          the CV
//   hire-files/<day>-<sha12>-voice.<ext>     the 60-second voice note
//   hire-config/scorecard.json               Kavir's scorecard
// SUPABASE_URL, SUPABASE_SERVICE_KEY required. ANTHROPIC_API_KEY for scoring (applications still save without it).
// HIRE_DAILY_CAP (default 50) caps applications a day in all.
const express = require("express");
const crypto = require("crypto");
const router = express.Router();

const env = (k) => (process.env[k] || "").trim();
const SB_URL = () => env("SUPABASE_URL").replace(/\/+$/, "");
const SB_SERVICE = () => env("SUPABASE_SERVICE_KEY");
const svc = (extra = {}) => ({ apikey: SB_SERVICE(), Authorization: `Bearer ${SB_SERVICE()}`, "Content-Type": "application/json", ...extra });
const dailyCap = () => Math.max(1, Number(env("HIRE_DAILY_CAP")) || 50);
const MODEL = "claude-sonnet-5";   // same model the Hub uses through /api/anthropic
const RATE = { inp: 2, out: 10 };  // USD per million tokens, matches the Hub's AI_RATES

let _fetch = (...a) => fetch(...a);
router._setFetch = (f) => { _fetch = f; };   // tests
let _now = () => Date.now();
router._setNow = (f) => { _now = f; };       // tests
let _push = null;                            // set by server.js from weblead-routes (same sender)
router._setPush = (f) => { _push = f; };

const APP_DIR = "backups/hire-apps", FILE_DIR = "backups/hire-files", CARD_PATH = "backups/hire-config/scorecard.json";
const FILE_RE = /^\d{4}-\d{2}-\d{2}-[0-9a-f]{12}\.json$/;
const STATUSES = ["New", "Screened", "Interview", "Ride-along", "Offer", "Hired", "Declined"];
const EXPERIENCE = ["No B2B sales yet", "Less than 1 year", "1 to 3 years", "3 to 5 years", "More than 5 years"];
const TARGETS = ["Most months", "Some months", "Rarely", "Never had a target"];
const QUESTIONS = [
  ["deal", "What is the biggest deal you have closed, and how did you win it?"],
  ["meetings", "How would you book your first 10 meetings in your first month?"],
  ["why", "Why Sentiv, and why now?"],
];
const AUDIO = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/mpeg": "mp3", "audio/wav": "wav" };
const CV_MAX = 2 * 1024 * 1024, VOICE_MAX = 3 * 1024 * 1024;

const DEFAULT_CARD = {
  traits: [
    { name: "B2B sales record", hint: "Years selling to businesses and whether they hit target", weight: 3 },
    { name: "Tech or IoT feel", hint: "Has sold tech, telematics, connectivity, software or similar", weight: 2 },
    { name: "Finds own meetings", hint: "Cold calling, prospecting, a real plan for the first 10 meetings", weight: 3 },
    { name: "Closes deals", hint: "A concrete deal story with numbers and steps", weight: 2 },
    { name: "Coachable and hungry", hint: "Clear, honest answers; wants to earn; reasons for Sentiv make sense", weight: 2 },
  ],
  mustCar: true,       // own car and licence
  mustGauteng: true,   // lives in Gauteng
};

const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f<>]/g, " ").replace(/[ \t]+/g, " ").trim().slice(0, max);
const one = (v, max) => clean(v, max).replace(/\s+/g, " ");
function saPhone(v) {
  let d = String(v || "").replace(/\D/g, "");
  if (d.startsWith("27") && d.length === 11) d = "0" + d.slice(2);
  if (!/^0[1-8]\d{8}$/.test(d)) return "";
  return `${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`;
}
const yesNo = (v) => (v === "yes" || v === true ? true : v === "no" || v === false ? false : null);
const sastDay = (ms) => new Date(ms + 2 * 3600e3).toISOString().slice(0, 10);

// ---- limits (public form) ----
const hits = new Map();
let dayCount = { day: "", n: 0 };
function clientIp(req) {
  const xff = String(req.get("x-forwarded-for") || "").split(",").map((s) => s.trim()).filter(Boolean);
  return req.get("x-real-ip") || xff[xff.length - 1] || req.ip || "?";
}
function limited(ip, now) {
  const recent = (hits.get(ip) || []).filter((t) => now - t < 600e3);
  if (recent.length >= 5) { hits.set(ip, recent); return "Too many tries. Please wait a few minutes."; }
  const day = sastDay(now);
  if (dayCount.day !== day) dayCount = { day, n: 0 };
  if (dayCount.n >= dailyCap()) return "We have had a lot of applications today. Please try again tomorrow.";
  recent.push(now); hits.set(ip, recent); dayCount.n++;
  if (hits.size > 2000) hits.delete(hits.keys().next().value);
  return "";
}
router._resetLimits = () => { hits.clear(); dayCount = { day: "", n: 0 }; };

// A base64 file from the form → Buffer, or an error. Only the bytes we expect.
function fileIn(f, kind) {
  if (!f || typeof f !== "object") return { none: true };
  const data = String(f.data || "").replace(/^data:[^,]*,/, "");
  if (!data) return { none: true };
  if (!/^[A-Za-z0-9+/=\s]+$/.test(data)) return { error: `That ${kind === "cv" ? "CV" : "voice note"} could not be read. Please try again.` };
  const buf = Buffer.from(data, "base64");
  if (kind === "cv") {
    if (buf.length > CV_MAX) return { error: "Your CV is bigger than 2 MB. Please save a smaller PDF." };
    if (buf.slice(0, 5).toString("latin1") !== "%PDF-") return { error: "Please upload your CV as a PDF." };
    return { buf, type: "application/pdf", ext: "pdf" };
  }
  const type = String(f.type || "").split(";")[0].trim().toLowerCase();
  if (!AUDIO[type]) return { error: "That voice note format is not supported. Please record it again here." };
  if (buf.length > VOICE_MAX) return { error: "Your voice note is too long. Please keep it to about 60 seconds." };
  if (buf.length < 2000) return { error: "Your voice note is empty. Please record it again." };
  return { buf, type, ext: AUDIO[type] };
}

function buildApp(body, now) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const name = one(b.name, 80), email = one(b.email, 120).toLowerCase(), phone = saPhone(b.whatsapp);
  const suburb = one(b.suburb, 60), current = one(b.current, 120);
  const experience = one(b.experience, 40), target = one(b.target, 40);
  const gauteng = yesNo(b.gauteng), car = yesNo(b.car);
  let linkedin = one(b.linkedin, 200);
  if (linkedin && !/^https?:\/\//i.test(linkedin)) linkedin = `https://${linkedin}`;
  const answers = {};
  for (const [k] of QUESTIONS) answers[k] = clean(b[k], 800);
  if (name.length < 2) return { error: "Please enter your name." };
  if (!phone) return { error: "Please enter a valid South African WhatsApp number." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: "Please enter a valid email address." };
  if (suburb.length < 2) return { error: "Please enter the suburb you live in." };
  if (gauteng === null) return { error: "Please tell us if you live in Gauteng." };
  if (car === null) return { error: "Please tell us if you have your own car and licence." };
  if (!EXPERIENCE.includes(experience)) return { error: "Please choose your B2B sales experience." };
  if (!TARGETS.includes(target)) return { error: "Please tell us how often you hit target." };
  for (const [k, q] of QUESTIONS) if (answers[k].length < 20) return { error: `Please answer: ${q}` };
  if (linkedin && !/^https:\/\/([a-z]{2,3}\.)?linkedin\.com\/[^\s]*$/i.test(linkedin)) return { error: "Please enter a LinkedIn profile link, or leave it empty." };
  if (!(b.consent === true || b.consent === "on" || b.consent === "true")) return { error: "Please tick the consent box." };
  const cv = fileIn(b.cv, "cv");
  if (cv.error) return { error: cv.error };
  if (cv.none) return { error: "Please attach your CV (PDF)." };
  const voice = fileIn(b.voice, "voice");
  if (voice.error) return { error: voice.error };
  const day = sastDay(now);
  const key = crypto.createHash("sha256").update(phone).digest("hex").slice(0, 12);
  const base = `${day}-${key}`;
  const src = one(b.src, 30).toLowerCase().replace(/[^a-z0-9-]/g, "");
  return {
    cv, voice: voice.none ? null : voice,
    app: {
      id: `HA${now.toString(36)}`, file: `${base}.json`, name, phone, email, suburb, gauteng, car, experience, target, current, linkedin,
      answers, source: src || "direct", at: now, day,
      cvFile: `${base}-cv.pdf`, voiceFile: voice.none ? "" : `${base}-voice.${voice.ext}`, voiceType: voice.none ? "" : voice.type,
      status: "New", note: "", score: null,
      consent: `Sentiv apply page, ${day} — ticked the POPIA consent box`,
    },
  };
}

// ---- storage ----
async function putFile(path, buf, type) {
  return _fetch(`${SB_URL()}/storage/v1/object/${path}`, { method: "POST", headers: { apikey: SB_SERVICE(), Authorization: `Bearer ${SB_SERVICE()}`, "Content-Type": type, "x-upsert": "true" }, body: buf });
}
async function readJson(path) {
  const r = await _fetch(`${SB_URL()}/storage/v1/object/${path}`, { headers: svc() });
  if (!r.ok) return null;
  try { return JSON.parse(await r.text()); } catch (e) { return null; }
}
const readApp = (file) => readJson(`${APP_DIR}/${file}`);
const saveApp = (file, a) => putFile(`${APP_DIR}/${file}`, Buffer.from(JSON.stringify({ ...a, file: undefined })), "application/json");
async function readCard() {
  const c = await readJson(CARD_PATH);
  return c && Array.isArray(c.traits) && c.traits.length ? { ...DEFAULT_CARD, ...c } : DEFAULT_CARD;
}
function cleanCard(b) {
  const traits = (Array.isArray(b && b.traits) ? b.traits : []).slice(0, 8).map((t) => ({
    name: one(t && t.name, 40), hint: one(t && t.hint, 160), weight: Math.min(5, Math.max(1, Math.round(Number(t && t.weight) || 1))),
  })).filter((t) => t.name.length >= 2);
  if (!traits.length) return { error: "Add at least one trait." };
  return { card: { traits, mustCar: b.mustCar !== false, mustGauteng: b.mustGauteng !== false } };
}

let _owner = null;
async function ownerId(now) {
  if (_owner && _owner.until > now) return _owner.id;
  const r = await _fetch(`${SB_URL()}/rest/v1/profiles?select=id&role=eq.owner&limit=1`, { headers: svc() });
  const rows = r.ok ? await r.json() : [];
  const id = rows && rows[0] && rows[0].id;
  if (id) _owner = { id, until: now + 600e3 };
  return id || null;
}
async function ownerOnly(req, res) {
  const uid = req.sentivUser;
  if (!uid) { res.status(401).json({ error: "Sign in again." }); return false; }
  const r = await _fetch(`${SB_URL()}/rest/v1/profiles?id=eq.${encodeURIComponent(uid)}&select=role`, { headers: svc() });
  const rows = r.ok ? await r.json() : [];
  if (!(rows[0] && rows[0].role === "owner")) { res.status(403).json({ error: "Only the owner can see applicants." }); return false; }
  return true;
}

// ---- AI score ----
// Score = weighted average of the traits × 10 (0–100). A failed must-have (no car, not in
// Gauteng) caps the score at 40 and says so, so Kavir never has to read the CV to find out.
function totalOf(card, traits, a) {
  let sum = 0, w = 0;
  for (const t of card.traits) {
    const got = traits.find((x) => String(x.name).toLowerCase() === t.name.toLowerCase());
    const s = Math.min(10, Math.max(0, Number(got && got.score) || 0));
    sum += s * t.weight; w += t.weight;
  }
  let total = w ? Math.round((sum / w) * 10) : 0;
  const fails = [];
  if (card.mustCar && a.car === false) fails.push("No own car and licence");
  if (card.mustGauteng && a.gauteng === false) fails.push("Not in Gauteng");
  if (fails.length) total = Math.min(total, 40);
  return { total, fails };
}
router._totalOf = totalOf;
function promptFor(card, a) {
  const traitLines = card.traits.map((t) => `- ${t.name} (weight ${t.weight}): ${t.hint || ""}`).join("\n");
  const qa = QUESTIONS.map(([k, q]) => `${q}\n${a.answers && a.answers[k] || "(no answer)"}`).join("\n\n");
  return {
    system: "You screen applicants for a B2B field sales consultant at Sentiv, an IoT solutions company in Gauteng, South Africa. "
      + "The consultant finds and books their own meetings, runs them in person, and closes deals with businesses. "
      + "Score each scorecard trait from 0 to 10 using ONLY evidence in the application and CV. No evidence = low score. Be strict but fair. "
      + "Write in plain, short English. Reply with JSON only, no other text.",
    text: `SCORECARD\n${traitLines}\n\nAPPLICATION\nName: ${a.name}\nSuburb: ${a.suburb}\nLives in Gauteng: ${a.gauteng ? "yes" : "no"}\n`
      + `Own car and licence: ${a.car ? "yes" : "no"}\nB2B sales experience: ${a.experience}\nHits target: ${a.target}\nCurrent job: ${a.current || "(not given)"}\n\n${qa}\n\n`
      + `The CV is attached.\n\nReply as JSON:\n{"traits":[{"name":"<trait name exactly as above>","score":0-10,"why":"<max 14 words>"}],`
      + `"summary":"<one sentence, max 24 words: who they are and the main reason for the score>","flags":["<red flag, max 8 words>"]}`,
  };
}
async function scoreApp(file, now) {
  const key = env("ANTHROPIC_API_KEY");
  if (!key) return { error: "ANTHROPIC_API_KEY is not set on the server." };
  const a = await readApp(file);
  if (!a) return { error: "That application is gone." };
  const card = await readCard();
  const content = [];
  const cvR = a.cvFile ? await _fetch(`${SB_URL()}/storage/v1/object/${FILE_DIR}/${a.cvFile}`, { headers: { apikey: SB_SERVICE(), Authorization: `Bearer ${SB_SERVICE()}` } }) : null;
  if (cvR && cvR.ok) {
    const buf = Buffer.from(await cvR.arrayBuffer());
    content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } });
  }
  const p = promptFor(card, a);
  content.push({ type: "text", text: p.text });
  const r = await _fetch("https://api.anthropic.com/v1/messages", {
    method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: MODEL, max_tokens: 1200, system: p.system, messages: [{ role: "user", content }] }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return { error: `AI error ${r.status}` };
  const text = (d.content || []).filter((x) => x.type === "text").map((x) => x.text).join("\n");
  let out;
  try { out = JSON.parse((text.match(/\{[\s\S]*\}/) || ["{}"])[0]); } catch (e) { out = null; }
  if (!out || !Array.isArray(out.traits)) return { error: "The AI answer could not be read. Try Rescore." };
  const traits = card.traits.map((t) => {
    const got = out.traits.find((x) => String(x && x.name).toLowerCase() === t.name.toLowerCase()) || {};
    return { name: t.name, score: Math.min(10, Math.max(0, Math.round(Number(got.score) || 0))), why: one(got.why, 140) };
  });
  const { total, fails } = totalOf(card, traits, a);
  const flags = [...fails, ...(Array.isArray(out.flags) ? out.flags.map((f) => one(f, 80)).filter(Boolean).slice(0, 4) : [])];
  const u = d.usage || {};
  const usage = { input_tokens: Number(u.input_tokens) || 0, output_tokens: Number(u.output_tokens) || 0 };
  a.score = { total, traits, summary: one(out.summary, 220), flags, at: now, cv: !!(cvR && cvR.ok) };
  a.updatedAt = now;
  const w = await saveApp(file, a);
  if (!w.ok) return { error: `Could not save the score (${w.status}).` };
  await logSpend(usage, now);
  return { app: { ...a, file }, usage };
}
// The owner's AI spend list (spend_events) sees the scoring too. Never blocks anything.
async function logSpend(u, now) {
  try {
    const owner = await ownerId(now);
    if (!owner) return;
    const usd = (u.input_tokens * RATE.inp + u.output_tokens * RATE.out) / 1e6;
    await _fetch(`${SB_URL()}/rest/v1/spend_events`, { method: "POST", headers: svc({ Prefer: "return=minimal" }), body: JSON.stringify([{
      id: "S" + now.toString(36) + Math.random().toString(36).slice(2, 7), agent_id: owner, service: "anthropic", task: "Hire: score applicant",
      units: u.input_tokens + u.output_tokens, usd: Math.round(usd * 1e6) / 1e6, input_tokens: u.input_tokens, output_tokens: u.output_tokens, searches: 0,
      at: new Date(now).toISOString() }]) });
  } catch (e) { console.warn("hire spend log failed", e.message); }
}

async function tellOwner(owner, a) {
  try {
    if (!_push) return 0;
    const r = await _fetch(`${SB_URL()}/rest/v1/push_subscriptions?select=endpoint,p256dh,auth&user_id=eq.${owner}`, { headers: svc() });
    const subs = r.ok ? await r.json() : [];
    if (!Array.isArray(subs) || !subs.length) return 0;
    const hub = env("PUSH_APP_URL").replace(/\/+$/, "") || "https://sentiv-sales-hub.pages.dev";
    const score = a.score ? `Score ${a.score.total} · ` : "";
    return await _push(subs, {
      title: `New sales consultant applicant: ${a.name}`,
      body: `${score}${a.suburb} · ${a.experience} B2B · ${a.phone}`,
      tag: `hire-${a.file}`, url: `${hub}/?tab=hire`,
    });
  } catch (e) { console.warn("hire push error", e.message); return 0; }
}

// ---- public: apply ----
router.post("/apply", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Applications are not open yet." });
    const body = req.body || {};
    if (one(body.website, 200)) return res.json({ ok: true });   // honeypot
    const now = _now();
    const built = buildApp(body, now);
    if (built.error) return res.status(400).json({ error: built.error });
    const why = limited(clientIp(req), now);
    if (why) return res.status(429).json({ error: why });
    const a = built.app;
    const seen = await _fetch(`${SB_URL()}/storage/v1/object/info/${APP_DIR}/${a.file}`, { headers: svc() });
    if (seen.ok) return res.json({ ok: true });   // already applied today
    const c = await putFile(`${FILE_DIR}/${a.cvFile}`, built.cv.buf, built.cv.type);
    if (!c.ok) { console.error("hire cv save failed", c.status); return res.status(502).json({ error: "Could not upload your CV. Please try again." }); }
    if (built.voice) {
      const v = await putFile(`${FILE_DIR}/${a.voiceFile}`, built.voice.buf, built.voice.type);
      if (!v.ok) { console.error("hire voice save failed", v.status); a.voiceFile = ""; }
    }
    const w = await saveApp(a.file, a);
    if (!w.ok) { console.error("hire app save failed", w.status); return res.status(502).json({ error: "Could not send your application. Please try again." }); }
    res.json({ ok: true });
    // After the answer: score it, then buzz Kavir with the score in the alert.
    let scored = a;
    try { const s = await scoreApp(a.file, _now()); if (s.app) scored = s.app; else console.warn("hire auto-score", s.error); }
    catch (e) { console.warn("hire auto-score failed", e.message); }
    const owner = await ownerId(_now());
    const pushed = owner ? await tellOwner(owner, { ...scored, file: a.file }) : 0;
    console.log("hire apply saved", JSON.stringify({ file: a.file, score: scored.score ? scored.score.total : null, pushed }));
  } catch (e) {
    console.error("hire apply error", e.message);
    if (!res.headersSent) res.status(502).json({ error: "Could not send your application. Please try again." });
  }
});

router.get("/health", (_req, res) => res.json({
  ok: true, storage: !!(SB_URL() && SB_SERVICE()), ai: !!env("ANTHROPIC_API_KEY"), push: !!_push, dailyCap: dailyCap(),
}));

// ---- owner ----
router.get("/apps", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    const l = await _fetch(`${SB_URL()}/storage/v1/object/list/backups`, { method: "POST", headers: svc(),
      body: JSON.stringify({ prefix: "hire-apps/", limit: 1000, offset: 0, sortBy: { column: "name", order: "desc" } }) });
    if (!l.ok) return res.status(502).json({ error: `Could not list applicants (${l.status}).` });
    const names = ((await l.json()) || []).map((o) => o && o.name).filter((n) => FILE_RE.test(String(n || "")));
    const apps = [];
    for (let i = 0; i < names.length; i += 10) {
      const got = await Promise.all(names.slice(i, i + 10).map(async (n) => { const a = await readApp(n); return a ? { status: "New", note: "", ...a, file: n } : null; }));
      apps.push(...got.filter(Boolean));
    }
    apps.sort((a, b) => (b.at || 0) - (a.at || 0));
    res.json({ ok: true, apps, statuses: STATUSES, questions: QUESTIONS.map(([k, q]) => ({ k, q })) });
  } catch (e) { console.error("hire apps error", e.message); res.status(502).json({ error: "Could not load applicants." }); }
});
router.post("/apps/status", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    const b = req.body || {};
    const file = String(b.file || "");
    if (!FILE_RE.test(file)) return res.status(400).json({ error: "Unknown applicant." });
    const a = await readApp(file);
    if (!a) return res.status(404).json({ error: "That applicant is gone." });
    if (b.status != null) {
      if (!STATUSES.includes(b.status)) return res.status(400).json({ error: "Unknown stage." });
      if (a.status !== b.status) a.history = [...(Array.isArray(a.history) ? a.history : []).slice(-20), { status: b.status, at: _now() }];
      a.status = b.status;
    }
    if (b.note != null) a.note = clean(b.note, 1500);
    if (b.ride != null) {
      const r = b.ride && typeof b.ride === "object" ? b.ride : {};
      a.ride = { rating: Math.min(5, Math.max(0, Math.round(Number(r.rating) || 0))), notes: clean(r.notes, 1500), at: _now() };
    }
    a.updatedAt = _now();
    const w = await saveApp(file, a);
    if (!w.ok) return res.status(502).json({ error: `Could not save (${w.status}).` });
    res.json({ ok: true, app: { ...a, file } });
  } catch (e) { console.error("hire status error", e.message); res.status(502).json({ error: "Could not save." }); }
});
router.post("/score", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    const file = String((req.body || {}).file || "");
    if (!FILE_RE.test(file)) return res.status(400).json({ error: "Unknown applicant." });
    const s = await scoreApp(file, _now());
    if (s.error) return res.status(502).json({ error: s.error });
    res.json({ ok: true, app: s.app });
  } catch (e) { console.error("hire score error", e.message); res.status(502).json({ error: "Could not score." }); }
});
router.get("/file", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    const file = String(req.query.file || ""), kind = String(req.query.kind || "");
    if (!FILE_RE.test(file) || !["cv", "voice"].includes(kind)) return res.status(400).json({ error: "Unknown file." });
    const a = await readApp(file);
    const name = a && (kind === "cv" ? a.cvFile : a.voiceFile);
    if (!name || !/^[0-9a-z.-]+$/.test(name)) return res.status(404).json({ error: "No file." });
    const r = await _fetch(`${SB_URL()}/storage/v1/object/${FILE_DIR}/${name}`, { headers: { apikey: SB_SERVICE(), Authorization: `Bearer ${SB_SERVICE()}` } });
    if (!r.ok) return res.status(404).json({ error: "That file is gone." });
    res.set("Content-Type", kind === "cv" ? "application/pdf" : (a.voiceType || "audio/webm"));
    res.set("Cache-Control", "private, no-store");
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { console.error("hire file error", e.message); res.status(502).json({ error: "Could not load the file." }); }
});
router.get("/scorecard", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    res.json({ ok: true, card: await readCard(), defaults: DEFAULT_CARD });
  } catch (e) { res.status(502).json({ error: "Could not load the scorecard." }); }
});
router.post("/scorecard", async (req, res) => {
  try {
    if (!SB_URL() || !SB_SERVICE()) return res.status(503).json({ error: "Not set up." });
    if (!(await ownerOnly(req, res))) return;
    const c = cleanCard(req.body || {});
    if (c.error) return res.status(400).json({ error: c.error });
    const w = await putFile(CARD_PATH, Buffer.from(JSON.stringify(c.card)), "application/json");
    if (!w.ok) return res.status(502).json({ error: `Could not save (${w.status}).` });
    res.json({ ok: true, card: c.card });
  } catch (e) { res.status(502).json({ error: "Could not save the scorecard." }); }
});

// ---- the public apply page: GET /join (mounted outside /api in server.js) ----
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function page(_req, res) {
  const pills = (name, opts) => opts.map((o, i) => `<label class="pill"><input type="radio" name="${name}" value="${esc(o)}"><span>${esc(o)}</span></label>`).join("");
  const yn = (name) => `<label class="pill"><input type="radio" name="${name}" value="yes"><span>Yes</span></label><label class="pill"><input type="radio" name="${name}" value="no"><span>No</span></label>`;
  const qs = QUESTIONS.map(([k, q]) => `<label class="f"><span>${esc(q)}</span><textarea name="${k}" rows="4" maxlength="800" required></textarea></label>`).join("");
  res.set("Content-Type", "text/html; charset=utf-8");
  res.set("Cache-Control", "no-cache");
  res.set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; media-src 'self' blob:; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'");
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sales Consultant · Sentiv</title><meta name="robots" content="noindex">
<style>
:root{--bg:#0B0F17;--card:#121826;--line:#243049;--text:#E8EEF8;--muted:#8D9AB3;--blue:#3B82F6;--ok:#22C55E;--bad:#F87171}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.w{max-width:680px;margin:0 auto;padding:32px 16px 64px}h1{font-size:30px;line-height:1.15;margin:0 0 8px;letter-spacing:-.02em}
.lead{color:var(--muted);margin:0 0 20px}.box{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px;margin-bottom:16px}
.box h2{font-size:15px;margin:0 0 12px;color:var(--blue);text-transform:none}
ul{margin:0;padding-left:20px;color:var(--muted)}li{margin:4px 0}
.f{display:block;margin-bottom:14px}.f>span{display:block;font-size:14px;font-weight:600;margin-bottom:6px}
input[type=text],input[type=email],input[type=tel],input[type=url],textarea{width:100%;background:#0E1420;border:1px solid var(--line);border-radius:10px;color:var(--text);padding:11px 12px;font:inherit;font-size:15px}
input:focus,textarea:focus{outline:2px solid var(--blue);outline-offset:1px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}@media(max-width:560px){.two{grid-template-columns:1fr}}
.pills{display:flex;flex-wrap:wrap;gap:8px}.pill input{position:absolute;opacity:0}.pill span{display:inline-block;padding:8px 14px;border:1px solid var(--line);border-radius:20px;font-size:14px;cursor:pointer;color:var(--muted)}
.pill input:checked+span{border-color:var(--blue);color:var(--text);background:#16264A}.pill input:focus-visible+span{outline:2px solid var(--blue)}
.rec{display:flex;align-items:center;gap:12px;flex-wrap:wrap}button{font:inherit;cursor:pointer;border-radius:10px;border:1px solid var(--line);background:#0E1420;color:var(--text);padding:10px 16px;font-size:15px}
.go{width:100%;background:var(--blue);border-color:var(--blue);font-weight:700;padding:14px;font-size:16px}.go[disabled]{opacity:.6}
.dot{width:10px;height:10px;border-radius:50%;background:var(--bad);display:inline-block;animation:p 1s infinite}@keyframes p{50%{opacity:.3}}
.hint{font-size:13px;color:var(--muted)}.err{color:var(--bad);font-size:14px;margin:10px 0}.hp{position:absolute;left:-9999px}
.chk{display:flex;gap:10px;align-items:flex-start;font-size:14px;color:var(--muted);margin:6px 0 16px}.chk input{margin-top:4px}
.done{text-align:center;padding:40px 20px}.done b{font-size:22px;display:block;margin-bottom:6px}
</style></head><body><main class="w">
<div class="hint" style="letter-spacing:.12em;font-weight:700;color:var(--blue)">SENTIV · WE'RE HIRING</div>
<h1>Sales Consultant, Gauteng</h1>
<p class="lead">Sell IoT solutions to businesses across Gauteng. You find your own meetings, run them in person and close the deal.</p>
<div class="box"><h2>What you will do</h2><ul>
<li>Book meetings with businesses by phone, LinkedIn and walk-ins</li><li>Run the meeting, understand the problem, and pitch the right Sentiv solution</li>
<li>Follow up and close, then hand over to our technical team</li></ul></div>
<div class="box"><h2>You will need</h2><ul>
<li>A track record in B2B sales (tech or telecoms is a plus)</li><li>Your own car and driver's licence</li><li>To live in Gauteng</li></ul></div>
<form id="f" class="box" novalidate>
<h2>Apply. It takes about 5 minutes.</h2>
<input class="hp" type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
<div class="two"><label class="f"><span>Full name</span><input type="text" name="name" maxlength="80" autocomplete="name" required></label>
<label class="f"><span>WhatsApp number</span><input type="tel" name="whatsapp" maxlength="20" autocomplete="tel" placeholder="082 123 4567" required></label>
<label class="f"><span>Email</span><input type="email" name="email" maxlength="120" autocomplete="email" required></label>
<label class="f"><span>Suburb you live in</span><input type="text" name="suburb" maxlength="60" placeholder="Midrand" required></label></div>
<div class="f"><span>Do you live in Gauteng?</span><div class="pills">${yn("gauteng")}</div></div>
<div class="f"><span>Own car and driver's licence?</span><div class="pills">${yn("car")}</div></div>
<div class="f"><span>B2B sales experience</span><div class="pills">${pills("experience", EXPERIENCE)}</div></div>
<div class="f"><span>How often do you hit your sales target?</span><div class="pills">${pills("target", TARGETS)}</div></div>
<label class="f"><span>Current job and company</span><input type="text" name="current" maxlength="120" placeholder="Account manager at …"></label>
${qs}
<div class="f"><span>Voice note: sell us Sentiv in 60 seconds</span>
<div class="hint" style="margin-bottom:8px">Imagine you are talking to a business owner. Tell them who you are and why they should meet you. Optional, but it helps a lot.</div>
<div class="rec"><button type="button" id="rb">● Record</button><span id="rt" class="hint"></span><audio id="ra" controls hidden></audio></div></div>
<label class="f"><span>Your CV (PDF, max 2 MB)</span><input type="file" name="cv" accept="application/pdf,.pdf" required></label>
<label class="f"><span>LinkedIn profile (optional)</span><input type="url" name="linkedin" maxlength="200" placeholder="linkedin.com/in/…"></label>
<label class="chk"><input type="checkbox" name="consent"><span>I agree that Sentiv may keep my application and CV for up to 12 months to consider me for this role (POPIA).</span></label>
<div id="e" class="err" role="alert"></div>
<button class="go" id="go" type="submit">Send my application</button>
</form>
<div id="ok" class="box done" hidden><b>Application sent. Thank you!</b><span class="hint">We read every one. If it is a fit, we will WhatsApp you within a few days.</span></div>
</main><script>
(function(){
var f=document.getElementById("f"),e=document.getElementById("e"),go=document.getElementById("go");
var rb=document.getElementById("rb"),rt=document.getElementById("rt"),ra=document.getElementById("ra");
var voice=null,mr=null,chunks=[],t0=0,tick=null;
function stop(){if(mr&&mr.state!=="inactive")mr.stop();}
rb.onclick=function(){
  if(mr&&mr.state==="recording"){stop();return;}
  if(!navigator.mediaDevices||!window.MediaRecorder){rt.textContent="Recording does not work in this browser. You can skip it.";return;}
  navigator.mediaDevices.getUserMedia({audio:true}).then(function(s){
    chunks=[];var type=["audio/webm","audio/mp4","audio/ogg"].filter(function(t){return MediaRecorder.isTypeSupported&&MediaRecorder.isTypeSupported(t);})[0]||"";
    mr=new MediaRecorder(s,type?{mimeType:type,audioBitsPerSecond:48000}:{audioBitsPerSecond:48000});
    mr.ondataavailable=function(ev){if(ev.data&&ev.data.size)chunks.push(ev.data);};
    mr.onstop=function(){clearInterval(tick);s.getTracks().forEach(function(t){t.stop();});
      var b=new Blob(chunks,{type:(mr.mimeType||type||"audio/webm").split(";")[0]});voice=b;ra.src=URL.createObjectURL(b);ra.hidden=false;
      rb.textContent="● Record again";rt.textContent=Math.round((Date.now()-t0)/1000)+" seconds recorded";};
    mr.start();t0=Date.now();rb.innerHTML='<span class="dot"></span> Stop';ra.hidden=true;
    tick=setInterval(function(){var s2=Math.round((Date.now()-t0)/1000);rt.textContent=s2+" / 60 seconds";if(s2>=60)stop();},250);
  }).catch(function(){rt.textContent="We could not use your microphone. You can skip the voice note.";});
};
function b64(blob){return new Promise(function(ok,no){var r=new FileReader();r.onload=function(){ok(String(r.result).split(",")[1]||"");};r.onerror=no;r.readAsDataURL(blob);});}
function val(n){var el=f.querySelector('[name="'+n+'"]:checked');return el?el.value:"";}
f.onsubmit=function(ev){ev.preventDefault();e.textContent="";
  var cvF=f.cv.files[0];if(!cvF){e.textContent="Please attach your CV (PDF).";return;}
  if(cvF.size>2*1024*1024){e.textContent="Your CV is bigger than 2 MB. Please save a smaller PDF.";return;}
  go.disabled=true;go.textContent="Sending…";
  var src=(new URLSearchParams(location.search).get("src")||"").slice(0,30);
  Promise.all([b64(cvF),voice?b64(voice):Promise.resolve("")]).then(function(r){
    var d={website:f.website.value,name:f.name.value,whatsapp:f.whatsapp.value,email:f.email.value,suburb:f.suburb.value,current:f.current.value,
      gauteng:val("gauteng"),car:val("car"),experience:val("experience"),target:val("target"),deal:f.deal.value,meetings:f.meetings.value,why:f.why.value,
      linkedin:f.linkedin.value,consent:f.consent.checked,src:src,cv:{data:r[0]},voice:voice?{type:voice.type,data:r[1]}:null};
    return fetch("/api/hire/apply",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(d)}).then(function(x){return x.json().catch(function(){return{};}).then(function(j){return{ok:x.ok,j:j};});});
  }).then(function(r){if(r.ok){f.hidden=true;document.getElementById("ok").hidden=false;window.scrollTo(0,0);}
    else{e.textContent=(r.j&&r.j.error)||"Something went wrong. Please try again.";go.disabled=false;go.textContent="Send my application";}})
  .catch(function(){e.textContent="No connection. Please try again.";go.disabled=false;go.textContent="Send my application";});
};
})();
</script></body></html>`);
}

module.exports = router;
Object.assign(module.exports, { page, buildApp, totalOf, cleanCard, saPhone, STATUSES, EXPERIENCE, TARGETS, QUESTIONS, DEFAULT_CARD });
