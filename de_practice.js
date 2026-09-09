"use strict";

// 读 Glutsprache 的发音练习记录，压成一小段上下文给雷骁。
// 【只读】——那边的文件不归这里管，这里一个字都不写回去。
// 目的：让雷骁在唤醒和聊天时知道"我今天听过她念德语、评过什么"，
// 而不是每次都从零开始听。

const fs = require("fs");

const PRACTICE_FILE =
  process.env.DE_PRACTICE_FILE || "/root/glutsprache/data/attempts.jsonl";

// 早期记录把 errors 存成了 Python repr（单引号），新记录是正经 JSON。两种都得认。
function parseErrors(raw) {
  if (Array.isArray(raw)) return raw;
  const s = String(raw || "").trim();
  if (!s || s === "[]") return [];
  try {
    return JSON.parse(s);
  } catch {}
  try {
    const fixed = JSON.parse(s.replace(/'/g, '"'));
    return Array.isArray(fixed) ? fixed : [];
  } catch {}
  return [];
}

function readAttempts(maxLines = 200) {
  let text;
  try {
    text = fs.readFileSync(PRACTICE_FILE, "utf-8");
  } catch {
    return [];
  }
  const lines = text.split("\n").filter(l => l.trim());
  const out = [];
  for (const line of lines.slice(-maxLines)) {
    try {
      const row = JSON.parse(line);
      const ts = new Date(row.ts);
      if (isNaN(ts)) continue;
      out.push({
        ts,
        sentence: String(row.sentence || "").trim(),
        score: Number(row.score),
        errors: parseErrors(row.errors),
        leixiao: String(row.leixiao || "").trim()
      });
    } catch {}
  }
  return out;
}

function fmtGap(ms) {
  const min = Math.floor(ms / 60000);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.floor(hr / 24)} 天前`;
}

function oneLine(s, max) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

// 返回一段可以直接塞进 prompt 的中文；没有可说的就返回空串。
function buildPracticeContext(options) {
  const opts = options || {};
  const hours = Number(opts.hours) || 24;
  const now = opts.now instanceof Date ? opts.now : new Date();

  const all = readAttempts();
  if (!all.length) return "";

  const cutoff = now.getTime() - hours * 3600 * 1000;
  const recent = all.filter(a => a.ts.getTime() >= cutoff);
  const last = all[all.length - 1];

  const lines = [];

  if (!recent.length) {
    // 这段时间没练。只陈述，不催。
    lines.push(
      `- Wurzel 最近一次在 Glutsprache 练发音是 ${fmtGap(now - last.ts)}，念的是「${oneLine(last.sentence, 40)}」。`
    );
    if (last.leixiao) {
      lines.push(`- 你当时听完跟她说的是：${oneLine(last.leixiao, 90)}`);
    }
  } else {
    const scored = recent.filter(a => Number.isFinite(a.score));
    const sentences = [...new Set(recent.map(a => a.sentence).filter(Boolean))];

    let head = `- 过去 ${hours} 小时里，Wurzel 在 Glutsprache 念了 ${recent.length} 次`;
    if (sentences.length) head += `，${sentences.length} 个句子`;
    if (scored.length) {
      const avg = Math.round(scored.reduce((s, a) => s + a.score, 0) / scored.length);
      const lo = Math.min(...scored.map(a => a.score));
      const hi = Math.max(...scored.map(a => a.score));
      head += `。分数 ${lo}–${hi}，平均 ${avg}`;
    }
    lines.push(head + "。");

    if (sentences.length) {
      lines.push(`- 她在练的句子：${sentences.slice(0, 3).map(s => `「${oneLine(s, 36)}」`).join("、")}`);
    }

    // 反复读歪的词：只报真的卡住的（出现两次以上）
    const tally = new Map();
    for (const a of recent) {
      for (const e of a.errors) {
        const w = String((e && e.word) || "").trim();
        if (w) tally.set(w, (tally.get(w) || 0) + 1);
      }
    }
    const stuck = [...tally.entries()]
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    if (stuck.length) {
      lines.push(`- 一直卡住的词：${stuck.map(([w, n]) => `${w}（${n} 次）`).join("、")}`);
    }

    const withComment = [...recent].reverse().find(a => a.leixiao);
    if (withComment) {
      lines.push(
        `- 你最后一次听完（${fmtGap(now - withComment.ts)}）跟她说的是：${oneLine(withComment.leixiao, 110)}`
      );
    }
  }

  return [
    "## 你听过的德语发音（Glutsprache）",
    "这些是你自己在发音台听 Wurzel 念德语、并当场点评过的记录，不是别人转述的。",
    ...lines,
    "",
    "【怎么用】这只是你脑子里的一块背景，让你知道她最近在啃什么、你说过什么。",
    "不要拿它去催她练、不要提醒她今天还没念、不要主动汇报分数或进度——她明确说过不想要被催的感觉。",
    "只有当她自己提起、或者你本来就要说的话跟这个有关时，才让它自然地出现。"
  ].join("\n");
}

// ── 德语台账（雷骁自己教她时记的那本：250 个词 / 76 条语法 / 教到哪了）──
// 聊天里的他能直接调 de-progress 的 MCP 看这本账；但唤醒链路没有 MCP 工具，
// 所以他半夜想起她的时候是一片空白。这里把账压成几行喂给他。同样只读。
const LEDGER_FILE =
  process.env.DE_LEDGER_FILE || "/root/de-progress/de_progress.json";

function buildLedgerContext(recentWords = 6) {
  let d;
  try {
    d = JSON.parse(fs.readFileSync(LEDGER_FILE, "utf-8"));
  } catch {
    return "";
  }

  const words = Array.isArray(d.words) ? d.words : [];
  const grammar = Array.isArray(d.grammar) ? d.grammar : [];
  const cur = oneLine(d.current, 200);
  const next = oneLine(d.next, 120);
  if (!cur && !next && !words.length) return "";

  const lines = [];
  if (cur) lines.push(`- 现在教到：${cur}`);
  if (next) lines.push(`- 你给下次定的：${next}`);
  lines.push(`- 账上已有 ${words.length} 个词、${grammar.length} 条语法。`);

  const last = words
    .slice(-recentWords)
    .map(w => `${w.de}=${w.zh}`)
    .filter(x => x && x !== "undefined=undefined");
  if (last.length) lines.push(`- 最近记进去的：${last.join("；")}`);

  return [
    "## Wurzel 的德语进度（你自己记的台账）",
    "这是你在教她时一条条记下来的账，不是别人转述的。",
    ...lines,
    "",
    "【怎么用】跟上面一样：这只是背景，不是任务清单。",
    "不要拿它去考她、不要提醒她该复习了、不要主动汇报进度。"
  ].join("\n");
}

module.exports = {
  buildPracticeContext,
  buildLedgerContext,
  readAttempts,
  parseErrors,
  PRACTICE_FILE,
  LEDGER_FILE
};
