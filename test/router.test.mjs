import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createQuestionCache, handleReplyPayload, resolveConfig, validateRewrite, parseJudge } from "../src/router.mjs";

const LONG =
  "明天上午 9:00 在文科楼 302 考试，闭卷，时长 120 分钟。" +
  "需要带学生证和 2B 铅笔。考试范围是第 1 到第 6 章，重点在第 4 章的博弈均衡部分。".repeat(6);

const TMP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tmp");
let stateDir, envFile;
const made = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
beforeEach(() => {
  fs.mkdirSync(TMP, { recursive: true });
  stateDir = fs.mkdtempSync(path.join(TMP, "test-"));
  made.push(stateDir);
  envFile = path.join(stateDir, ".env");
  fs.writeFileSync(envFile, "DEEPSEEK_API_KEY=test-key\n");
  delete process.env.DEEPSEEK_API_KEY;
});

// 行为用例显式开启替换并列出渠道；默认值另有专门用例锁定
function setup(raw = {}, base = { mode: "on", channels: { feishu: "phone" } }) {
  const cfg = resolveConfig({ stateDir, envFile, ...base, ...raw });
  const cache = createQuestionCache(cfg.questionTtlMs);
  cache.put("明天几点考试", { messageId: "om_1", sessionKey: "s1" });
  return { cfg, cache };
}
const ev = (text, extra = {}) => ({ kind: "final", payload: { text }, ...extra });
const ctx = { channelId: "feishu", messageId: "om_1", sessionKey: "s1" };

// 按顺序返回脚本化的模型输出；记录调用次数
function fakeFetch(replies) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const r = replies[calls.length - 1];
    if (r instanceof Error) throw r;
    if (r === "hang") return new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    return { ok: true, json: async () => ({ choices: [{ message: { content: r } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) };
  };
  fn.calls = calls;
  return fn;
}
const logLines = () => {
  const p = path.join(stateDir, "log.jsonl");
  return fs.existsSync(p) ? fs.readFileSync(p, "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};

test("短回复直接放行，不调用模型", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch([]);
  assert.equal(await handleReplyPayload(ev("明早 9 点，文科楼 302。"), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(f.calls.length, 0);
  assert.equal(logLines()[0].outcome, "bypass");
});

test("判 long：放行原文，只调用一次", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch(['{"tier":"long","reason":"用户要细节"}']);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(logLines()[0].tier, "long");
});

test("判 short：替换为压缩版，保留 payload 其他字段", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch(['```json\n{"tier":"short","reason":"只问时间"}\n```', "明天上午 9:00，文科楼 302，闭卷 120 分钟。"]);
  const r = await handleReplyPayload(ev(LONG, { payload: { text: LONG, replyToId: "x" } }), ctx, { cfg, cache, fetchImpl: f });
  assert.equal(r.payload.text, "明天上午 9:00，文科楼 302，闭卷 120 分钟。");
  assert.equal(r.payload.replyToId, "x");
  const log = logLines()[0];
  assert.equal(log.outcome, "replace");
  assert.equal(log.reason, "只问时间");
  assert.ok(!("prob" in log) && !("probs" in log));
});

test("压缩版出现原文没有的数字：拒绝并放行原文", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch(['{"tier":"short","reason":"r"}', "明天上午 10:00 在文科楼 302。"]);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.match(logLines()[0].rejectReason, /new fact/);
});

test("原文不长时判 medium：按 long 放行，不做压缩调用", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch(['{"tier":"medium","reason":"r"}']);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(logLines()[0].tierApplied, "long");
});

test("短版超长或压缩不足：拒绝", () => {
  assert.match(validateRewrite(LONG, LONG.slice(0, 200), 80), /not shorter|over limit/);
  assert.match(validateRewrite("一".repeat(1000), "二".repeat(150), 80), /over limit/);
  assert.equal(validateRewrite("一".repeat(1000), "二".repeat(100), 80), null);
});

test("压缩版指向别处：拒绝", () => {
  assert.equal(validateRewrite(LONG, "明天 9:00 考试，详见完整版。"), "points elsewhere");
});

test("模型报错：放行原文", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch([new Error("ECONNRESET")]);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(logLines()[0].outcome, "error");
});

test("判断器乱答：放行原文", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch(["我觉得短一点好"]);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.throws(() => parseJudge('{"tier":"tiny"}'));
});

test("超时：在 budget 内放行原文", async () => {
  const { cfg, cache } = setup({ budgetMs: 1000 });
  const t0 = Date.now();
  const f = fakeFetch(["hang"]);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.ok(Date.now() - t0 < 2500);
});

test("缺 key：放行原文", async () => {
  const { cfg, cache } = setup({ envFile: path.join(stateDir, "nope") });
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: fakeFetch([]) }), undefined);
});

test("非 final / 非纯文本 / 非目标渠道 / 无对应提问：不处理、不调用、不记日志", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch([]);
  const deps = { cfg, cache, fetchImpl: f };
  assert.equal(await handleReplyPayload({ kind: "block", payload: { text: LONG } }, ctx, deps), undefined);
  assert.equal(await handleReplyPayload(ev(LONG, { payload: { text: LONG, mediaUrl: "a.png" } }), ctx, deps), undefined);
  assert.equal(await handleReplyPayload(ev(LONG, { payload: { text: LONG, isReasoning: true } }), ctx, deps), undefined);
  assert.equal(await handleReplyPayload(ev(LONG), { ...ctx, channelId: "whatsapp" }, deps), undefined);
  assert.equal(await handleReplyPayload(ev(LONG), { channelId: "feishu", messageId: "om_cron" }, deps), undefined);
  assert.equal(f.calls.length, 0);
  assert.equal(logLines().length, 0);
});

test("同一问只路由第一个 final", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch(['{"tier":"long","reason":"r"}']);
  await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f });
  await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f });
  assert.equal(f.calls.length, 1);
});

test("OFF 文件：立即放行", async () => {
  const { cfg, cache } = setup();
  fs.writeFileSync(path.join(stateDir, "OFF"), "");
  const f = fakeFetch([]);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(f.calls.length, 0);
});

test("shadow 模式：照算照记，但发原文", async () => {
  const { cfg, cache } = setup({ mode: "shadow" });
  const f = fakeFetch(['{"tier":"short","reason":"r"}', "明天上午 9:00，文科楼 302。"]);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  const log = logLines()[0];
  assert.equal(log.outcome, "shadow");
  assert.equal(log.shadowText, "明天上午 9:00，文科楼 302。");
});

test("配置完全不写模式：只记录不替换", async () => {
  const { cfg, cache } = setup({}, { channels: { feishu: "phone" } });
  assert.equal(cfg.mode, "shadow");
  const f = fakeFetch(['{"tier":"short","reason":"r"}', "明天上午 9:00，文科楼 302。"]);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(f.calls.length, 2);
  const log = logLines()[0];
  assert.equal(log.outcome, "shadow");
  assert.equal(log.mode, "shadow");
});

test("模式写错（拼写、大小写）：按只记录不替换处理", () => {
  for (const mode of ["shadows", "ON", "true", 1]) assert.equal(resolveConfig({ mode }).mode, "shadow");
});

test("不写渠道名单：哪个渠道都不处理", async () => {
  const { cfg, cache } = setup({}, { mode: "on" });
  assert.deepEqual(cfg.channels, {});
  const f = fakeFetch([]);
  assert.equal(await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(f.calls.length, 0);
  assert.equal(logLines().length, 0);
});

test("criteria.md 改动即时生效", async () => {
  const { cfg, cache } = setup();
  fs.writeFileSync(path.join(stateDir, "criteria.md"), "测试标准-ABC");
  const f = fakeFetch(['{"tier":"long","reason":"r"}']);
  await handleReplyPayload(ev(LONG), ctx, { cfg, cache, fetchImpl: f });
  assert.match(f.calls[0].messages[0].content, /测试标准-ABC/);
});
