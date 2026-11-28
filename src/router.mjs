// brevity-router 核心：纯逻辑，不依赖 openclaw，便于单测。
// 任何异常都由 handleReplyPayload 吞掉：放行原文，或在原文带回显/草稿时放行确定性清洗后的版本。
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

// ---------- 出站清洗（确定性，不调模型） ----------
// 2026-11-28 线上实测：主模型用 message 工具发完文件后，最终回复开头会把文件说明回显 1–12 遍，
// 接着漏出一段以 "Sent." 开头的英文计划，计划末尾直接粘着真正的中文回复（"…so keep.这版先审计"）。
// 两天 81 条插件日志里 15 条是这个结构，分界全部是「英文句末标点后直接粘着中文」。
// 原则：漏删比误删安全。找不到这种分界就只删回显、不动草稿；清洗后几乎不剩内容就整条不动。
const CJK = "\u3400-\u9fff\uf900-\ufaff";
const CJK_RE = new RegExp(`[${CJK}]`, "g");
const HEAD_CJK_RE = new RegExp(`^[${CJK}「『【“]`);
const GLUE_RE = new RegExp(`[.!?][${CJK}「『（【“]`);
const SENT_RE = /(^|\n)Sent\.(?=\s|$)/;
const FILE_LINE_RE = /\S+\.[A-Za-z0-9]{2,5}$/;

function sameBlock(lines, at, block) {
  return block.every((l, i) => lines[at + i] === l);
}

export function sanitizeReply(text) {
  const actions = [];
  let lines = text.replace(/^\s*\n/, "").split("\n");
  // 1. 开头回显：前 n 行（n=1..4）构成的块连续出现 ≥2 次。模型是从上下文里抄的，说明已经发过，整段删掉
  for (let n = 1; n <= 4 && lines.length >= 2 * n; n++) {
    const block = lines.slice(0, n);
    if (!block.join("").trim()) break;
    let reps = 1;
    while (lines.length >= (reps + 1) * n && sameBlock(lines, reps * n, block)) reps++;
    if (reps >= 2) {
      lines = lines.slice(reps * n);
      actions.push(`echo:${reps}x${n}`);
      break;
    }
  }
  let out = lines.join("\n").replace(/^\s+/, "");
  // 只回显一次的情形：前 4 行以内有一行以 "Sent." 开头，且它前面那段以文件名结尾，才视为一份回显（找到草稿分界才一起删）
  let single = "";
  const sent = SENT_RE.exec(out);
  if (!actions.length && sent && sent.index > 0) {
    const prefix = out.slice(0, sent.index).trimEnd();
    if (prefix.split("\n").length <= 4 && FILE_LINE_RE.test(prefix)) single = out.slice(sent.index + 1);
  }
  // 2. 草稿泄漏：只认以 "Sent." 开头的草稿，分界只认「英文句末标点后直接粘着中文」
  const draft = single || out;
  if (/^Sent\.(\s|$)/.test(draft)) {
    const m = GLUE_RE.exec(draft);
    const b = m ? m.index + 1 : -1;
    const rest = b > 0 ? draft.slice(b).replace(/^\s+/, "") : "";
    if (b > 0 && b <= 3000 && [...rest].length >= 10) {
      if (single) actions.push("echo:1");
      actions.push(`leak:${b}`);
      out = rest;
    }
  }
  // 清洗后几乎不剩内容（比如整条只有回显）：宿主会把空正文当成抑制，宁可原样发
  if (!actions.length || [...out.trim()].length < 10) return { text, actions: [] };
  return { text: out, actions };
}

// 中文回复里单独成行的英文（英文开头、≥8 个词、几乎不夹中文），通常是给用户审阅或直接粘贴的成品。
// 还要求上一条非空行以中文开头、或本身也是成品：成品前面总有一句中文引语，漏网草稿里的英文行就不会被当成成品锁死。
const looksEnglish = (l) =>
  /^(?:[-*•]\s+)?["“(]?[A-Za-z]/.test(l) && (l.match(CJK_RE) || []).length <= 3 &&
  l.split(/\s+/).filter((w) => /[A-Za-z]/.test(w)).length >= 8;
export function deliverables(text) {
  if ((text.match(CJK_RE) || []).length < 20) return [];
  const out = [];
  let prev = "", prevOk = false;
  for (const l of text.split("\n").map((s) => s.trim()).filter(Boolean)) {
    const ok = looksEnglish(l) && (prevOk || HEAD_CJK_RE.test(prev));
    if (ok) out.push(l);
    prev = l;
    prevOk = ok;
  }
  return out;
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
  return { text: text.trim(), usage: out.usage || null, finish: out.choices[0].finish_reason || null };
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
    "原文若含有给用户审阅或直接粘贴的成品（改写后的句子、草稿段落、代码），成品必须完整保留，所选档位要放得下它。\n" +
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
    "4. 直接输出压缩后的正文，不要任何前言、标签或引号。\n" +
    "5. 原文里给用户审阅或直接粘贴的成品（单独成行的英文句子或段落、代码、命令）必须一字不改地保留，不得翻译或改写。\n\n" +
    "用户这一问\n" + (question || "（未知）") + "\n\n原文\n" + reply
  );
}

// 机械校验：短版的硬事实必须在原文里出现过
// URL 遇到中文、引号、反引号即截断（曾把 "…?edit=1`，浏览器里已打开。" 整段当成 URL 误拒）；英文专名不分大小写（曾因 GitHub/github 误拒）
const URL_RE = new RegExp(`https?://[^\\s)）\\]>"'\`，。、；：！？「」“”‘’《》【】…${CJK}]+`, "g");
const LATIN_RE = /[A-Za-z][A-Za-z0-9_.+-]{2,}/g;
const FACT_RES = [URL_RE, /\d+(?:[.:：\/-]\d+)*%?/g, LATIN_RE];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 不分大小写但按词边界：GitHub 能对上 github.com，MIT 不能借 commit 蒙混
const hasWord = (hay, tok) => new RegExp(`(^|[^a-z0-9])${escapeRe(tok.toLowerCase())}($|[^a-z0-9])`).test(hay);
// 比较成品时去掉列表符、首尾引号和句末句号：压缩版把列表并成段落、换引号不算丢
const core = (s) => s.replace(/\s+/g, " ").trim().replace(/^(?:[-*•]\s+)?["“(]?/, "").replace(/[.。]?["”)]?[.。]?$/, "");
export function validateRewrite(original, rewritten, limit = Infinity) {
  const out = rewritten.trim();
  if (!out) return "empty";
  const n = [...out].length;
  if (n > [...original].length * 0.85) return "not shorter";
  if (n > limit * 1.5) return "over limit: " + n + ">" + limit;
  if (POINTER_RE.test(out) && !POINTER_RE.test(original)) return "points elsewhere";
  const lower = original.toLowerCase();
  for (const re of FACT_RES) {
    for (let tok of out.match(re) || []) {
      tok = tok.replace(re === URL_RE ? /[.,;:!?]+$/ : /[.+-]+$/, "");
      const ok = re === LATIN_RE ? hasWord(lower, tok) : original.includes(tok);
      if (!ok) return "new fact: " + tok.slice(0, 40);
    }
  }
  // 成品必须原样保留（曾把"直接可贴"的英文作品说明整段译成中文、把改好的英文句子删掉）
  const flat = out.replace(/\s+/g, " ");
  for (const d of deliverables(original)) {
    if (!flat.includes(core(d))) return "dropped deliverable: " + d.slice(0, 40);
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
  let fallback; // 走到判断器之后任何一步失败时发出的版本：清洗过就发清洗版，否则 undefined（原文）
  try {
    if (cfg.mode === "off" || event?.kind !== "final") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cfg.channels, channel)) return undefined;
    if (isKilled(cfg.stateDir)) return undefined;
    const payload = event.payload;
    if (!isPlainText(payload)) return undefined;
    question = cache.take({ messageId: ctx?.messageId, sessionKey: ctx?.sessionKey || event.sessionKey });
    if (question === null) return undefined; // cron/心跳/主动推送，不路由
    extra.origLen = [...payload.text].length;
    if (cfg.logText) extra.origText = payload.text.slice(0, 4000);
    const clean = sanitizeReply(payload.text);
    const reply = clean.text;
    const origLen = [...reply].length;
    if (clean.actions.length) {
      extra.hygiene = clean.actions;
      extra.cleanLen = origLen;
      if (cfg.mode === "on") fallback = { payload: { ...payload, text: reply } };
      if (cfg.logText && fallback) extra.outText = reply; // 替换成功时会被压缩版覆盖
    }
    const passLen = fallback ? origLen : extra.origLen; // 不替换时用户实际收到的字数
    if (origLen <= cfg.bypassChars) {
      outcome = "bypass";
      extra.outLen = passLen;
      return fallback;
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
      // 成品占了大半篇幅：必须原样保留就压不动，不白花一次压缩调用
      const dlLen = deliverables(reply).reduce((n, d) => n + [...d].length, 0);
      if (judged.tier !== "long" && dlLen > origLen * 0.5) extra.tierApplied = "long";
      if (judged.tier === "long" || extra.tierApplied === "long") {
        outcome = "keep";
        extra.outLen = passLen;
        return fallback;
      }
      const limit = targetChars(judged.tier, origLen, cfg);
      const r = await chat({
        cfg, key, fetchImpl, signal: ac.signal, maxTokens: Math.ceil(limit * 1.5) + 50,
        prompt: buildRewritePrompt({ tier: judged.tier, question, reply, limit }),
      });
      extra.rewriteUsage = r.usage;
      // 被 max_tokens 截断的输出不会引入新事实，校验拦不住，单独挡掉
      let bad = r.finish === "length" ? "truncated" : validateRewrite(reply, r.text, limit);
      // short 放不下（多半是要保留成品）但够得上 medium：按 medium 收下，省得整段退回原文
      if (bad?.startsWith("over limit") && judged.tier === "short" && origLen >= cfg.mediumMinChars &&
          !validateRewrite(reply, r.text, targetChars("medium", origLen, cfg))) {
        bad = null;
        extra.tierApplied = "medium";
      }
      if (bad) {
        outcome = "reject";
        extra.rejectReason = bad;
        extra.outLen = passLen;
        return fallback;
      }
      if (cfg.mode === "shadow") {
        outcome = "shadow";
        extra.shadowText = r.text;
        extra.shadowLen = [...r.text].length;
        extra.outLen = passLen;
        return undefined;
      }
      extra.outLen = [...r.text].length;
      outcome = "replace";
      if (cfg.logText) extra.outText = r.text;
      return { payload: { ...payload, text: r.text } };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    outcome = "error";
    extra.error = String(err?.message || err).slice(0, 200);
    if (extra.origLen !== undefined) extra.outLen ??= fallback ? extra.cleanLen : extra.origLen;
    logger?.warn?.("brevity-router fail-open: " + extra.error);
    return fallback;
  } finally {
    if (question !== null) {
      appendLog(cfg.stateDir, { ...base, question: question.slice(0, 200), outcome, ms: now() - t0, ...extra });
    }
  }
}
