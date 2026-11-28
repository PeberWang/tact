# brevity-router

OpenClaw 插件，用来替代手工调用 `scripts/brevity_router.py`。助手的最终回复发出前，由判断器（deepseek-chat）选一档：short、medium 或 long。

- long 就是原文，照发。
- short 和 medium 从原文压缩而来。
- 一次只发一个回答。任何一步失败都放行原文。

方案与查证依据见 [`DESIGN.md`](DESIGN.md)，上线、开关、回滚与评估见 [`HANDOFF.md`](HANDOFF.md)，给铭培本人的试用说明见 [`TRIAL_GUIDE.md`](TRIAL_GUIDE.md)。

## 现状（2026-11-28）

- 2026-11-27 21:14 起以 `mode: on` 接入飞书，两天 81 条插件日志：替换 22、保持 18、bypass 26、拒绝 12、报错 0、shadow 3。
- 审计发现主模型在发文件后会回显说明并漏出 "Sent." 草稿（15 条），其中 2 条压缩被拒、原样发给了用户；另有 4 条压缩删掉或译掉了英文成品。已加出站清洗和成品保留校验，详见 DESIGN"出站清洗""成品保留"两节。
- 单测 33/33；用两天日志回放清洗：15 条全部命中，其余 66 条不动。改动经 code-review 审过，阻塞项（整条只有回显时清洗成空串）和三条 Major 已修。

## 现状（2026-11-27）

- 原型完成：
  - 单测 19/19 通过（含 3 条锁默认值的用例）；
  - 真实 deepseek 冒烟 2/2 符合预期（短问 212→50 字，"详细说"保持原文）；
  - 默认值改为保守：不写 `mode` 即 shadow，不写 `channels` 即不注册钩子；
  - 用真实 `definePluginEntry` 加载 `index.ts` 验证：on 和 shadow 各注册 2 个钩子，off 注册 0 个。
- **尚未接入网关**：本机 `openclaw.json` 没有改过，接入步骤见 HANDOFF。
- 样例标注集最近三次都是 7/8，同一条 medium 被判成 short（早先是 8/8）。这是自造的样本，不能当准确率用；真实准确率要等 shadow 期人工标注之后才有。

## 目录

```
index.ts               插件入口：注册 message_received（缓存提问）+ reply_payload_sending（选档）
openclaw.plugin.json   清单 + 配置 schema
src/router.mjs         核心逻辑（不依赖 openclaw，可单测）
test/                  node:test 单测（mock fetch）
scripts/smoke.mjs      真实 deepseek 冒烟，不经网关，日志写 tmp/
eval/judge_eval.mjs    标注集 → 准确率 + 混淆矩阵
eval/stats.mjs         线上日志 → 档位、字数、延迟、放行率
eval/export_labels.mjs 线上日志 → 待标注 JSONL
eval/golden.sample.jsonl  样例标注集（格式示范）
examples/criteria.md   标准示例；真身放 ~/.openclaw/workspace/state/brevity/criteria.md
notes/findings.md      源码与文档查证笔记
```

## 默认值（默认安全）

不写或写错配置，都不会改动用户看到的正文。替换回复必须同时显式写 `"mode": "on"` 和 `channels`。

| 键 | 默认 | 为什么这样定 |
|---|---|---|
| `mode` | `shadow`（写错也按它） | 忘写这一行不该悄悄换掉回答 |
| `channels` | 空，不注册钩子 | 不写渠道就什么都不处理，飞书预览流式也不受影响 |
| `bypassChars` | 200 字 | 200 字以内的回复一律不动 |
| `shortMaxChars` | 100 字 | 短档不压得太狠 |
| `mediumMinChars` | 350 字 | 不够长的原文，判 medium 也照原文发 |
| `budgetMs` | 8000 毫秒 | 到时放行原文，最多多等 8 秒 |
| `questionTtlMs` | 5 分钟 | 太晚出来的回复不处理，避免配错提问 |
| `logText` | 关 | 日志默认不存正文 |

## 运行时文件（都在 `~/.openclaw/workspace/state/brevity/`）

| 文件 | 作用 |
|---|---|
| `criteria.md` | 判断标准，用户直接改，下一条消息生效 |
| `log.jsonl` | 每次走流程追加一行，与旧脚本共用；插件写的行带 `source:"plugin"` |
| `OFF` | 文件存在时立即全部放行，不用重载 |

日志字段：
- `at, source, channel, mode, question[:200], outcome, ms, origLen, outLen, tier, reason`
- `tierApplied, rejectReason, error, judgeUsage, rewriteUsage`
- `hygiene`（清洗动作，如 `["echo:9x2","leak:697"]`）、`cleanLen`（清洗后字数）；`origLen` 始终是原文字数，`outLen` 是用户实际收到的字数；shadow 行另记 `shadowLen`（压缩版字数）
- 打开 `logText` 且发的是清洗版时，`outText` 记清洗版
- 打开 `logText` 时另存 `origText` 和 `outText`；shadow 模式存 `shadowText`

`outcome` 的取值：

| 值 | 含义 |
|---|---|
| `bypass` | 原文太短，不走流程 |
| `keep` | 判为 long |
| `replace` | 已替换 |
| `shadow` | 只算不替换 |
| `reject` | 压缩版没过校验，放行原文 |
| `error` | 出错，放行原文 |

## 命令

```bash
npm test            # 单测
npm run smoke       # 真实调用 deepseek 两次，约 1–3 秒
npm run eval        # 跑样例标注集；可传自己的 JSONL
npm run stats       # 统计线上日志
```
