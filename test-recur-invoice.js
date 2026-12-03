// node test-recur-invoice.js — Hub v388 repeating monthly invoices (payfast-routes.js billRun)
// against a fake Supabase. No network, no timers.
process.env.RW_BILL_RUN_MS = "0";
process.env.SUPABASE_URL = "https://sb.test"; process.env.SUPABASE_SERVICE_KEY = "SVC";
const router = require("./payfast-routes");
const { billRun, billDue, monthName } = router;
const fails = []; const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };

const OWNER = "u-owner";
const at = (iso) => Date.parse(`${iso}T08:00:00Z`);   // 10:00 SAST
const recur = (o = {}) => ({ on: true, lines: [{ d: "Regulars package — {month}", amt: 1490 }, { d: "Google profile care", amt: "250" }], from: "2026-12", at: at("2026-12-01"), ...o });
const fresh = () => ({
  settings: { rwSettings: { billing: { prefix: "DR-", nextNo: 3, terms: 7, vatOn: false } } },
  leads: {
    A: { id: "A", agent_id: OWNER, data: { business: "rewards", stage: "Closed Won", company: "Café A", billing: { day: 5, recur: recur() }, invoices: [{ id: "i1", no: "DR-0007", kind: "monthly", period: "2026-12", total: 1740 }], activities: [] } },
    B: { id: "B", agent_id: OWNER, data: { business: "rewards", stage: "Closed Won", company: "Bakery B", billing: { day: 1, recur: recur({ on: false }) }, invoices: [] } },
    C: { id: "C", agent_id: OWNER, data: { business: "rewards", stage: "Closed Won", company: "Cancelled C", cancelledAt: 1, billing: { day: 1, recur: recur() }, invoices: [] } },
  },
  pushes: [], patches: 0,
});
let db = fresh();
const J = (status, body) => ({ ok: status < 300, status, json: async () => body });
const match = (data, url) => {
  if (url.includes("data->>business=eq.rewards") && data.business !== "rewards") return false;
  if (url.includes("data->>stage=eq.Closed%20Won") && data.stage !== "Closed Won") return false;
  if (url.includes("data->billing->recur->>on=eq.true") && !(data.billing && data.billing.recur && data.billing.recur.on === true)) return false;
  if (url.includes("data->>invoices=not.is.null") && !data.invoices) return false;
  return true;
};
router._setFetch(async (url, opts = {}) => {
  const m = (opts.method || "GET").toUpperCase();
  if (url.includes("/team_settings?")) return J(200, [{ rwSettings: db.settings.rwSettings }]);
  if (url.includes("/profiles?")) return J(200, [{ id: OWNER }]);
  if (url.includes("/push_subscriptions?")) return J(200, [{ endpoint: "https://push.test/1", p256dh: "k", auth: "a" }]);
  if (url.includes("/leads?") && m === "PATCH") {
    const id = decodeURIComponent(/id=eq\.([^&]+)/.exec(url)[1]);
    db.leads[id].data = JSON.parse(opts.body).data; db.patches++;
    return J(204, null);
  }
  if (url.includes("/leads?id=eq.")) {
    const id = decodeURIComponent(/id=eq\.([^&]+)/.exec(url)[1]);
    return J(200, db.leads[id] ? [JSON.parse(JSON.stringify(db.leads[id]))] : []);
  }
  if (url.includes("/leads?select=inv:")) return J(200, Object.values(db.leads).filter((r) => match(r.data, url)).map((r) => ({ inv: r.data.invoices })));
  if (url.includes("/leads?select=id,agent_id,data")) return J(200, Object.values(db.leads).filter((r) => match(r.data, url)).map((r) => JSON.parse(JSON.stringify(r))));
  return J(404, {});
});
router._setBillPush(async (subs, payload) => { db.pushes.push(payload); return subs.length; });

(async () => {
  check("month name", monthName("2027-01") === "January 2027", monthName("2027-01"));

  // 1. Before the billing day: nothing.
  let r = await billRun(at("2027-01-04"));
  check("before the billing day nothing is made", r.ok && r.made.length === 0 && db.patches === 0, JSON.stringify(r));

  // 2. On the billing day: one invoice, right shape, next number, push sent.
  r = await billRun(at("2027-01-05"));
  const a = db.leads.A.data;
  const inv = a.invoices[a.invoices.length - 1];
  check("billing day makes one invoice", r.made.length === 1 && a.invoices.length === 2, JSON.stringify(r.made));
  check("number continues past the highest used", inv.no === "DR-0008", inv.no);
  check("month filled into the line", inv.lines[0].d === "Regulars package — January 2027", inv.lines[0].d);
  check("total = both repeat lines", inv.total === 1740 && inv.sub === 1740 && inv.vat === 0, String(inv.total));
  check("kind monthly for the month", inv.kind === "monthly" && inv.period === "2027-01" && inv.auto === true);
  check("due = date + terms", inv.date === "2027-01-05" && inv.due === "2027-01-12", `${inv.date} → ${inv.due}`);
  check("has a 32-hex key for the pay link", /^[0-9a-f]{32}$/.test(inv.key));
  check("card amount set (auto not off)", inv.recur === 1740);
  check("activity on the deal", /DR-0008 made automatically for January 2027/.test(a.activities[0].summary), a.activities[0].summary);
  check("owner pushed with a link to the deal", db.pushes.length === 1 && /DR-0008/.test(db.pushes[0].title) && /lead=A/.test(db.pushes[0].url) && /tap to send/.test(db.pushes[0].body), JSON.stringify(db.pushes[0]));
  check("switched-off and cancelled deals left alone", db.leads.B.data.invoices.length === 0 && db.leads.C.data.invoices.length === 0);

  // 3. Runs again the same month (hourly): no duplicate.
  r = await billRun(at("2027-01-05") + 3600e3);
  r = await billRun(at("2027-01-20"));
  check("no second invoice the same month", db.leads.A.data.invoices.length === 2 && db.pushes.length === 1);

  // 4. VAT on, exclusive.
  db = fresh(); db.settings.rwSettings.billing = { prefix: "DR-", nextNo: 50, terms: 0, vatOn: true, vatIncl: false };
  await billRun(at("2027-01-05"));
  const v = db.leads.A.data.invoices[1];
  check("VAT added on top when prices exclude it", v.sub === 1740 && v.vat === 261 && v.total === 2001 && v.no === "DR-0050", `${v.no} ${v.sub}/${v.vat}/${v.total}`);

  // 5. Switched on after this month's billing day: starts next month.
  db = fresh(); db.leads.A.data.invoices = []; db.leads.A.data.billing.recur = recur({ from: "2026-12", at: at("2026-12-10") });
  r = await billRun(at("2026-12-12"));
  check("switched on after the billing day: not back-billed this month", r.made.length === 0);
  r = await billRun(at("2027-01-05"));
  check("…and made next month", r.made.length === 1 && r.made[0].no === "DR-0003", JSON.stringify(r.made));

  // 6. A voided invoice for the month does not count; a once-off does not count.
  db = fresh(); db.leads.A.data.invoices = [{ id: "v", no: "DR-0001", kind: "monthly", period: "2027-01", voidAt: 1 }, { id: "o", no: "DR-0002", kind: "once", period: "" }];
  check("void / once-off invoices don't block the month", billDue(db.leads.A.data, { day: 1, prefix: "DR-", nextNo: 1, terms: 7 }, "2027-01-05"));

  // 7. Card on file: push says so. auto off: no card amount.
  db = fresh(); db.leads.A.data.billing.sub = { token: "tok-0001", status: "active" }; db.leads.A.data.billing.auto = false;
  await billRun(at("2027-01-05"));
  check("card on file: push says it pays itself", /card on file pays it/.test(db.pushes[0].body), db.pushes[0].body);
  check("auto off: no card amount on the invoice", db.leads.A.data.invoices[1].recur === 0);

  // 8. Deal changed between the list and the write (Hub raised it meanwhile): skipped.
  db = fresh();
  const orig = db.leads.A;
  let calls = 0;
  router._setFetch((f => async (url, opts) => {
    if (url.includes("/leads?id=eq.A") && (opts.method || "GET") === "GET") { calls++; orig.data.invoices.push({ id: "h", no: "DR-0009", kind: "monthly", period: "2027-01" }); }
    return f(url, opts);
  })(async (url, opts = {}) => {
    const m = (opts.method || "GET").toUpperCase();
    if (url.includes("/team_settings?")) return J(200, [{ rwSettings: db.settings.rwSettings }]);
    if (url.includes("/leads?id=eq.")) return J(200, [JSON.parse(JSON.stringify(db.leads.A))]);
    if (url.includes("/leads?select=inv:")) return J(200, [{ inv: db.leads.A.data.invoices }]);
    if (url.includes("/leads?select=id,agent_id,data")) return J(200, [JSON.parse(JSON.stringify(db.leads.A))]);
    if (m === "PATCH") { db.patches++; return J(204, null); }
    return J(200, []);
  }));
  r = await billRun(at("2027-01-05"));
  check("re-reads the deal before writing and skips if the Hub made it", calls === 1 && r.made.length === 0 && db.patches === 0);

  // 9. Supabase down: throws (caught by the timer), no write.
  router._setFetch(async () => J(500, {}));
  let threw = false; try { await billRun(at("2027-01-05")); } catch (e) { threw = true; }
  check("database error is thrown to the timer, nothing written", threw);

  console.log(fails.length ? `\n${fails.length} FAILED` : "\nall passed");
  process.exit(fails.length ? 1 : 0);
})();
