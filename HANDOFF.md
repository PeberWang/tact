# HANDOFF：brevity-router

本机 `openclaw.json` 没有改过，下面的接入步骤由铭培手动执行。先用 shadow 模式跑，确认没问题再切到 on。

## 0. 本地验收（不碰网关）

```bash
cd ~/Desktop/Code工作区/brevity-plugin
npm test                 # 期望：pass 19 / fail 0
npm run smoke            # 期望：2/2 符合预期；"明天几点考试"→ short，几十字
npm run eval             # 期望：样例集能跑出准确率和混淆矩阵（样例集自造，数字仅作示范）
```

## 1. 放 criteria（可选）

```bash
cp examples/criteria.md ~/.openclaw/workspace/state/brevity/criteria.md   # 之后直接改这份
```

没有这个文件时，插件用内置的一句话默认标准，与 `brevity_router.py` 一致。

## 2. 接入网关（shadow 模式）

先备份：

```bash
cp ~/.openclaw/openclaw.json ~/.openclaw/openclaw.json.bak-brevity-$(date +%Y%m%d-%H%M%S)
```

在 `~/.openclaw/openclaw.json` 的 `plugins` 下合并三处改动，写法与 context-kernel 相同：

```jsonc
"plugins": {
  "allow": [ /* …原有… */, "brevity-router" ],
  "entries": {
    /* …原有… */
    "brevity-router": {
      "enabled": true,
      "config": { "mode": "shadow", "logText": true, "channels": { "feishu": "phone" } }
    }
  },
  "load": {
    "paths": [
      "/Users/mingpeiwang/Desktop/Code工作区/context-kernel/plugins/openclaw",
      "/Users/mingpeiwang/Desktop/Code工作区/brevity-plugin"
    ]
  }
}
```

本插件不需要 `allowConversationAccess`，用到的两个钩子都不在授权清单里。

默认安全：`mode` 不写或写错都按 `shadow` 处理；`channels` 不写就不注册任何钩子。只有显式写 `"mode": "on"` 才会替换回复。完整默认值清单见 README。

改完后执行：

```bash
openclaw plugins reload brevity-router      # 不生效就执行 openclaw gateway restart
openclaw plugins inspect brevity-router --runtime --json | grep -E '"status"|hookNames|hookCount' -A3
# 期望：status=loaded，hookNames 含 message_received 和 reply_payload_sending，hookCount=2
```

## 3. 端到端验收

在飞书私聊里由铭培本人发消息，日志用 `tail -f ~/.openclaw/workspace/state/brevity/log.jsonl` 观察。

| # | 操作 | 期望 |
|---|---|---|
| 1 | 发"在吗" | 回复很短，日志 `outcome=bypass` 或没有记录 |
| 2 | 问一个会引出长回答的事实问题（如"明天芝加哥天气"） | shadow 模式：收到原文，日志 `outcome=shadow`，并带 `tier`、`reason`、`shadowText` |
| 3 | 发"详细讲讲 X 的推导过程" | 日志 `tier=long, outcome=keep` |
| 4 | 失败演练：把 config 改成 `"baseUrl": "http://127.0.0.1:9"`，然后 reload，再问一次 | 原文照常送达，日志 `outcome=error`，**消息不丢** |
| 5 | 改回 baseUrl，再把 `mode` 改成 `"on"`，然后 reload，重复第 2 步 | 收到压缩版，日志 `outcome=replace` |
| 6 | `touch ~/.openclaw/workspace/state/brevity/OFF`，再问一次 | 原文送达，这一条不写日志；`rm` 掉 OFF 后恢复 |
| 7 | 等一个 cron 日报推送 | 原样送达，不写日志（cron 没有入站提问，插件不处理） |

## 4. 开关与回滚

| 操作 | 方法 | 生效 |
|---|---|---|
| 临时全部放行 | `touch ~/.openclaw/workspace/state/brevity/OFF`（删掉即恢复） | 下一条消息 |
| 只记录不替换 | config `"mode": "shadow"` + reload | reload 后 |
| 关（零注册） | config `"mode": "off"` 或 `openclaw plugins disable brevity-router`，再 reload | 不注册任何钩子；feishu 恢复为未装插件时的流式判定 |
| 卸载/回滚 | 从 `allow`、`entries`、`load.paths` 删掉这三处，或用第 2 步的备份覆盖 `openclaw.json`，然后 `openclaw gateway restart` | 与安装前完全一致 |

关掉之后的副作用：只剩 `state/brevity/log.jsonl` 里已经写下的行。插件不写配置，不改 transcript，也不碰 cron。

## 5. 评估

### 选档准确率

1. 以 `mode:"shadow", logText:true` 跑 3–7 天，或攒够 50 条以上走流程的消息。
2. 导出待标注数据：
   ```bash
   node eval/export_labels.mjs
   ```
   输出到 `tmp/to_label.jsonl`。
3. 逐条把 `gold` 填成 short、medium 或 long。标准是"如果只能收到一条，我想要哪档"，不看 `pred`。
4. 跑评估：
   ```bash
   node eval/judge_eval.mjs tmp/to_label.jsonl
   ```
   输出准确率、混淆矩阵和逐条分歧。
5. 改 `criteria.md` 后对同一份标注集重跑，前后对比；不需要重新标注。

几个要盯的指标：
- **gold=long 被判成 short 的比例**：最伤人，要求尽量接近 0。
- 整体准确率。
- 压缩事实核对：对 `shown` 抽 20 条，人工核对"每一条都在原文里成立"，记下违例数。机械校验只拦得住数字、链接、英文专名，拦不住语义偏移。

### 字数分布与运行状况

```bash
npm run stats                                  # 全量
node eval/stats.mjs ~/.openclaw/workspace/state/brevity/log.jsonl --since 2026-12-01
```

会给出：
- outcome、tier 的分布；
- 原文和发出字数的 p10、p50、p90、max，按档分开；
- 压缩比；
- 延迟分布；
- 放行率（error+reject 占走流程的比例）。

参考阈值：
- short 的 p90 ≤ 120 字；
- 放行率 < 5%；
- 延迟 p90 < 4s。超过的话考虑调 `budgetMs`、`shortMaxChars`，或者换更快的模型。

评估结束后把 `logText` 改回 false，日志里就不再存原文。

## 5.5 出站清洗上线后的核对（2026-11-28 版）

改了 `src/router.mjs` 之后，网关不会自动加载新代码，要 `openclaw plugins reload brevity-router`。日志里会先出现 "waits for the turn"，等正在跑的那一轮结束才切换。

切换后，让 OpenClaw 发一次文件（比如"把某个 PDF 发我"），然后看日志：

```bash
tail -1 ~/.openclaw/workspace/state/brevity/log.jsonl | python3 -c 'import json,sys;r=json.load(sys.stdin);print(r["outcome"],r.get("hygiene"),r["origLen"],r.get("cleanLen"),r["outLen"])'
```

期望：带回显时 `hygiene` 非空，`outLen` 不超过 `cleanLen`，飞书收到的正文开头没有文件说明和 "Sent."。

## 6. 已知限制与后续

- 只能降档：要从原文升档得让主模型补内容，以后可以用 `before_agent_finalize` 的 revise 来做。
- 每个提问只路由第一条 final 文本；带图片、卡片或报错的 payload 不处理。
- 清洗只作用于发给用户的那一份，transcript 里仍是带回显的原文，模型下一轮还会照着抄。治本要么换掉主会话（上下文已到约 41 万 token），要么用 `before_message_write` 在写入 transcript 时同样清洗（会改 transcript，需要单独决定）。
- 清洗规则是按 2026-11-28 的泄漏格式（"Sent." 开头）写的；模型换了草稿格式就会漏网，`npm run stats` 里"清洗"一行长期为空、而用户又看到草稿时，要回来补规则。
- 插件启用期间，飞书预览流式会被宿主自动关闭（当前配置本来就是 off）。
- SDK 是实验性的：每次 `openclaw update` 之后重跑第 0 步和 `plugins inspect`，再用 shadow 观察一天。
- `brevity_router.py` 可以保留作手工兜底；插件稳定后再决定是否退役。
