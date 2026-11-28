// 从线上日志导出待标注集（需在 logText:true 下运行过）。
// 输出 JSONL：{question, reply, pred, reason, shown, gold:""}；把 gold 填上 short|medium|long 后交给 judge_eval.mjs。
// 用法：node eval/export_labels.mjs [log.jsonl] [out.jsonl]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeReply } from "../src/router.mjs";

const src = process.argv[2] || path.join(os.homedir(), ".openclaw/workspace/state/brevity/log.jsonl");
const out = process.argv[3] || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tmp", "to_label.jsonl");
const rows = fs.readFileSync(src, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  .filter((r) => r.source === "plugin" && r.origText && r.tier);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, rows.map((r) => JSON.stringify({
  // 判断器线上看的是清洗版，重判也用清洗版（旧日志没有 hygiene 字段，统一再洗一遍）
  at: r.at, question: r.question, reply: sanitizeReply(r.origText).text, pred: r.tier, reason: r.reason,
  shown: r.outText || r.shadowText || null, gold: "",
})).join("\n") + "\n", "utf-8");
console.log(`导出 ${rows.length} 条 → ${out}`);
