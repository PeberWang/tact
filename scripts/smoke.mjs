// 真实调用 deepseek 的端到端冒烟：不经网关、不碰飞书，日志写进临时目录。
// 用法：node scripts/smoke.mjs [--state <dir>]   （默认用 examples/criteria.md）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createQuestionCache, handleReplyPayload, resolveConfig } from "../src/router.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
fs.mkdirSync(path.join(here, "..", "tmp"), { recursive: true });
const stateDir = fs.mkdtempSync(path.join(here, "..", "tmp", "smoke-"));
fs.copyFileSync(path.join(here, "..", "examples", "criteria.md"), path.join(stateDir, "criteria.md"));
// 冒烟要走到替换那一步，所以显式开启；默认值（只记录不替换、不列渠道）由单测锁定
const cfg = resolveConfig({ stateDir, mode: "on", channels: { feishu: "phone" } });

const reply =
  "明天的期中考试在上午 9:00 开始，地点是文科楼 302，闭卷，时长 120 分钟。\n\n" +
  "需要带学生证和 2B 铅笔，计算器不允许带。考试范围是第 1 到第 6 章，老师在最后一节课强调了第 4 章的纳什均衡与子博弈精炼，" +
  "这部分大概会占 40 分左右。复习建议：先把第 4 章课后题重做一遍，再过一遍第 2 章的期望效用推导；" +
  "如果时间紧，第 6 章的拍卖部分可以只看结论。考场一般提前 15 分钟开放，建议 8:40 前到。";
const cases = [
  { q: "明天几点考试", expect: "short" },
  { q: "把考试范围和复习重点都详细说一下，我要排复习计划", expect: "long" },
];

let ok = 0;
for (const [i, c] of cases.entries()) {
  const cache = createQuestionCache(cfg.questionTtlMs);
  cache.put(c.q, { messageId: "smoke" + i });
  const t0 = Date.now();
  const r = await handleReplyPayload({ kind: "final", payload: { text: reply } }, { channelId: "feishu", messageId: "smoke" + i }, { cfg, cache, logger: console });
  const log = fs.readFileSync(path.join(stateDir, "log.jsonl"), "utf-8").trim().split("\n").at(-1);
  const rec = JSON.parse(log);
  const pass = rec.outcome !== "error" && (rec.tier === c.expect || (c.expect === "short" && rec.tier === "medium"));
  ok += pass ? 1 : 0;
  console.log(`\n[${pass ? "PASS" : "CHECK"}] 问：${c.q}`);
  console.log(`  outcome=${rec.outcome} tier=${rec.tier} reason=${rec.reason} ${Date.now() - t0}ms ${rec.origLen}→${rec.outLen} 字`);
  if (r?.payload) console.log("  发出：" + r.payload.text);
  if (rec.rejectReason) console.log("  拒绝原因：" + rec.rejectReason + "（已放行原文）");
}
console.log(`\n${ok}/${cases.length} 符合预期；日志：${stateDir}/log.jsonl`);
