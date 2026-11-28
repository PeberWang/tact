import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createQuestionCache, handleReplyPayload, resolveConfig, validateRewrite, parseJudge, sanitizeReply, deliverables } from "../src/router.mjs";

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
    const [content, finish] = typeof r === "string" ? [r, "stop"] : [r.content, r.finish];
    return { ok: true, json: async () => ({ choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) };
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

// ---------- 出站清洗（2026-11-28 线上事故：文件说明回显 + "Sent." 草稿泄漏） ----------
const CAPTION = "讲义第三版，补了第二章。\nnotes_v3.pdf";
const BODY = "第三版改好了，第二章补上了均衡的证明，仍是十页。\n\n要不要把附录也一起压进正文，你定。";
const LEAK = 'Sent. Reply with what changed.\n\nNote: chapter two now has the proof.\n\nAsk if he wants the appendix merged.';
const DIRTY = `${CAPTION}\n${CAPTION}\n${CAPTION}\n${LEAK}${BODY}`;

test("清洗：多次回显 + 草稿泄漏，只留正文", () => {
  const c = sanitizeReply(DIRTY);
  assert.equal(c.text, BODY);
  assert.deepEqual(c.actions, ["echo:3x2", "leak:" + LEAK.length]);
});

test("清洗：只回显一次、后面跟 Sent. 草稿", () => {
  const c = sanitizeReply(`${CAPTION}\n${LEAK}${BODY}`);
  assert.equal(c.text, BODY);
  assert.equal(c.actions[0], "echo:1");
});

test("清洗：正常回复一律不动", () => {
  for (const t of [
    LONG,
    BODY,
    "Now that the build is green, 可以合并了。\n下一步是发版。",
    "Sent. 邮件已经发出去了",                       // Sent. 后没有英文草稿与分界
    `${CAPTION}\n\n${BODY}`,                         // 单次出现、没有 Sent.
    "收到。\n收到。",                                // 整条只有重复：清洗后不剩内容，原样发
    `${CAPTION}\n${CAPTION}`,
    `邮件已经发给王老师了。\n${LEAK}${BODY}`,         // 只出现一次的前缀不是文件名：不当回显
  ]) {
    const c = sanitizeReply(t);
    assert.equal(c.text, t, t);
    assert.deepEqual(c.actions, []);
  }
});

test("清洗：英文引号后接中文不算分界，分界落在句号粘中文处", () => {
  const draft = 'Sent. Draft: "网站改好了" then details.';
  const c = sanitizeReply(draft + BODY);
  assert.equal(c.text, BODY);
  assert.deepEqual(c.actions, ["leak:" + draft.length]);
});

test("清洗：找不到句号粘中文的分界，只删回显不动正文", () => {
  // 回显后正文以英文开头、没有 Sent.
  const body1 = "PDF 已发，第三版补了证明。\n\n要不要把附录也一起压进正文，你定。";
  assert.equal(sanitizeReply(`${CAPTION}\n${CAPTION}\n${body1}`).text, body1);
  // 有 Sent.，但正文以英文开头，粘不上中文
  const body2 = "Sent. Keep short.PDF 已发，第三版补了证明，仍是十页，要不要压附录你定。";
  const c = sanitizeReply(`${CAPTION}\n${CAPTION}\n${body2}`);
  assert.equal(c.text, body2);
  assert.deepEqual(c.actions, ["echo:2x2"]);
});

test("带回显的回复判 long：on 模式发清洗版，日志记 hygiene", async () => {
  const { cfg, cache } = setup();
  const text = `${CAPTION}\n${CAPTION}\n${LEAK}${LONG}`;
  const f = fakeFetch(['{"tier":"long","reason":"r"}']);
  const r = await handleReplyPayload(ev(text), ctx, { cfg, cache, fetchImpl: f });
  assert.equal(r.payload.text, LONG);
  assert.doesNotMatch(f.calls[0].messages[0].content, /Sent\.|notes_v3/); // 判断器看到的也是清洗版
  const log = logLines()[0];
  assert.equal(log.outcome, "keep");
  assert.deepEqual(log.hygiene, ["echo:2x2", "leak:" + LEAK.length]);
  assert.equal(log.outLen, [...LONG].length);
});

test("带回显的回复：模型出错时发清洗版；shadow 模式发原文", async () => {
  let { cfg, cache } = setup();
  const text = `${CAPTION}\n${CAPTION}\n${LEAK}${LONG}`;
  let r = await handleReplyPayload(ev(text), ctx, { cfg, cache, fetchImpl: fakeFetch([new Error("ECONNRESET")]) });
  assert.equal(r.payload.text, LONG);
  assert.equal(logLines()[0].outcome, "error");
  ({ cfg, cache } = setup({ mode: "shadow" }));
  r = await handleReplyPayload(ev(text), ctx, { cfg, cache, fetchImpl: fakeFetch([new Error("x")]) });
  assert.equal(r, undefined);
});

test("清洗后够短：不调模型，直接发清洗版", async () => {
  const { cfg, cache } = setup();
  const f = fakeFetch([]);
  const r = await handleReplyPayload(ev(DIRTY), ctx, { cfg, cache, fetchImpl: f });
  assert.equal(r.payload.text, BODY);
  assert.equal(f.calls.length, 0);
  assert.equal(logLines()[0].outcome, "bypass");
});

// ---------- 成品保留与校验误伤 ----------
const SENTENCE = "Rebuilt the review queue so every upload has one owner and one audit record.";
const WITH_DELIVERABLE = "改好了，下面这句可以直接贴进简历。\n\n" + SENTENCE + "\n\n" +
  "中文意思是重建了审核队列，每次上传只有一个负责人和一条审计记录。动词放在最前面，读者一眼就能看到你做了什么。".repeat(5);

test("成品：只认英文开头、几乎不夹中文的整行", () => {
  assert.deepEqual(deliverables(WITH_DELIVERABLE), [SENTENCE]);
  const pad = "这里是足够长的中文说明，用来越过二十个汉字的门槛。";
  assert.deepEqual(deliverables(pad + "\n如果还想更硬，可以把 closing the second path they took 换成 with no way around it."), []);
  assert.deepEqual(deliverables(SENTENCE), []); // 英文为主的回复不适用
  // 清洗漏网的草稿：英文行前面不是中文引语，不当成品锁死
  assert.deepEqual(deliverables(LEAK.replace("Note:", "Note: the proof in chapter two now covers every case") + BODY), []);
});

test("压缩版删掉或译掉成品：拒绝；换引号、并列表不算丢", () => {
  assert.match(validateRewrite(WITH_DELIVERABLE, "改好了，句子写的是重建审核队列、一个负责人、一条审计记录。"), /dropped deliverable/);
  assert.equal(validateRewrite(WITH_DELIVERABLE, "改好了，可以直接贴：\n" + SENTENCE), null);
  const quoted = WITH_DELIVERABLE.replace(SENTENCE, `"${SENTENCE}"`);
  assert.equal(validateRewrite(quoted, "改好了，可以直接贴：" + SENTENCE.slice(0, -1) + "。"), null);
});

test("英文专名不分大小写但按词边界；URL 遇到反引号、引号和中文即截断", () => {
  const orig = "链接放的是 github.com/PeberWang/docket，预览在 `http://127.0.0.1:5000/?edit=1`，浏览器里已打开，记得 commit。" + "其余说明。".repeat(30);
  assert.equal(validateRewrite(orig, "链接放的是 GitHub 上的 docket。"), null);
  assert.equal(validateRewrite(orig, "预览 “http://127.0.0.1:5000/?edit=1”，已打开。"), null);
  assert.match(validateRewrite(orig, "预览 http://127.0.0.1:6000/，已打开。"), /new fact/);
  assert.match(validateRewrite(orig, "这是 MIT 的项目。"), /new fact: MIT/);
});

test("压缩输出被 max_tokens 截断：拒绝", async () => {
  const { cfg, cache } = setup();
  const half = "改好了，下面这句可以直接贴进简历。\n\n" + SENTENCE + "\n\n中文意思是重建了审核队列，每次上传只有一个负责人和一条审计记录。动词放在最前面";
  const f = fakeFetch(['{"tier":"short","reason":"r"}', { content: half, finish: "length" }]);
  assert.equal(await handleReplyPayload(ev(WITH_DELIVERABLE), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(logLines()[0].rejectReason, "truncated");
});

test("成品占大半篇幅：按 long 放行，不做压缩调用", async () => {
  const { cfg, cache } = setup();
  const text = "可以直接贴的版本如下，两段都按你的意思改过了，直接复制即可。\n\n" + (SENTENCE + " ").repeat(4).trim() + "\n\n" + (SENTENCE + " ").repeat(4).trim();
  const f = fakeFetch(['{"tier":"short","reason":"r"}']);
  assert.equal(await handleReplyPayload(ev(text), ctx, { cfg, cache, fetchImpl: f }), undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(logLines()[0].tierApplied, "long");
});

test("short 放不下成品但够得上 medium：按 medium 收下", async () => {
  const { cfg, cache } = setup();
  const kept = "改好了，下面这句可以直接贴进简历。\n\n" + SENTENCE +
    "\n\n中文意思是重建了审核队列，每次上传只有一个负责人和一条审计记录。动词放在最前面，读者一眼就能看到你做了什么。";
  assert.ok([...kept].length > cfg.shortMaxChars * 1.5);
  const f = fakeFetch(['{"tier":"short","reason":"r"}', kept]);
  const r = await handleReplyPayload(ev(WITH_DELIVERABLE), ctx, { cfg, cache, fetchImpl: f });
  assert.equal(r.payload.text, kept);
  const log = logLines()[0];
  assert.equal(log.outcome, "replace");
  assert.equal(log.tierApplied, "medium");
});
