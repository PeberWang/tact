// 线上日志统计：档位分布、字数分布、放行原因、延迟。
// 用法：node eval/stats.mjs [log.jsonl] [--since 2026-11-27]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const sinceIdx = args.indexOf("--since");
const since = sinceIdx >= 0 ? args.splice(sinceIdx, 2)[1] : "";
const file = args[0] || path.join(os.homedir(), ".openclaw/workspace/state/brevity/log.jsonl");
const rows = fs.readFileSync(file, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  .filter((r) => r.source === "plugin" && (!since || r.at >= since));
if (!rows.length) { console.log("没有插件日志：" + file); process.exit(0); }

const count = (xs) => xs.reduce((m, x) => ((m[x ?? "-"] = (m[x ?? "-"] || 0) + 1), m), {});
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : "-"; };
const q = (xs) => `n=${xs.length} p10=${pct(xs, 10)} p50=${pct(xs, 50)} p90=${pct(xs, 90)} max=${pct(xs, 100)}`;

console.log(`日志 ${file}，${rows.length} 条${since ? "（since " + since + "）" : ""}\n`);
console.log("outcome   ", count(rows.map((r) => r.outcome)));
console.log("tier      ", count(rows.filter((r) => r.tier).map((r) => r.tier)));
console.log("reject    ", count(rows.filter((r) => r.rejectReason).map((r) => r.rejectReason.split(":")[0])));
console.log("error     ", count(rows.filter((r) => r.error).map((r) => r.error.slice(0, 40))));
console.log("清洗      ", count(rows.filter((r) => r.hygiene).map((r) => r.hygiene.map((a) => a.split(":")[0]).join("+"))));
console.log("\n字数（原文）", q(rows.filter((r) => r.origLen).map((r) => r.origLen)));
console.log("字数（发出）", q(rows.filter((r) => r.outLen).map((r) => r.outLen)));
// 按实际生效的档统计（short 放不下、按 medium 收下的算 medium）；shadow 行用压缩版字数
const sent = (r) => r.shadowLen ?? r.outLen;
for (const t of ["short", "medium", "long"]) {
  const xs = rows.filter((r) => (r.tierApplied ?? r.tier) === t && sent(r)).map(sent);
  if (xs.length) console.log(`  ${t.padEnd(6)}`, q(xs));
}
const routed = rows.filter((r) => r.outcome === "replace" || r.outcome === "shadow");
if (routed.length) {
  // 分母用清洗后的字数，清洗删掉的不算压缩
  const ratio = routed.map((r) => Math.round((100 * sent(r)) / (r.cleanLen ?? r.origLen)));
  console.log("压缩比 %   ", q(ratio));
}
console.log("\n延迟 ms    ", q(rows.filter((r) => r.outcome !== "bypass").map((r) => r.ms)));
const fails = rows.filter((r) => ["error", "reject"].includes(r.outcome)).length;
const tried = rows.filter((r) => r.outcome !== "bypass").length;
console.log(`放行率（error+reject / 走流程）${fails}/${tried}`);
