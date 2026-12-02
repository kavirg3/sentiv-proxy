// node test-vault-open.js — Vault Open/preview (2 Dec 2026). pCloud locks getfilelink to the
// asking IP, so /link now returns a signed proxy URL and /open streams the bytes (with Range).
// Fakes pCloud's API by stubbing fetch; the content host is a real local server.
const http = require("http");
const express = require("express");
const fails = [];
const check = (n, c, d = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? " — " + d : ""}`); if (!c) fails.push(n); };
const FILE = Buffer.from("%PDF-1.4 hello vault " + "x".repeat(1000));
const host = http.createServer((req, res) => {
  if (req.headers["x-from"] !== "proxy") { res.writeHead(410); return res.end("This link was generated for another IP address."); }
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
  if (m) { const a = +m[1], b = m[2] ? +m[2] : FILE.length - 1; res.writeHead(206, { "Content-Range": `bytes ${a}-${b}/${FILE.length}`, "Content-Length": b - a + 1, "Accept-Ranges": "bytes" }); return res.end(FILE.subarray(a, b + 1)); }
  res.writeHead(200, { "Content-Length": FILE.length, "Accept-Ranges": "bytes" }); res.end(FILE);
});
(async () => {
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
  const HOST = `127.0.0.1:${host.address().port}`;
  process.env.PCLOUD_TOKEN = "tok"; process.env.PCLOUD_ROOT = "10"; process.env.PUBLIC_URL = "";
  const realFetch = global.fetch;
  const parents = { "555": "10", "777": "99" }; // 555 inside the vault, 777 outside
  global.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "eapi.pcloud.com") {
      const id = u.searchParams.get("fileid"), m = u.pathname.slice(1);
      const j = (o) => new Response(JSON.stringify(o));
      if (m === "checksumfile") return j(parents[id] ? { result: 0, metadata: { name: "Sentiv CAD_FAQ.pdf", contenttype: "application/pdf", parentfolderid: parents[id] } } : { result: 2009, error: "File not found." });
      if (m === "listfolder") { const f = u.searchParams.get("folderid"); return j({ result: 0, metadata: { parentfolderid: f === "99" ? "0" : "0" } }); }
      if (m === "getfilelink") return j({ result: 0, hosts: [HOST], path: "/dl" });
      return j({ result: 1, error: "?" });
    }
    if (u.host === HOST) return realFetch(`http://${HOST}${u.pathname}`, { ...opts, headers: { ...(opts.headers || {}), "x-from": "proxy" } });
    return realFetch(url, opts);
  };
  const app = express(); app.use(express.json()); app.use("/api/pcloud", require("./pcloud-routes"));
  const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const B = `http://127.0.0.1:${srv.address().port}`;
  const post = async (p, b) => { const r = await realFetch(B + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }); return { s: r.status, j: await r.json() }; };

  const l = await post("/api/pcloud/link", { fileid: 555 });
  check("/link answers 200 with a proxy URL", l.s === 200 && /\/api\/pcloud\/open\/555\/\d+\/[0-9a-f]{32}$/.test(l.j.url || ""), JSON.stringify(l.j));
  check("/link no longer hands out the pCloud host", !(l.j.url || "").includes(HOST));
  check("/link refuses a file outside the vault", (await post("/api/pcloud/link", { fileid: 777 })).s === 403);
  check("/link refuses a non-numeric id", (await post("/api/pcloud/link", { fileid: "1/../2" })).s === 400);
  const path = new URL(l.j.url).pathname;
  const gate = /^\/api\/pcloud\/open\/\d+\/\d+\/[0-9a-f]{32}$/;
  check("server.js public-route regex matches the URL", gate.test(path));
  check("server.js source carries that regex", require("fs").readFileSync("server.js", "utf8").includes(String.raw`/^\/api\/pcloud\/open\/\d+\/\d+\/[0-9a-f]{32}$/`));
  let r = await realFetch(B + path);
  const body = Buffer.from(await r.arrayBuffer());
  check("/open streams the whole file", r.status === 200 && body.equals(FILE), `${r.status} ${body.length}`);
  check("/open says application/pdf + inline", r.headers.get("content-type") === "application/pdf" && /^inline/.test(r.headers.get("content-disposition") || ""), `${r.headers.get("content-type")} | ${r.headers.get("content-disposition")}`);
  r = await realFetch(B + path, { headers: { Range: "bytes=0-7" } });
  check("/open passes Range through (206)", r.status === 206 && (await r.text()) === "%PDF-1.4" && /^bytes 0-7\//.test(r.headers.get("content-range") || ""));
  const [, , , , id, exp, sig] = path.split("/");
  const bad = sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0");
  check("/open refuses a forged signature", (await realFetch(`${B}/api/pcloud/open/${id}/${exp}/${bad}`)).status === 403);
  check("/open refuses the signature on another file", (await realFetch(`${B}/api/pcloud/open/777/${exp}/${sig}`)).status === 403);
  check("/open refuses a stretched expiry", (await realFetch(`${B}/api/pcloud/open/${id}/${+exp + 99999}/${sig}`)).status === 403);
  srv.close(); host.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : "\nALL PASS");
  process.exit(fails.length ? 1 : 0);
})();
