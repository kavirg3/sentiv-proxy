// node test-boomerang-managers.js — staff (managers) inside a client's sub-account, fake Boomerang + Supabase. Hub v362.
process.env.BOOMERANG_API_KEY = "AGENCY-KEY";
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
const express = require("express");
const router = require("./boomerang-routes");
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };
const roles = { "u-owner": "owner", "u-rep": "agent" };
const mgrs = { "SUB-900": [{ id: 1, fullName: "Owner Login", email: "o@x.co", isActive: true, permissions: [] }], "AGENCY-KEY": [] };
let seatsLeft = 1; const calls = [];
const J = (status, body) => ({ ok: status < 300, status, json: async () => body });
router._setFetch(async (url, opts = {}) => {
  const m = (opts.method || "GET").toUpperCase(); const k = (opts.headers || {})["X-API-Key"];
  calls.push({ url, m, k, body: opts.body });
  if (url.startsWith("https://sb.test/rest/v1/profiles")) { const id = decodeURIComponent(url.match(/id=eq\.([^&]+)/)[1]); return J(200, roles[id] ? [{ role: roles[id] }] : []); }
  const p = url.replace("https://api.digitalwallet.cards/api/v2", "");
  if (p.startsWith("/companies?")) return k === "AGENCY-KEY" ? J(200, { data: [{ id: 900, name: "Café Sola Gratia", apiKey: "SUB-900" }, { id: 901, name: "No Key", apiKey: null }], meta: { totalItems: 2 } }) : J(401, {});
  if (!mgrs[k]) return J(401, { message: "API key is invalid" });
  if (p.startsWith("/locations")) return J(200, { data: [{ id: 31, name: "Kyalami", display: true, templateIds: [] }] });
  if (p.startsWith("/managers") && m === "GET") return J(200, { data: mgrs[k] });
  if (p === "/managers" && m === "POST") {
    const b = JSON.parse(opts.body);
    if (mgrs[k].some((x) => x.email === b.email)) return J(422, { message: "This phone/email is already used" });
    if (seatsLeft <= 0) return J(422, { message: "Managers limit reached" });
    seatsLeft--; const x = { id: 100 + mgrs[k].length, ...b, permissions: ["scan"] }; mgrs[k].push(x); return J(201, { data: x });
  }
  if (p.startsWith("/managers/") && m === "DELETE") { const id = Number(p.split("/")[2]); mgrs[k] = mgrs[k].filter((x) => x.id !== id); return J(200, { data: { id } }); }
  return J(404, {});
});

(async () => {
  const app = express(); app.use(express.json());
  app.use((req, _r, next) => { req.sentivUser = req.get("x-user") || null; next(); });
  app.use("/api/boomerang", router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/boomerang`;
  const go = (path, { user = "u-owner", method = "GET", body } = {}) => fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(user ? { "x-user": user } : {}) }, body: body ? JSON.stringify(body) : undefined });
  try {
    check("rep refused", (await go("/companies/900/managers", { user: "u-rep" })).status === 403);
    check("bad id refused", (await go("/companies/abc/managers")).status === 400);
    const l = await (await go("/companies/900/managers")).json();
    check("lists staff + branches with the sub-account's key", l.managers.length === 1 && l.locations[0].name === "Kyalami" && calls.some((c) => c.url.includes("/managers") && c.k === "SUB-900"), JSON.stringify(l));
    check("no key on a sub-account → plain message", /no API key/.test((await (await go("/companies/901/managers")).json()).error || ""));
    check("needs a name", (await go("/companies/900/managers", { method: "POST", body: { fullName: "", email: "a@b.co" } })).status === 400);
    check("needs an email", /email/.test((await (await go("/companies/900/managers", { method: "POST", body: { fullName: "Sipho", email: "" } })).json()).error));
    check("bad phone refused", (await go("/companies/900/managers", { method: "POST", body: { fullName: "Sipho", email: "s@x.co", phone: "12" } })).status === 400);
    calls.length = 0;
    const a = await go("/companies/900/managers", { method: "POST", body: { fullName: "  Sipho <b>Dlamini</b> ", email: "Sipho@X.co", phone: "082 123 4567", locationId: 31, password: "hack" } });
    const aj = await a.json();
    const sent = JSON.parse(calls.find((c) => c.m === "POST").body);
    check("adds in the sub-account", a.status === 200 && aj.manager && aj.manager.email === "sipho@x.co", JSON.stringify(aj));
    check("sends sign-in email, SA defaults, no password", sent.sendRegistrationEmail === true && sent.countryCode === "ZA" && sent.timezone === "Africa/Johannesburg" && sent.phone === "27821234567" && sent.locationId === 31 && !("password" in sent) && !/[<>]/.test(sent.fullName), JSON.stringify(sent));
    const dup = await (await go("/companies/900/managers", { method: "POST", body: { fullName: "Again", email: "sipho@x.co" } })).json();
    check("duplicate email → plain message", /already has a login/.test(dup.error || ""), dup.error);
    const full = await (await go("/companies/900/managers", { method: "POST", body: { fullName: "Third", email: "t@x.co" } })).json();
    check("seat limit → plain message", /no free staff seats/.test(full.error || ""), full.error);
    check("main account uses the agency key", (await go("/companies/main/managers")).status === 200 && calls.some((c) => c.k === "AGENCY-KEY" && c.url.includes("/managers")));
    const d = await go(`/companies/900/managers/${aj.manager.id}`, { method: "DELETE" });
    check("removes", d.status === 200 && !mgrs["SUB-900"].some((x) => x.id === aj.manager.id));
    check("remove refuses a bad id", (await go("/companies/900/managers/x1", { method: "DELETE" })).status === 400);
  } finally { srv.close(); }
  console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join("; ")}` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
