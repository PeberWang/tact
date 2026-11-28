// brevity-router 核心：纯逻辑，不依赖 openclaw，便于单测。
// 任何异常都由 handleReplyPayload 吞掉并返回 undefined（= 放行原文）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TIERS = ["short", "medium", "long"];
const TARGET = {
  short: (n) => `1–3 句，不超过 ${n} 字，只留回答这一问所必需的结论`,
  medium: (n) => `不超过 ${n} 字，保留结论和关键理由，删掉铺垫、重复和与这一问无关的内容`,
};
const DEFAULT_CRITERIA =
  "用户要的是结论时选最短。明确要过程、推导、细节时选最长。移动端默认比桌面短一档。追问细一点后加一档。无法行动的长回答一律降档。宁可短，不可啰嗦。";
const POINTER_RE = /(详见|见上文|见下文|展开说|完整版|长版|短版|更多细节|如需(更多|详细|展开))/;

// 默认值一律取保守的一侧：不写、写错都不得改动用户看到的正文。
// 只有显式写 mode:"on" 且渠道在 channels 里，才会替换回复。
export function resolveConfig(raw = {}) {
  const home = os.homedir();
  const expand = (p) => (p.startsWith("~") ? path.join(home, p.slice(1)) : p);
  return {
    mode: ["on", "shadow", "off"].includes(raw.mode) ? raw.mode : "shadow",
    channels: raw.channels && typeof raw.channels === "object" ? raw.channels : {},
    bypassChars: Number.isFinite(raw.bypassChars) ? raw.bypassChars : 200,
    shortMaxChars: Number.isFinite(raw.shortMaxChars) ? raw.shortMaxChars : 100,
    mediumMinChars: Number.isFinite(raw.mediumMinChars) ? raw.mediumMinChars : 350,
    budgetMs: Number.isFinite(raw.budgetMs) ? raw.budgetMs : 8000,
    model: raw.model || "deepseek-chat",
    baseUrl: raw.baseUrl || "https://api.deepseek.com",
    stateDir: expand(raw.stateDir || "~/.openclaw/workspace/state/brevity"),
    envFile: expand(raw.envFile || "~/.openclaw/.env"),
    questionTtlMs: Number.isFinite(raw.questionTtlMs) ? raw.questionTtlMs : 5 * 60 * 1000,
    logText: raw.logText === true, // 评估期打开：日志里额外存原文与压缩版，供人工标注
  };
}

// ---------- 提问缓存（message_received → reply_payload_sending） ----------
export function createQuestionCache(ttlMs, max = 500) {
  const byKey = new Map();
  const prune = (now) => {
    for (const [k, v] of byKey) if (now - v.at > ttlMs) byKey.delete(k);
    while (byKey.size > max) byKey.delete(byKey.keys().next().value);
  };
  return {
    put(question, { messageId, sessionKey }, now = Date.now()) {
      prune(now);
      const rec = { question, at: now, used: false };
      if (messageId) byKey.set("m:" + messageId, rec);
      if (sessionKey) byKey.set("s:" + sessionKey, rec);
    },
    // 取出并标记已用：同一问只路由第一个 final
    take({ messageId, sessionKey }, now = Date.now()) {
      prune(now);
      const rec = (messageId && byKey.get("m:" + messageId)) || (sessionKey && byKey.get("s:" + sessionKey));
      if (!rec || rec.used) return null;
      rec.used = true;
      return rec.question;
    },
  };
}

// ---------- 文件 ----------
let criteriaCache = { path: "", mtime: 0, text: "" };
export function readCriteria(stateDir) {
  const p = path.join(stateDir, "criteria.md");
  try {
    const st = fs.statSync(p);
    if (criteriaCache.path !== p || criteriaCache.mtime !== st.mtimeMs) {
      criteriaCache = { path: p, mtime: st.mtimeMs, text: fs.readFileSync(p, "utf-8") };
    }
    return criteriaCache.text.trim() || DEFAULT_CRITERIA;
  } catch {
    return DEFAULT_CRITERIA;
  }
}

export function isKilled(stateDir) {
  return fs.existsSync(path.join(stateDir, "OFF"));
}

export function readKey(envFile) {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  const txt = fs.readFileSync(envFile, "utf-8");
  for (const line of txt.split(/\r?\n/)) {
    if (line.startsWith("DEEPSEEK_API_KEY=")) return line.slice("DEEPSEEK_API_KEY=".length).trim().replace(/^["']|["']$/g, "");
  }
  throw new Error("no DEEPSEEK_API_KEY");
}

export function appendLog(stateDir, rec) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.appendFileSync(path.join(stateDir, "log.jsonl"), JSON.stringify(rec) + "\n", "utf-8");
  } catch {
    /* 日志失败不影响发送 */
  }
}

// ---------- 模型调用 ----------
async function chat({ cfg, key, fetchImpl, signal, prompt, maxTokens }) {
  const res = await fetchImpl(cfg.baseUrl.replace(/\/$/, "") + "/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: cfg.model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
      max_tokens: maxTokens,
    }),
    signal,
  });
  if (!res.ok) throw new Error("deepseek http " + res.status);
  const out = await res.json();
  const text = out?.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new Error("deepseek empty");
  return { text: text.trim(), usage: out.usage || null };
}

export function buildJudgePrompt({ criteria, question, device, reply }) {
  return (
    "你在为一个 personal AI 助手决定回复长度。助手一次只给一个回答，不做可展开的多层。\n" +
    "档位：short = 1–3 句只给结论；medium = 结论加关键理由；long = 原文照发。\n" +
    "只能从原文降档或保持，不能要求补充内容。\n\n" +
    "选择标准\n" + criteria + "\n\n" +
    "用户这一问\n" + (question || "（未知）") + "\n\n" +
    "设备\n" + device + "\n\n" +
    "助手原文（" + [...reply].length + " 字）\n" + reply + "\n\n" +
    '只输出 JSON：{"tier":"short|medium|long","reason":"一句话理由"}。不要概率，不要多余文字。'
  );
}

export function parseJudge(text) {
  const clean = text.replace(/```json|```/g, "").trim();
  const m = clean.match(/\{[\s\S]*\}/);
  const obj = JSON.parse(m ? m[0] : clean);
  if (!TIERS.includes(obj.tier)) throw new Error("bad tier: " + String(obj.tier));
  return { tier: obj.tier, reason: String(obj.reason || "").slice(0, 200) };
}

export function targetChars(tier, origLen, cfg) {
  return tier === "short" ? cfg.shortMaxChars : Math.max(cfg.shortMaxChars * 2, Math.round(origLen * 0.5));
}

export function buildRewritePrompt({ tier, question, reply, limit }) {
  return (
    "把下面这条助手回复压缩成 " + tier + " 档：" + TARGET[tier](limit) + "。\n" +
    "硬性规则：\n" +
    "1. 只能删减、合并、改写原文已有的信息，不得新增任何事实、数字、链接、名字或建议。\n" +
    "2. 结果必须独立可读：不得出现「详见」「展开」「完整版」「如需更多」之类指向别处的话。\n" +
    "3. 保持原文的语气和人称，结论放最前。\n" +
    "4. 直接输出压缩后的正文，不要任何前言、标签或引号。\n\n" +
    "用户这一问\n" + (question || "（未知）") + "\n\n原文\n" + reply
  );
}

// 机械校验：短版的硬事实必须在原文里出现过
const FACT_RES = [/https?:\/\/[^\s)）]+/g, /\d+(?:[.:：\/-]\d+)*%?/g, /[A-Za-z][A-Za-z0-9_.+-]{2,}/g];
export function validateRewrite(original, rewritten, limit = Infinity) {
  const out = rewritten.trim();
  if (!out) return "empty";
  const n = [...out].length;
  if (n > [...original].length * 0.85) return "not shorter";
  if (n > limit * 1.5) return "over limit: " + n + ">" + limit;
  if (POINTER_RE.test(out) && !POINTER_RE.test(original)) return "points elsewhere";
  for (const re of FACT_RES) {
    for (const tok of out.match(re) || []) {
      if (!original.includes(tok)) return "new fact: " + tok.slice(0, 40);
    }
  }
  return null;
}

function isPlainText(payload) {
  if (!payload || typeof payload.text !== "string" || !payload.text.trim()) return false;
  if (payload.isError || payload.isReasoning || payload.isCommentary) return false;
  if (payload.textMode === "delta") return false;
  if (payload.mediaUrl || payload.mediaUrls?.length || payload.attachments?.length) return false;
  if (payload.presentation || payload.interactive || payload.location || payload.fallbackText) return false;
  return true;
}

// ---------- 主入口 ----------
// 返回 { payload } 表示替换；返回 undefined 表示放行原文。
export async function handleReplyPayload(event, ctx, deps) {
  const { cfg, cache, fetchImpl = globalThis.fetch, now = Date.now, logger } = deps;
  const t0 = now();
  const channel = ctx?.channelId || event?.channel || "";
  const base = { at: new Date(t0).toISOString(), source: "plugin", channel, mode: cfg.mode };
  let question = null;
  let outcome = "pass";
  let extra = {};
  try {
    if (cfg.mode === "off" || event?.kind !== "final") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cfg.channels, channel)) return undefined;
    if (isKilled(cfg.stateDir)) return undefined;
    const payload = event.payload;
    if (!isPlainText(payload)) return undefined;
    question = cache.take({ messageId: ctx?.messageId, sessionKey: ctx?.sessionKey || event.sessionKey });
    if (question === null) return undefined; // cron/心跳/主动推送，不路由
    const reply = payload.text;
    const origLen = [...reply].length;
    extra.origLen = origLen;
    if (cfg.logText) extra.origText = reply.slice(0, 4000);
    if (origLen <= cfg.bypassChars) {
      outcome = "bypass";
      extra.outLen = origLen;
      return undefined;
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), cfg.budgetMs);
    try {
      const key = readKey(cfg.envFile);
      const device = cfg.channels[channel] || "phone";
      const j = await chat({
        cfg, key, fetchImpl, signal: ac.signal, maxTokens: 80,
        prompt: buildJudgePrompt({ criteria: readCriteria(cfg.stateDir), question, device, reply }),
      });
      const judged = parseJudge(j.text);
      Object.assign(extra, { tier: judged.tier, reason: judged.reason, judgeUsage: j.usage });
      // 原文本身不长时 medium 没有压缩空间，按 long 处理
      if (judged.tier === "medium" && origLen < cfg.mediumMinChars) extra.tierApplied = "long";
      if (judged.tier === "long" || extra.tierApplied === "long") {
        outcome = "keep";
        extra.outLen = origLen;
        return undefined;
      }
      const limit = targetChars(judged.tier, origLen, cfg);
      const r = await chat({
        cfg, key, fetchImpl, signal: ac.signal, maxTokens: Math.ceil(limit * 1.5) + 50,
        prompt: buildRewritePrompt({ tier: judged.tier, question, reply, limit }),
      });
      extra.rewriteUsage = r.usage;
      const bad = validateRewrite(reply, r.text, limit);
      if (bad) {
        outcome = "reject";
        extra.rejectReason = bad;
        extra.outLen = origLen;
        return undefined;
      }
      extra.outLen = [...r.text].length;
      if (cfg.mode === "shadow") {
        outcome = "shadow";
        extra.shadowText = r.text;
        return undefined;
      }
      outcome = "replace";
      if (cfg.logText) extra.outText = r.text;
      return { payload: { ...payload, text: r.text } };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    outcome = "error";
    extra.error = String(err?.message || err).slice(0, 200);
    logger?.warn?.("brevity-router fail-open: " + extra.error);
    return undefined;
  } finally {
    if (question !== null) {
      appendLog(cfg.stateDir, { ...base, question: question.slice(0, 200), outcome, ms: now() - t0, ...extra });
    }
  }
}
