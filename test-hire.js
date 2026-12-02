// node test-hire.js — Sentiv sales consultant hiring (hire-routes.js) against a fake Supabase + fake Anthropic.
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC"; process.env.ANTHROPIC_API_KEY = "AK"; process.env.HIRE_DAILY_CAP = "6";
const express = require("express");
const router = require("./hire-routes");
const { buildApp, totalOf, cleanCard, DEFAULT_CARD } = router;
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };

const store = {};   // path under /storage/v1/object/ → { body: Buffer, type }
const spend = []; const pushes = []; const ai = []; let aiReply = null; let aiStatus = 200;
const J = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => Buffer.from(JSON.stringify(body)) });
const B = (buf) => ({ ok: true, status: 200, json: async () => JSON.parse(buf.toString()), text: async () => buf.toString(), arrayBuffer: async () => buf });
router._setFetch(async (url, opts = {}) => {
  const m = (opts.method || "GET").toUpperCase();
  if (url === "https://api.anthropic.com/v1/messages") {
    ai.push(JSON.parse(opts.body));
    if (aiStatus >= 300) return J(aiStatus, {});
    return J(200, { content: [{ type: "text", text: aiReply || JSON.stringify({ traits: DEFAULT_CARD.traits.map((t, i) => ({ name: t.name, score: 8 - i % 2, why: "Evidence " + i })), summary: "Strong telecoms closer.", flags: [] }) }], usage: { input_tokens: 4000, output_tokens: 300 } });
  }
  if (opts.headers.apikey !== "SVC") return J(401, {});
  if (url.includes("/rest/v1/profiles?id=eq.")) return J(200, url.includes("id=eq.u-owner") ? [{ role: "owner" }] : [{ role: "agent" }]);
  if (url.includes("/rest/v1/profiles")) return J(200, [{ id: "u-owner" }]);
  if (url.includes("/rest/v1/push_subscriptions")) return J(200, [{ endpoint: "e1", p256dh: "k", auth: "a" }]);
  if (url.endsWith("/rest/v1/spend_events") && m === "POST") { spend.push(...JSON.parse(opts.body)); return J(201, {}); }
  if (url.endsWith("/storage/v1/object/list/backups") && m === "POST") {
    const pre = JSON.parse(opts.body).prefix;
    return J(200, Object.keys(store).filter((k) => k.startsWith("backups/" + pre)).map((k) => ({ name: k.split("/").pop() })).concat([{ name: "../evil.json" }]));
  }
  const info = url.split("/storage/v1/object/info/")[1];
  if (info) return store[info] ? J(200, {}) : J(400, {});
  const path = url.split("/storage/v1/object/")[1];
  if (path && m === "POST") { store[path] = { body: Buffer.from(opts.body), type: opts.headers["Content-Type"] }; return J(200, {}); }
  if (path && m === "GET") return store[path] ? B(store[path].body) : J(400, {});
  return J(404, {});
});
router._setPush(async (subs, p) => { pushes.push(p); return subs.length; });
let now = Date.UTC(2026, 11, 2, 8, 0);
router._setNow(() => now);

const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(3000, 65)]).toString("base64");
const AUD = Buffer.alloc(9000, 7).toString("base64");
const good = (o = {}) => ({ name: " Lerato  Mokoena ", whatsapp: "+27 82 555 1234", email: "Lerato@Mail.test", suburb: "Midrand", gauteng: "yes", car: "yes",
  experience: "3 to 5 years", target: "Most months", current: "Account manager at Vodacom",
  deal: "Closed a R2m fleet tracking deal with a logistics firm after 4 meetings.", meetings: "Call 40 logistics firms a day and walk into business parks.",
  why: "IoT is growing fast and I want uncapped commission.", consent: "on", cv: { data: PDF }, voice: { type: "audio/webm;codecs=opus", data: AUD }, src: "LinkedIn", role: "owner", ...o });

(async () => {
  // ---- pure ----
  const b = buildApp(good(), now);
  check("good application builds", !b.error && b.app && b.app.status === "New", b.error);
  check("name tidied, email lower, phone in Hub format", b.app.name === "Lerato Mokoena" && b.app.email === "lerato@mail.test" && b.app.phone === "082 555 1234");
  check("file names come from day + number hash", /^2026-12-02-[0-9a-f]{12}\.json$/.test(b.app.file) && b.app.cvFile === b.app.file.replace(".json", "-cv.pdf") && b.app.voiceFile.endsWith("-voice.webm"));
  check("source kept and cleaned", b.app.source === "linkedin");
  check("extra fields dropped", !("role" in b.app));
  check("voice is optional", !buildApp(good({ voice: null }), now).error && buildApp(good({ voice: null }), now).app.voiceFile === "");
  for (const [n, o] of [["no name", { name: "" }], ["bad phone", { whatsapp: "12" }], ["bad email", { email: "x@y" }], ["no suburb", { suburb: "" }],
    ["no gauteng answer", { gauteng: "" }], ["no car answer", { car: "maybe" }], ["unknown experience", { experience: "Lots" }], ["unknown target", { target: "x" }],
    ["short answer", { why: "money" }], ["no consent", { consent: "" }], ["no CV", { cv: null }], ["CV not a PDF", { cv: { data: Buffer.from("hello world, not a pdf at all").toString("base64") } }],
    ["CV too big", { cv: { data: Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(2.1 * 1024 * 1024)]).toString("base64") } }],
    ["voice wrong type", { voice: { type: "video/mp4", data: AUD } }], ["voice empty", { voice: { type: "audio/webm", data: Buffer.alloc(10).toString("base64") } }],
    ["bad linkedin", { linkedin: "evil.test/x" }]]) check(`refused: ${n}`, !!buildApp(good(o), now).error);
  const card = DEFAULT_CARD;
  const all8 = card.traits.map((t) => ({ name: t.name, score: 8 }));
  check("score = weighted average × 10", totalOf(card, all8, { car: true, gauteng: true }).total === 80);
  check("no car caps the score at 40 and says why", (() => { const t = totalOf(card, all8, { car: false, gauteng: true }); return t.total === 40 && t.fails[0] === "No own car and licence"; })());
  check("must-haves can be switched off", totalOf({ ...card, mustGauteng: false }, all8, { car: true, gauteng: false }).total === 80);
  check("scorecard: weights clamped 1–5, empty refused", cleanCard({ traits: [{ name: "Grit", weight: 99 }] }).card.traits[0].weight === 5 && !!cleanCard({ traits: [] }).error);

  // ---- over HTTP ----
  const app = express();
  app.use("/api/hire/apply", express.json({ limit: "8mb" }));
  app.use(express.json({ limit: "2mb" }));
  app.use((req, _res, next) => { req.sentivUser = req.get("x-user") || null; next(); });
  app.get("/join", router.page);
  app.use("/api/hire", router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, body, user) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", ...(user ? { "x-user": user } : {}) }, body: JSON.stringify(body) });
  const get = (p, user) => fetch(base + p, { headers: user ? { "x-user": user } : {} });

  const page = await get("/join");
  const html = await page.text();
  check("apply page is served", page.status === 200 && html.includes("Sales Consultant, Gauteng") && html.includes("/api/hire/apply") && html.includes("Why Sentiv, and why now?"));
  check("apply page is not indexed and has a CSP", html.includes("noindex") && /default-src 'self'/.test(page.headers.get("content-security-policy") || ""));

  let r = await post("/api/hire/apply", good({ website: "spam.test" }));
  check("honeypot: accepted, nothing saved", r.status === 200 && !Object.keys(store).length);
  r = await post("/api/hire/apply", good({ email: "nope" }));
  check("bad form: 400 with a plain message", r.status === 400 && /email/.test((await r.json()).error));
  r = await post("/api/hire/apply", good());
  check("good form: 200", r.status === 200, String(r.status));
  await new Promise((ok) => setTimeout(ok, 50));
  const appKey = Object.keys(store).find((k) => k.startsWith("backups/hire-apps/"));
  const saved = appKey && { ...JSON.parse(store[appKey].body.toString()), file: appKey.split("/").pop() };
  check("application saved in hire-apps", !!saved && saved.name === "Lerato Mokoena");
  check("CV + voice saved in hire-files with their types", store[`backups/hire-files/${saved.cvFile}`].type === "application/pdf" && store[`backups/hire-files/${saved.voiceFile}`].type === "audio/webm");
  check("auto-scored after saving", saved.score && saved.score.total === 77 && saved.score.cv === true, JSON.stringify(saved.score && saved.score.total));
  check("AI got the CV as a PDF document + the scorecard", ai[0].messages[0].content[0].type === "document" && ai[0].messages[0].content[1].text.includes("Finds own meetings"));
  check("spend logged for the owner", spend.length === 1 && spend[0].agent_id === "u-owner" && spend[0].task === "Hire: score applicant" && spend[0].usd > 0);
  check("owner pushed with the score", pushes.length === 1 && pushes[0].title.includes("Lerato Mokoena") && pushes[0].body.startsWith("Score 77"), pushes[0] && pushes[0].body);
  r = await post("/api/hire/apply", good());
  check("same number same day: no second file", r.status === 200 && Object.keys(store).filter((k) => k.startsWith("backups/hire-apps/")).length === 1);

  // owner routes
  check("list: needs sign-in", (await get("/api/hire/apps")).status === 401);
  check("list: agents refused", (await get("/api/hire/apps", "u-agent")).status === 403);
  r = await get("/api/hire/apps", "u-owner"); let d = await r.json();
  check("list: owner sees the applicant, evil names skipped", r.status === 200 && d.apps.length === 1 && d.apps[0].file === saved.file || false, JSON.stringify(d).slice(0, 120));
  check("list: stages + questions come back", d.statuses.includes("Ride-along") && d.questions.length === 3);
  r = await post("/api/hire/apps/status", { file: saved.file, status: "Interview", note: "Great energy" }, "u-owner"); d = await r.json();
  check("status: stage + note saved with history", r.status === 200 && d.app.status === "Interview" && d.app.note === "Great energy" && d.app.history.length === 1);
  r = await post("/api/hire/apps/status", { file: saved.file, ride: { rating: 9, notes: "Ran two meetings well" } }, "u-owner"); d = await r.json();
  check("ride-along rating clamped to 5", d.app.ride.rating === 5 && d.app.ride.notes === "Ran two meetings well");
  check("status: unknown stage refused", (await post("/api/hire/apps/status", { file: saved.file, status: "Boss" }, "u-owner")).status === 400);
  check("status: path tricks refused", (await post("/api/hire/apps/status", { file: "../x.json" }, "u-owner")).status === 400);
  check("status: agents refused", (await post("/api/hire/apps/status", { file: saved.file, status: "Hired" }, "u-agent")).status === 403);
  r = await get(`/api/hire/file?file=${saved.file}&kind=cv`, "u-owner");
  check("file: owner gets the CV as a PDF", r.status === 200 && r.headers.get("content-type").startsWith("application/pdf") && Buffer.from(await r.arrayBuffer()).slice(0, 5).toString() === "%PDF-");
  r = await get(`/api/hire/file?file=${saved.file}&kind=voice`, "u-owner");
  check("file: owner gets the voice note", r.status === 200 && r.headers.get("content-type").startsWith("audio/webm"));
  check("file: agents refused", (await get(`/api/hire/file?file=${saved.file}&kind=cv`, "u-agent")).status === 403);
  check("file: unknown kind refused", (await get(`/api/hire/file?file=${saved.file}&kind=json`, "u-owner")).status === 400);

  r = await get("/api/hire/scorecard", "u-owner"); d = await r.json();
  check("scorecard: defaults until edited", d.card.traits.length === 5 && d.card.mustCar === true);
  r = await post("/api/hire/scorecard", { traits: [{ name: "Grit", hint: "Keeps going", weight: 4 }], mustCar: true, mustGauteng: false }, "u-owner"); d = await r.json();
  check("scorecard: saved", r.status === 200 && d.card.traits[0].name === "Grit" && d.card.mustGauteng === false);
  check("scorecard: agents refused", (await post("/api/hire/scorecard", { traits: [{ name: "x1" }] }, "u-agent")).status === 403);
  aiReply = JSON.stringify({ traits: [{ name: "Grit", score: 6, why: "ok" }], summary: "Fine.", flags: ["Job hops"] });
  r = await post("/api/hire/score", { file: saved.file }, "u-owner"); d = await r.json();
  check("rescore uses the new scorecard and keeps the stage", r.status === 200 && d.app.score.total === 60 && d.app.score.traits.length === 1 && d.app.status === "Interview" && d.app.score.flags[0] === "Job hops");
  aiReply = "not json";
  r = await post("/api/hire/score", { file: saved.file }, "u-owner");
  check("rescore: unreadable AI answer is an error, old score kept", r.status === 502 && JSON.parse(store[appKey].body.toString()).score.total === 60);

  // limits: 5 per address in 10 minutes
  aiReply = null;
  let last = 0;
  for (let i = 0; i < 6; i++) { last = (await post("/api/hire/apply", good({ whatsapp: `082 555 10${10 + i}` }))).status; }
  check("6th try from one address in 10 minutes: 429", last === 429, String(last));
  check("health is public and says what is set", (await (await get("/api/hire/health")).json()).ai === true);

  srv.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
