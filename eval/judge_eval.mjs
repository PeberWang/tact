// 选档准确率：对人工标注集跑判断器，输出准确率、混淆矩阵、逐条分歧。
// 标注集 JSONL，每行 {"question","reply","channel"?,"gold":"short|medium|long"}
// 用法：node eval/judge_eval.mjs [golden.jsonl] [--criteria path]
//   默认 eval/golden.sample.jsonl + ~/.openclaw/workspace/state/brevity/criteria.md（不存在则用 examples/criteria.md）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TIERS, buildJudgePrompt, parseJudge, readKey, resolveConfig } from "../src/router.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const ci = args.indexOf("--criteria");
let critPath = ci >= 0 ? args.splice(ci, 2)[1] : path.join(os.homedir(), ".openclaw/workspace/state/brevity/criteria.md");
if (!fs.existsSync(critPath)) critPath = path.join(here, "..", "examples", "criteria.md");
const file = args[0] || path.join(here, "golden.sample.jsonl");
const items = fs.readFileSync(file, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const cfg = resolveConfig({});
const key = readKey(cfg.envFile);
const criteria = fs.readFileSync(critPath, "utf-8");

const matrix = Object.fromEntries(TIERS.map((g) => [g, Object.fromEntries([...TIERS, "error"].map((p) => [p, 0]))]));
let hit = 0;
for (const it of items) {
  let pred = "error", reason = "";
  try {
    const res = await fetch(cfg.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: cfg.model, temperature: 0, max_tokens: 80, messages: [{ role: "user",
        content: buildJudgePrompt({ criteria, question: it.question, device: it.channel || "phone", reply: it.reply }) }] }),
    });
    const j = parseJudge((await res.json()).choices[0].message.content);
    pred = j.tier; reason = j.reason;
  } catch (e) { reason = String(e.message || e); }
  matrix[it.gold][pred]++;
  if (pred === it.gold) hit++;
  else console.log(`✗ gold=${it.gold} pred=${pred}  ${it.question.slice(0, 30)} — ${reason}`);
}
console.log(`\ncriteria: ${critPath}\n准确率 ${hit}/${items.length} = ${((100 * hit) / items.length).toFixed(1)}%`);
console.log("\n混淆矩阵（行=gold，列=pred）");
console.log("        " + [...TIERS, "error"].map((p) => p.padStart(7)).join(""));
for (const g of TIERS) console.log(g.padEnd(8) + [...TIERS, "error"].map((p) => String(matrix[g][p]).padStart(7)).join(""));
