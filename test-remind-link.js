// Reminder with its own link (Google Calendar, 2 Dec 2026): button + {tomorrow} + safety.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://x.supabase.co";
const R = require("./push-routes");
let ok = 0, bad = 0;
const t = (name, c) => { if (c) ok++; else { bad++; console.log("FAIL", name); } };
// 21:00 SAST on 2 Dec 2026 = 19:00Z
const now = Date.parse("2026-12-02T19:00:30Z");
const base = { id: "plancal1", text: "Plan tomorrow", time: "21:00", date: "2026-12-02", repeat: "daily", created: Date.parse("2026-12-02T10:00:00Z") };
const due = R._remindersDue([{ ...base, link: "https://calendar.google.com/calendar/r/day/{tomorrow}", linkLabel: "Open calendar" }], now);
t("due once", due.length === 1);
t("tomorrow filled", due[0].link === "https://calendar.google.com/calendar/r/day/2026/12/03");
t("label kept", due[0].linkLabel === "Open calendar");
// month/year roll-over
const nye = R._remindersDue([{ ...base, date: "2026-12-01", link: "https://c.example/{tomorrow}" }], Date.parse("2026-12-31T19:00:30Z"));
t("year roll", nye[0].link === "https://c.example/2027/01/01");
t("default label", nye[0].linkLabel === "Open link");
// unsafe links dropped
t("http dropped", !R._remindersDue([{ ...base, link: "http://evil.example" }], now)[0].link);
t("js dropped", !R._remindersDue([{ ...base, link: "javascript:alert(1)" }], now)[0].link);
t("quote dropped", !R._remindersDue([{ ...base, link: "https://a.example/\"x" }], now)[0].link);
// payload
const p = R._remindPayload(due[0], {});
t("first button link", p.actions[0].action === "link" && p.actions[0].title === "Open calendar");
t("second Done", p.actions[1].action === "snooze");
t("links.link", p.links.link === due[0].link);
t("ext", p.ext === due[0].link);
t("sticky", p.sticky === true);
t("hub url kept", /^https:\/\//.test(p.url));
// no link = unchanged
const q = R._remindPayload({ id: "r", text: "x", time: "09:00" }, {});
t("plain unchanged", q.actions[0].action === "open" && !q.ext && !(q.links && q.links.link));
// Digital Rewards brand
const dr = R._remindersDue([{ ...base, brand: "rewards", link: "https://c.example/{tomorrow}" }], now);
t("brand kept", dr[0].brand === "rewards");
const dp = R._remindPayload(dr[0], { remind: { title: "Owner title" } });
t("DR icon", dp.brand === "rewards");
t("DR title", dp.title === "Digital Rewards");
t("no brand = Sentiv", !R._remindersDue([base], now)[0].brand && !R._remindPayload(R._remindersDue([base], now)[0], {}).brand);
t("other brand ignored", !R._remindersDue([{ ...base, brand: "evil" }], now)[0].brand);
console.log(`${ok} ok, ${bad} failed`);
process.exit(bad ? 1 : 0);
