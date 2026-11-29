// ============================================================================
// SENTIV BACKEND — CLIENT DASHBOARD (Digital Rewards)   Hub v368, 29 Nov 2026
//
// Each Digital Rewards client gets a private link to their own live numbers instead of a
// monthly report: digitalrewards.co.za/my-card#d=<lead id>&k=<key>. The page asks this server;
// the server checks the key, reads the client's card in their own Boomerang sub-account
// (lead.cardStrategy) and the owner's Results box (lead.results), and answers with numbers only.
//
// The key is an HMAC of "<lead id>:<v>" with a server secret (CLIENT_DASH_SECRET, or one derived
// from SUPABASE_SERVICE_KEY). The Hub keeps lead.clientDash = { on, v, at }: a new link bumps v,
// which kills the old one; on:false turns the page off. Nothing here is ever written.
//
//   GET /api/rewards/client-dash/link?leadId=&v=   owner, own Rewards deal → { url }
//   GET /api/rewards/dash/:leadId/:key             PUBLIC (key + origin list + per-IP limit) → the numbers
//
// Cached 10 minutes per deal, so a client refreshing all day costs a handful of Boomerang calls.
// ============================================================================
const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const bmr = require("./boomerang-routes");
const { bm, keyFor, loadLead, isOwner, autoState, autoRow, autoStats, AUTO_IDS } = bmr.internals;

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
function limited(req) {
  const xff = String(req.get("x-forwarded-for") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ip = req.get("x-real-ip") || xff[xff.length - 1] || req.ip || "?";
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 600e3);
  if (recent.length >= 40) { hits.set(ip, recent); return true; }
  recent.push(now); hits.set(ip, recent);
  if (hits.size > 3000) hits.delete(hits.keys().next().value);
  return false;
}
router._reset = () => { hits.clear(); cache.clear(); };

const cache = new Map();  // leadId → { until, v, out }
const NOPE = "This link isn't working. Ask Digital Rewards for a new one.";
router.get("/dash/:leadId/:key", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (limited(req)) return res.status(429).json({ error: "Too many refreshes. Try again in a few minutes." });
  const leadId = String(req.params.leadId || "").slice(0, 80), key = String(req.params.key || "");
  if (!/^[0-9a-f]{32}$/.test(key)) return res.status(404).json({ error: NOPE });
  try {
    const row = await loadLead(leadId);
    const lead = row && row.data;
    const d = dashOf(lead);
    if (!lead || lead.business !== "rewards" || !d || d.on === false || !sameKey(key, sign(leadId, d.v))) return res.status(404).json({ error: NOPE });
    const hit = cache.get(leadId);
    // Refresh skips the cache, but never more than once a minute per deal.
    if (hit && hit.until > Date.now() && hit.v === d.v && (req.query.fresh !== "1" || hit.until - Date.now() > 9 * 60e3)) return res.json(hit.out);
    const out = await dashData(lead);
    cache.set(leadId, { until: Date.now() + 10 * 60e3, v: d.v, out });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    res.json(out);
  } catch (e) {
    console.log("client dash failed", JSON.stringify({ lead: leadId, error: String(e.message || e).slice(0, 200) }));
    res.status(502).json({ error: "Couldn't load your numbers right now. Try again in a minute." });
  }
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

async function dashData(lead, now = Date.now()) {
  const cs = lead.cardStrategy || {};
  const res = lead.results && typeof lead.results === "object" ? lead.results : {};
  const base = res.baseline && typeof res.baseline === "object" ? res.baseline : null;
  const months = (Array.isArray(res.months) ? res.months : []).filter((m) => m && /^\d{4}-\d{2}$/.test(m.m || "")).sort((a, b) => a.m.localeCompare(b.m));
  const out = { business: String(lead.company || "Your business").slice(0, 80), updatedAt: now, ready: false };
  out.google = googleOf(base, months);
  const avgSpend = base && num(base.spend) > 0 ? num(base.spend) : null;
  if (!cs.templateId) return out;

  const k = await keyFor(cs.companyId || "main");
  const tid = encodeURIComponent(cs.templateId);
  const ctx = { k, tid };
  const m0 = monthStart(now), m1 = monthStart(now, 1), d30 = now - 30 * 864e5;
  const rewardsBetween = async (a, b) => {
    const r = await bm(`/templates/${tid}/statistics/rewards?startDate=${sastDay(a)}&endDate=${sastDay(b)}`, {}, k);
    if (!r.ok) return null;
    return ((r.body && r.body.data) || []).reduce((s, x) => s + num(x.redeemed), 0);
  };
  const [cards, ops, st, stats, pushes, rwThis, rwLast] = await Promise.all([
    pages(`/cards?templateId=${tid}`, k, 10),
    safe(pages(`/operations?templateId=${tid}&startDate=${utcDay(Math.min(m1, d30))}`, k, 20), null),
    safe(autoState(ctx), null),
    safe(autoStats(ctx), null),
    safe(pages(`/pushes?templateId=${tid}&startDate=${utcDay(d30)}`, k, 5), []),
    safe(rewardsBetween(m0, now), null),
    safe(rewardsBetween(m1, m0 - 1), null),
  ]);
  const tpl = (st && st.tpl) || {};
  out.ready = true;
  out.card = { name: tpl.name || cs.templateName || "", type: tpl.type || "stamp", stampsForReward: num(tpl.mechanics && tpl.mechanics.stampsForReward) || null,
    live: cs.status === "live" || tpl.isActive === true, installLink: tpl.installLink || cs.installLink || "", qrLink: tpl.qrLink || cs.qrLink || "" };

  // Members
  const live = cards.filter((c) => c && !/delet/i.test(String(c.status || "")));
  const at = (s) => Date.parse(s || "") || 0;
  const byId = new Map(live.map((c) => [c.id, c]));
  out.members = {
    total: live.length,
    thisMonth: live.filter((c) => at(c.createdAt) >= m0).length,
    lastMonth: live.filter((c) => at(c.createdAt) >= m1 && at(c.createdAt) < m0).length,
    inWallet: live.filter((c) => /install/i.test(String(c.status || ""))).length,
  };

  // Visits (from the activity log): one visit = one card at one minute, whatever events it made.
  if (ops) {
    const visits = new Map();   // key → { t, card, spend }
    let stampsThis = 0, stampsLast = 0;
    ops.forEach((o) => {
      const name = String(o.eventName || ""), t = at(o.createdAt);
      if (!t || !o.cardId || EARN_SKIP.test(name) || o.source === "auto") return;
      const earn = /(stamp|point|cashback|purchase)/i.test(name) && /(earn|add|accru|made)/i.test(name) && num(o.amount) > 0;
      const visit = /visit/i.test(name);
      if (!earn && !visit) return;
      if (earn && /stamp/i.test(name)) { if (t >= m0) stampsThis += num(o.amount); else if (t >= m1) stampsLast += num(o.amount); }
      const key = `${o.cardId}|${Math.floor(t / 60e3)}`;
      const v = visits.get(key) || { t, card: o.cardId, spend: 0 };
      v.spend = Math.max(v.spend, num(o.purchaseSum));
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
  }

  // Rewards
  out.rewards = { claimedThisMonth: rwThis, claimedLastMonth: rwLast, waiting: live.reduce((s, c) => s + num(c.balance && c.balance.numberRewardsUnused), 0) };

  // Where members came from
  const src = new Map();
  live.forEach((c) => { const n = sourceName(c.utmSource); const x = src.get(n) || { name: n, total: 0, thisMonth: 0 }; x.total++; if (at(c.createdAt) >= m0) x.thisMonth++; src.set(n, x); });
  out.sources = [...src.values()].sort((a, b) => b.total - a.total).slice(0, 8);

  // Automatic messages + one-off campaigns (30 days)
  if (st) {
    out.automations = AUTO_IDS.map((id) => autoRow(st, id, stats && stats.sentBy)).filter((x) => x.on || x.sent)
      .map((x) => ({ id: x.id, title: TITLES[x.id] || x.id, on: !!x.on, sent: x.id === "smart" ? null : num(x.sent) }));
  }
  if (stats) out.pushes = { sent: stats.sent, cameBack: stats.cameBack, rewards: stats.rewards, days: stats.days };
  out.campaigns = pushes.filter((p) => p && p.type !== "auto" && num(p.deliveredAmount) > 0)
    .map((p) => ({ at: at(p.scheduledAt || p.createdAt), message: String(p.message || "").slice(0, 200), sent: num(p.deliveredAmount) }))
    .sort((a, b) => b.at - a.at).slice(0, 5);

  // Best customers and the ones who've gone quiet
  const score = (c) => ({ visits: num(c.countVisits), stamps: num(c.balance && c.balance.numberStampsTotal), rewards: num(c.totalRewardsEarned) });
  out.regulars = live.map((c) => ({ c, s: score(c) })).filter((x) => x.s.visits || x.s.stamps)
    .sort((a, b) => b.s.visits - a.s.visits || b.s.stamps - a.s.stamps).slice(0, 10)
    .map(({ c, s }) => ({ name: shortName(c), visits: s.visits || null, stamps: s.stamps, rewards: s.rewards, last: at(c.lastStampEarnedAt) || null }));
  const quiet = live.filter((c) => at(c.lastStampEarnedAt) && at(c.lastStampEarnedAt) < d30).sort((a, b) => at(a.lastStampEarnedAt) - at(b.lastStampEarnedAt));
  out.quiet = { count: quiet.length, list: quiet.slice(0, 8).map((c) => ({ name: shortName(c), last: at(c.lastStampEarnedAt) })),
    neverBack: live.filter((c) => !at(c.lastStampEarnedAt) && at(c.createdAt) && at(c.createdAt) < d30).length };
  return out;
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
