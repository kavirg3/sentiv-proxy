// Daily live health check for the Sentiv Hub (13 Oct 2026).
//
// Run by .github/workflows/health.yml every morning. Uses only what anyone on the internet
// can see — no passwords, no secrets — because what it guards is exactly what must stay
// shut to the internet, and what must keep working for the team. Any failure exits 1, the
// GitHub run fails, and GitHub emails the repo owner.
//
// Built after one day surfaced five silent failures: phones running offline practice mode,
// the Vault and AI open to anyone, Euphoria call history unreadable, an invite burned by an
// email scanner, and an input that would not take typing. Each would have been caught here.
//
//   node health-check.js            → prints every check, exits 1 if any failed
const HUB = process.env.HUB_URL || "https://sentiv-sales-hub.pages.dev";
const PROXY = process.env.PROXY_URL || "https://sentiv-proxy-production.up.railway.app";
const SB = process.env.SUPABASE_URL || "https://elvmpugjxnzajvgvhtzh.supabase.co";
// The PUBLIC anon key (it is in the live page too). It must be able to read nothing.
const ANON = process.env.SUPABASE_ANON_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVsdm1wdWdqeG56YWp2Z3ZodHpoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQyMjE2MTgsImV4cCI6MjA5OTc5NzYxOH0.BHl5AtPoU-t2pP7AzDG6IqZ2uKdJtNNZdDbW6MZtUfg";

const results = [];
const check = (area, name, ok, detail = "") => { results.push({ area, name, ok: !!ok, detail }); };
const warn = (area, name, detail) => { results.push({ area, name, ok: true, warn: true, detail }); };
async function get(url, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ }
    return { status: r.status, text, json };
  } catch (e) { return { status: 0, text: String(e.message || e), json: null }; }
  finally { clearTimeout(t); }
}

async function hub() {
  const r = await get(`${HUB}/?healthcheck=${Date.now()}`);
  check("Hub", "live site loads", r.status === 200, `HTTP ${r.status}`);
  const build = (r.text.match(/sentiv-hub-v(\d+) build/) || [])[1];
  check("Hub", "serves a Hub build", !!build, build ? `v${build}` : "no build tag in the page");
  check("Hub", "connects itself to the team (no offline practice mode on new devices)", r.text.includes(PROXY.replace(/^https?:\/\//, "")) && r.text.includes(SB.replace(/^https?:\/\//, "")), "");
}

async function proxy() {
  const h = await get(`${PROXY}/health`);
  check("Server", "proxy is up", h.status === 200 && h.json && h.json.ok, `HTTP ${h.status}`);
  // Must refuse anyone without a sign-in. Each of these answered strangers before 13 Oct.
  const closed = [["POST", "/api/pcloud/list"], ["POST", "/api/pcloud/fetch"], ["POST", "/api/anthropic"], ["GET", "/api/kuration/projects"],
    ["POST", "/api/kuration/rows"], ["POST", "/api/team/invite"], ["GET", "/api/euphoria/calls"], ["POST", "/api/euphoria-originate"],
    ["POST", "/api/vbout-contact"], ["POST", "/api/manyreach-enroll"], ["POST", "/api/repliq-generate"], ["POST", "/api/push/test"], ["POST", "/api/push/remind/test"], ["GET", "/api/push/stats"],
    ["POST", "/api/euphoria/archive/sync"], ["GET", "/api/euphoria/archive/play/1"], ["GET", "/api/euphoria/archive/list"], ["POST", "/api/payfast/cancel"], ["POST", "/api/payfast/email"],
    ["POST", "/api/euphoria/meetings/upload?rec=M1800000000000"], ["GET", "/api/euphoria/meetings/play/1"], ["POST", "/api/euphoria/meetings/transcribe/1"],
    ["POST", "/api/euphoria/tasks/files/upload?fid=F1800000000000&name=a.png"], ["GET", "/api/euphoria/tasks/files/1"], ["DELETE", "/api/euphoria/tasks/files/1"]];
  for (const [m, p] of closed) {
    const r = await get(`${PROXY}${p}`, { method: m, headers: { "Content-Type": "application/json" }, body: m === "GET" ? undefined : "{}" });
    check("Server lock", `${m} ${p} refuses strangers`, r.status === 401, `HTTP ${r.status}`);
  }
  const forged = await get(`${PROXY}/api/anthropic`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer forged.token.value" }, body: "{}" });
  check("Server lock", "a forged sign-in is refused", forged.status === 401, `HTTP ${forged.status}`);

  const eu = await get(`${PROXY}/api/euphoria/health`);
  const e = eu.json || {};
  check("Phones", "Euphoria accepts our key", e.auth === "accepted", e.auth || `HTTP ${eu.status}`);
  check("Phones", "call recordings convert to playable audio", e.mp3 === true, String(e.mp3));
  if (!e.stt) warn("Phones", "call summaries are OFF", "ASSEMBLYAI_API_KEY not set on Railway");
  // Call recordings are copied into pCloud, in a folder agents can't browse from the Vault.
  const ar = await get(`${PROXY}/api/euphoria/archive/health`);
  const arj = ar.json || {};
  check("Phones", "call recordings are archived to pCloud, outside the Vault", arj.ok === true && arj.fenced === true, arj.why || arj.error || `HTTP ${ar.status}`);
  // Meeting recordings (Hub v339) sit beside them under the same fence and 12-month rule.
  check("Meetings", "meeting recordings are kept in pCloud, outside the Vault", !!(arj.meetings && arj.meetings.ok && arj.meetings.fenced), (arj.meetings && arj.meetings.why) || "no meetings block in archive health");
  // Task files (Hub v344): attachments on Add a task, same fence.
  check("Tasks", "task attachments are kept in pCloud, outside the Vault", !!(arj.taskFiles && arj.taskFiles.ok && arj.taskFiles.fenced), (arj.taskFiles && arj.taskFiles.why) || "no taskFiles block in archive health");
  if (arj.meetings && !arj.meetings.stt) warn("Meetings", "meeting transcripts with speaker names are OFF", "ASSEMBLYAI_API_KEY not set on Railway (audio is still kept)");
  check("Phones", "the daily archive sweep only answers this repo's GitHub workflow", arj.sweep === "github-oidc" && arj.sweepRepo === "kavirg3/sentiv-proxy", `${arj.sweep} ${arj.sweepRepo}`);
  const asw = await get(`${PROXY}/api/euphoria/archive/sweep`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  check("Phones", "the archive sweep refuses strangers", asw.status === 401, `HTTP ${asw.status}`);
  const fake = ["eyJhbGciOiJSUzI1NiIsImtpZCI6ImZha2UifQ", Buffer.from(JSON.stringify({ iss: "https://token.actions.githubusercontent.com", aud: "sentiv-proxy-archive", repository: "kavirg3/sentiv-proxy", ref: "refs/heads/main", event_name: "schedule", exp: 9999999999 })).toString("base64url"), "c2ln"].join(".");
  const asf = await get(`${PROXY}/api/euphoria/archive/sweep`, { method: "POST", headers: { Authorization: `Bearer ${fake}` } });
  check("Phones", "the archive sweep refuses a forged GitHub token", asf.status === 401, `HTTP ${asf.status}`);

  const pu = await get(`${PROXY}/api/push/health`);
  const p = pu.json || {};
  check("Notifications", "push alerts can be sent", p.ok && p.vapid && p.supabase && p.sweep, JSON.stringify({ vapid: p.vapid, supabase: p.supabase, sweep: p.sweep }));
  check("Notifications", "deal-won alerts and editable wording are live", p.dealWon === true, String(p.dealWon));
  check("Notifications", "chase-the-quote alerts are on", Array.isArray(p.templates) && p.templates.includes("quote"), JSON.stringify(p.templates));
  // Just restarted (a deploy)? The loops haven't had their first turn yet — not a fault.
  const fresh = p.startedAt && Date.now() - Date.parse(p.startedAt) < 6 * 60e3;
  check("Notifications", "personal reminders are running (every minute)", !!p.reminders && !p.reminders.error && (fresh || (!!p.reminders.lastRun && Date.now() - Date.parse(p.reminders.lastRun) < 10 * 60e3)), JSON.stringify(p.reminders));
  check("Notifications", "the platform watchdog is running", !!p.watchdog && (fresh || (!!p.watchdog.checkedAt && Date.now() - Date.parse(p.watchdog.checkedAt) < 20 * 60e3)), JSON.stringify(p.watchdog));
  if (p.watchdog && Array.isArray(p.watchdog.failing) && p.watchdog.failing.length) warn("Notifications", "the watchdog sees a problem right now", p.watchdog.failing.join(" · "));
  const pal = await get(`${PROXY}/api/push/alert`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ results: [{ area: "x", name: "forged", ok: false }] }) });
  check("Notifications", "only our GitHub workflow can raise a platform alert", pal.status === 401, `HTTP ${pal.status}`);
  const pwk = await get(`${PROXY}/api/push/weekplan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ planned: 1, lines: ["forged"] }) });
  check("Notifications", "only our GitHub workflow can send the Sunday week-plan summary", pwk.status === 401, `HTTP ${pwk.status}`);
  // Phones fetch notification pictures with no sign-in: the route must answer (404 for an
  // unknown picture), not 401 — and never serve a file outside its own folder.
  const pimg = await get(`${PROXY}/api/push/img/won-000000000000.jpg`);
  check("Notifications", "notification pictures are reachable by phones", pimg.status === 404, `HTTP ${pimg.status}`);

  // Digital Rewards invoices: the client's invoice page is public but opens only with the
  // invoice's own secret key; card payments need the PAYFAST_* keys and the rw_payments table.
  const pf = await get(`${PROXY}/api/payfast/health`);
  const pfj = pf.json || {};
  check("Invoices", "Payfast route is up", pf.status === 200, `HTTP ${pf.status}`);
  if (pf.status === 200 && !pfj.configured) warn("Invoices", "card payments are OFF", "PAYFAST_MERCHANT_ID / _KEY / _PASSPHRASE not set on Railway");
  if (pf.status === 200 && pfj.sandbox) warn("Invoices", "Payfast is in TEST mode", "PAYFAST_SANDBOX is set on Railway — no real money moves");
  if (pf.status === 200 && pfj.configured && !pfj.ledger) warn("Invoices", "the payment log is missing", "apply supabase-migration-rw-payments.sql");
  if (pfj.configured) check("Invoices", "Payfast accepts our keys", pfj.auth !== "refused" && pfj.form !== "refused", `ping ${pfj.auth} · form ${pfj.form}`);
  // Hub v388: the monthly invoice job (runs hourly inside the proxy).
  if (pf.status === 200 && pfj.mail === false) warn("Invoices", "invoice emails are OFF", "RESEND_API_KEY / RW_MAIL_FROM not set on Railway — invoices are sent by hand");
  if (pf.status === 200 && pfj.monthly && pfj.monthly.ok === false) warn("Invoices", "the monthly invoice job failed its last run", `at ${pfj.monthly.at}`);
  const pfi = await get(`${PROXY}/api/payfast/i/nobody/nothing/0000000000000000`);
  check("Invoices", "an invoice link with the wrong key opens nothing", pfi.status === 404, `HTTP ${pfi.status}`);

  // Digital Rewards website form: public by design, so it must refuse other websites and
  // bare scripts (no Origin) and must not save anything for them.
  const wl = await get(`${PROXY}/api/rewards/health`);
  const wlj = (wl.json && wl.json.webLead) || {};
  check("Website form", "web-lead route is up", wl.status === 200, `HTTP ${wl.status}`);
  if (wl.status === 200 && !wlj.open) warn("Website form", "the website form is OFF", "WEBLEAD_ORIGINS not set on Railway");
  const wlPost = (origin) => get(`${PROXY}/api/rewards/web-lead`, { method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ name: "Health Check", business: "Health Check", type: "Other", branches: 1, email: "health@example.com", whatsapp: "0820000000", consent: "on" }) });
  const wlRefused = (r) => r.status === 403 || r.status === 503;
  const wl1 = await wlPost("https://not-our-website.example");
  check("Website form", "another website cannot post a lead", wlRefused(wl1), `HTTP ${wl1.status}`);
  const wl2 = await wlPost("");
  check("Website form", "a script with no website cannot post a lead", wlRefused(wl2), `HTTP ${wl2.status}`);
  const paPost = await get(`${PROXY}/api/rewards/partner-apply`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://not-our-website.example" },
    body: JSON.stringify({ name: "Health Check", city: "Durban", experience: "1 to 3 years", car: "yes", email: "health@example.com", whatsapp: "0820000000", consent: "on" }) });
  check("Website form", "another website cannot send a partner application", wlRefused(paPost), `HTTP ${paPost.status}`);
  const rfPost = await get(`${PROXY}/api/rewards/referrer`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://not-our-website.example" },
    body: JSON.stringify({ name: "Health Check", whatsapp: "0820000000", consent: "on" }) });
  check("Website form", "another website cannot make a referral link", wlRefused(rfPost), `HTTP ${rfPost.status}`);
  const cbPost = await get(`${PROXY}/api/rewards/card-brief`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://not-our-website.example" },
    body: JSON.stringify({ business: "Health Check", contact: "Health Check", whatsapp: "0820000000", consent: true }) });
  check("Website form", "another website cannot send a card setup form", wlRefused(cbPost), `HTTP ${cbPost.status}`);
  const mgList = await get(`${PROXY}/api/boomerang/companies/main/managers`);
  check("Website form", "client staff (Boomerang managers) cannot be read without signing in", mgList.status === 401, `HTTP ${mgList.status}`);
  const auList = await get(`${PROXY}/api/boomerang/automations?leadId=health-check`);
  check("Website form", "loyalty card automations cannot be read without signing in", auList.status === 401, `HTTP ${auList.status}`);
  const asCtx = await get(`${PROXY}/api/boomerang/assist/context?leadId=health-check`);
  check("Website form", "loyalty card Ask AI cannot be read without signing in", asCtx.status === 401, `HTTP ${asCtx.status}`);
  const cdLink = await get(`${PROXY}/api/rewards/client-dash/link?leadId=health-check`);
  check("Website form", "client dashboard links cannot be made without signing in", cdLink.status === 401, `HTTP ${cdLink.status}`);
  const cdBad = await get(`${PROXY}/api/rewards/dash/health-check/${"0".repeat(32)}`);
  check("Website form", "client dashboard route is up and refuses a wrong key", cdBad.status === 404, `HTTP ${cdBad.status}`);
  const cdReq = await get(`${PROXY}/api/rewards/dash/health-check/${"0".repeat(32)}/request`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ goal: "Something else", note: "health check" }) });
  check("Website form", "client dashboard campaign requests refuse a wrong key", cdReq.status === 404, `HTTP ${cdReq.status}`);
  const ckBad = await get(`${PROXY}/api/rewards/dash/health-check/${"0".repeat(32)}/checkin`);
  check("Website form", "client monthly check-in form refuses a wrong key", ckBad.status === 404, `HTTP ${ckBad.status}`);
  const ckPics = await get(`${PROXY}/api/rewards/client-dash/checkin-photos?leadId=health-check&month=2026-12`);
  check("Website form", "monthly check-in photos cannot be seen without signing in", ckPics.status === 401, `HTTP ${ckPics.status}`);
  const cbList = await get(`${PROXY}/api/rewards/card-briefs`);
  check("Website form", "card setup forms cannot be read without signing in", cbList.status === 401, `HTTP ${cbList.status}`);
  const paList = await get(`${PROXY}/api/rewards/partner-apps`);
  check("Website form", "partner applications cannot be read without signing in", paList.status === 401, `HTTP ${paList.status}`);

  // Sales consultant hiring (Hub v385): public apply page + apply route, owner-only everything else.
  const jn = await get(`${PROXY}/join`);
  check("Hiring", "the apply page (/join) is up", jn.status === 200, `HTTP ${jn.status}`);
  const hh = await get(`${PROXY}/api/hire/health`);
  const hhj = hh.status === 200 ? await hh.json().catch(() => ({})) : {};
  check("Hiring", "hire route is up", hh.status === 200, `HTTP ${hh.status}`);
  if (hh.status === 200 && !hhj.ai) warn("Hiring", "applicants are not being scored", "ANTHROPIC_API_KEY not set on Railway");
  const haBad = await get(`${PROXY}/api/hire/apply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Health Check" }) });
  check("Hiring", "an incomplete application is refused", haBad.status === 400, `HTTP ${haBad.status}`);
  for (const [path, what] of [["/api/hire/apps", "applicants"], ["/api/hire/scorecard", "the scorecard"], ["/api/hire/file?file=2026-01-01-000000000000.json&kind=cv", "CVs"]]) {
    const r = await get(`${PROXY}${path}`);
    check("Hiring", `${what} cannot be read without signing in`, r.status === 401, `HTTP ${r.status}`);
  }

  // Snooze on an alert (Hub v347): open to the service worker, but only for a device that is
  // a saved push subscription. A made-up device must be refused, never queued.
  const sz = await get(`${PROXY}/api/push/snooze`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/health-check-not-a-device", title: "Health check" }) });
  check("Push", "snooze route is up and refuses an unknown device", sz.status === 404, `HTTP ${sz.status}`);

  const ku = await get(`${PROXY}/api/kuration/health`);
  check("Lead research", "Kuration route is up", ku.status === 200, `HTTP ${ku.status}`);
  const wa = await get(`${PROXY}/api/whatsapp/health`);
  check("WhatsApp", "WhatsApp route is up", wa.status === 200, `HTTP ${wa.status}`);
  // The webhooks must stay reachable AND keep checking their signatures.
  const wh = await get(`${PROXY}/api/whatsapp/webhook`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  check("WhatsApp", "inbound webhook rejects unsigned messages", wh.status === 401 && /signature/i.test(wh.text), `HTTP ${wh.status}`);
  const kh = await get(`${PROXY}/api/kuration/webhook`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  check("Lead research", "Kuration webhook rejects unsigned calls", kh.status === 401 && /signature/i.test(kh.text), `HTTP ${kh.status}`);
}

async function database() {
  const au = await get(`${SB}/auth/v1/health`, { headers: { apikey: ANON } });
  check("Database", "sign-in service is up", au.status === 200, `HTTP ${au.status}`);
  // With only the public key, every table must give back NOTHING. A row here means a
  // security rule was dropped or loosened.
  const tables = ["leads", "documents", "profiles", "team_settings", "user_state", "usage_events", "spend_events", "wa_inbound", "tenders",
    "tender_chunks", "recordings", "todos", "referrals", "partners", "network", "meetings", "push_subscriptions", "push_log", "deleted_rows",
    "places_usage", "company_registry", "rw_payments"];
  for (const t of tables) {
    const r = await get(`${SB}/rest/v1/${t}?select=*&limit=1`, { headers: { apikey: ANON, Authorization: `Bearer ${ANON}` } });
    const leaked = r.status === 200 && Array.isArray(r.json) && r.json.length > 0;
    check("Data lock", `public key reads nothing from ${t}`, !leaked, leaked ? "ROWS RETURNED" : `HTTP ${r.status}`);
  }
  for (const fn of ["usage_devices", "team_readiness", "sign_out_sessions", "push_coverage", "setter_booked_deals", "recently_deleted_leads"]) {
    const r = await get(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, "Content-Type": "application/json" }, body: fn === "sign_out_sessions" ? JSON.stringify({ p_ids: ["00000000-0000-0000-0000-000000000000"] }) : "{}" });
    const leaked = r.status === 200 && ((Array.isArray(r.json) && r.json.length > 0) || (typeof r.json === "number" && r.json > 0));
    check("Data lock", `public key can't use ${fn}()`, !leaked, `HTTP ${r.status}`);
  }
  // Daily lead feed (17 Oct 2026): spends Google money, so strangers and the anon key must
  // be refused — for a run and for the counts.
  for (const [name, body, key] of [["run", "{}", ANON], ["counts", '{"status":true}', ANON], ["forged token run", "{}", "a.b.c"]]) {
    const r = await get(`${SB}/functions/v1/lead-feed`, { method: "POST", headers: { apikey: ANON, Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body });
    check("Lead feed", `refuses ${name} without sign-in`, r.status === 401, `HTTP ${r.status}`);
  }
}

(async () => {
  await hub();
  await proxy();
  await database();
  const failed = results.filter((r) => !r.ok);
  const warns = results.filter((r) => r.warn);
  let area = "";
  for (const r of results) {
    if (r.area !== area) { area = r.area; console.log(`\n${area}`); }
    console.log(`  ${r.warn ? "WARN" : r.ok ? "ok  " : "FAIL"}  ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  console.log(`\n${results.length - warns.length - failed.length} ok · ${warns.length} warning(s) · ${failed.length} FAILED`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [`## Sentiv Hub daily health — ${failed.length ? `❌ ${failed.length} problem(s)` : "✅ all good"}`, "",
      ...failed.map((r) => `- ❌ **${r.area}:** ${r.name} — ${r.detail}`), ...warns.map((r) => `- ⚠️ **${r.area}:** ${r.name} — ${r.detail}`), "",
      `${results.length} checks run.`].join("\n");
    require("fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  }
  await reportToProxy();
  process.exit(failed.length ? 1 : 0);
})();

// v239 — hand every result to the proxy, which buzzes the owner's phone at once if anything
// failed (and "Fixed" when it passes again). Proves it is this workflow with a GitHub-signed
// token, so nobody else can raise or clear an alert. Run locally there is no token: skipped.
// If the proxy itself is down this can't reach it — GitHub's failure email still goes out.
async function reportToProxy() {
  const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL, reqTok = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqTok) { console.log("\n(alert phone: skipped — not running in GitHub Actions)"); return; }
  try {
    const idt = await fetch(`${reqUrl}&audience=sentiv-proxy-archive`, { headers: { Authorization: `Bearer ${reqTok}` } }).then((r) => r.json());
    const r = await get(`${PROXY}/api/push/alert`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${idt.value}` },
      body: JSON.stringify({ results: results.filter((x) => !x.warn).map(({ area, name, ok, detail }) => ({ area, name, ok, detail })) }) });
    console.log(`\nalert phone: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  } catch (e) { console.log(`\nalert phone: could not reach the proxy — ${e.message || e}`); }
}
