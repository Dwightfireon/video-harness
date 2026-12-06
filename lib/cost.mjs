/* lib/cost.mjs —— 成本与耗时统计（vh cost / vh cost --summary）
 *
 * 两部分：
 *  1. 单项目视图（vh cost --dir <项目>）：
 *     - 从 out/.vh-chat.log 统计可核的：工具调用次数、修改文件、跑的 vh 命令、轮次；
 *     - 从 out/.vh-state.json 的 usage 读真实 token 与金额（缺测不伪造为 0）。
 *  2. 跨视频端到端汇总（vh cost --summary [--last N] [--since ISO] [--json]）：
 *     - 从仓库根 out/.vh-usage-ledger.jsonl 读取所有生产阶段（选题、调查、主制作、
 *       文稿审校、内容审稿、投稿分区）的增量账本，项目目录清理后仍可完整汇总。
 *
 * 单价按 OpenDesign 官方价目（USD / 1M tokens，2026-10-20 核对）：
 *   DeepSeek V4.1 Flash：输入 0.30 / 输出 1.20 / 缓存读 0.006
 * 缓存读价只有全价的 1/50，所以"缓存命中率"直接决定账单量级。
 */
import fs from 'node:fs';
import path from 'node:path';
import { USAGE_LEDGER_REL, readUsageLedger, summarizeUsageLedger } from './usage-telemetry.mjs';

/* USD / 1M tokens。模型不同价不同，这里按 DeepSeek V4.1 Flash（harness 默认）算。 */
export const PRICE = Object.freeze({ input: 0.30, output: 1.20, cacheRead: 0.006 });

const statePath = project => path.join(project, 'out', '.vh-state.json');

const isKnownUsage = u => {
  if (!u || typeof u !== 'object') return false;
  if (u.tokensKnown === true) return true;
  if (u.tokensKnown === false) return false;
  return Number.isFinite(Number(u.prompt)) && Number.isFinite(Number(u.completion))
    && (Number(u.prompt) > 0 || Number(u.completion) > 0 || Number(u.requests) > 0);
};

function readUsage(project) {
  try {
    const st = JSON.parse(fs.readFileSync(statePath(project), 'utf8'));
    const u = st?.usage;
    if (!u || (!Number(u.requests) && !Number(u.failedRequests) && !Number(u.unknownTokenRequests))) return null;
    const tokensKnown = isKnownUsage(u);
    const completion = tokensKnown ? (Number(u.completion) || 0) : null;
    const reasoning = tokensKnown ? (Number(u.reasoning) || 0) : null;
    const output = tokensKnown
      ? (u.output !== undefined && u.output !== null && Number.isFinite(Number(u.output))
        ? Number(u.output)
        : Math.max(0, completion - reasoning))
      : null;
    return {
      tokensKnown,
      requests: Number(u.requests) || 0,
      unknownTokenRequests: Number(u.unknownTokenRequests) || 0,
      prompt: tokensKnown ? (Number(u.prompt) || 0) : null,
      cached: tokensKnown ? (Number(u.cached) || 0) : null,
      cacheWrite: tokensKnown ? (Number(u.cacheWrite) || 0) : null,
      uncached: tokensKnown ? (Number(u.uncached) || 0) : null,
      output,
      completion,
      reasoning,
      failedRequests: Number(u.failedRequests) || 0,
      retries: Number(u.retries) || 0,
      ...(typeof u.costUsd === 'number' && Number.isFinite(u.costUsd) ? { costUsd: u.costUsd } : {}),
      ...(u.costBasis ? { costBasis: String(u.costBasis) } : {}),
      ...(u.costPartial ? { costPartial: true } : {}),
      ...(u.model ? { model: String(u.model) } : {}),
      ...(u.source ? { source: String(u.source) } : {}),
      at: u.at || '',
    };
  } catch { return null; }
}

const isReferencePriceModel = model => !model || /deepseek[-_/]?v4\.1[-_]?flash/i.test(String(model));

export function costOf(usage, price = PRICE) {
  if (!usage) return null;
  if (!isKnownUsage(usage)) {
    if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)) {
      const basis = usage.costUsd > 0 || usage.costBasis === 'reported' ? 'reported' : 'reported-zero';
      return { usd: usage.costUsd, hitRate: null, basis };
    }
    return null;
  }
  const hitRate = usage.prompt ? usage.cached / usage.prompt : 0;
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)) {
    const basis = usage.costUsd > 0 || usage.costBasis === 'reported'
      ? 'reported'
      : (usage.source === 'opencode-events' || usage.costBasis === 'reported-zero' ? 'reported-zero' : 'reported');
    return { usd: usage.costUsd, hitRate, basis, ...(usage.costPartial ? { partial: true } : {}) };
  }
  const usd =
    (usage.uncached / 1e6) * price.input +
    (usage.completion / 1e6) * price.output +
    (usage.cached / 1e6) * price.cacheRead;
  return { usd, hitRate, basis: isReferencePriceModel(usage.model) ? 'reference-deepseek-v4.1-flash' : 'estimated-model-mismatch' };
}

export function analyze(project) {
  const logPath = path.join(project, 'out', '.vh-chat.log');
  let text = '';
  const hasLog = fs.existsSync(logPath);
  try { text = fs.readFileSync(logPath, 'utf8'); } catch { /* 没有日志也要能报 usage */ }

  const steps = (text.match(/^· /gm) || []).length;
  const localWrites = [...text.matchAll(/^· write_file \{"path":"([^"]+)"/gm)].map(m => m[1]);
  const opencodeWrites = [...text.matchAll(/^· (?:write|edit|patch)\s*完成[^\n]*?([\w\u4e00-\u9fff.-]+\.(?:md|js|mjs|html|json))/gm)].map(m => m[1]);
  const writes = [...localWrites, ...opencodeWrites];
  const vhRuns = [...text.matchAll(/vh\.mjs\s+([\w-]+)/g)].map(m => m[1]);
  const fetches = (text.match(/^· (?:fetch_url|webfetch\b)/gm) || []).length;
  const searches = (text.match(/^· websearch\b/gm) || []).length;

  // 轮次：以 "══ 用户" 分隔
  const rounds = text ? text.split(/══ 用户\s/).slice(1).map((chunk, i) => {
    const title = chunk.split('\n')[0].replace(/[：:].*$/, '').trim().slice(0, 40);
    const st = (chunk.match(/^· /gm) || []).length;
    const w = [
      ...[...chunk.matchAll(/^· write_file \{"path":"([^"]+)"/gm)].map(m => m[1]),
      ...[...chunk.matchAll(/^· (?:write|edit|patch)\s*完成[^\n]*?([\w\u4e00-\u9fff.-]+\.(?:md|js|mjs|html|json))/gm)].map(m => m[1]),
    ];
    return { i: i + 1, title, steps: st, writes: [...new Set(w)] };
  }) : [];

  const cmdCount = {};
  for (const c of vhRuns) cmdCount[c] = (cmdCount[c] || 0) + 1;

  const usage = readUsage(project);
  const cost = costOf(usage);

  // 没有运行记录：按原契约明确说明，不崩。
  if (!hasLog) return { ok: false, error: '还没有运行记录（out/.vh-chat.log 不存在）', usage, cost };

  return {
    ok: true, steps, fetches, searches, rounds,
    writes: [...new Set(writes)],
    commands: cmdCount,
    bytes: Buffer.byteLength(text, 'utf8'),
    usage, cost,
  };
}

export function report(res) {
  if (!res.ok) return '成本统计：' + res.error;
  const lines = [`运行统计（来自 out/.vh-chat.log，${(res.bytes / 1024).toFixed(0)}KB）`];
  lines.push(`  工具调用 ${res.steps} 次 · 抓网页 ${res.fetches} 次${res.searches ? ` · 联网搜 ${res.searches} 次` : ''} · 轮次 ${res.rounds.length}`);
  if (res.writes.length) lines.push(`  改过文件：${res.writes.join('、')}`);
  const cmds = Object.entries(res.commands).sort((a, b) => b[1] - a[1]).slice(0, 6);
  if (cmds.length) lines.push(`  跑的 vh 命令：${cmds.map(([k, v]) => `${k}×${v}`).join('　')}`);
  if (res.rounds.length) {
    lines.push('');
    lines.push('  每轮：');
    for (const r of res.rounds.slice(-6)) {
      lines.push(`   ${r.i}. ${r.title}　${r.steps} 步` + (r.writes.length ? `　改 ${r.writes.join('/')}` : ''));
    }
  }

  const u = res.usage;
  if (u) {
    const srcLabel = u.source === 'opencode-events' ? 'OpenCode 事件流实报' : '网关实报 usage';
    lines.push('');
    lines.push(`  模型用量（${srcLabel}${u.model ? ' · ' + u.model : ''}）:`);
    const reqTail = [
      u.failedRequests || u.retries ? `失败 ${u.failedRequests} / 重试 ${u.retries}` : '',
      u.unknownTokenRequests ? `未回报 token ${u.unknownTokenRequests} 次` : '',
    ].filter(Boolean).join('；');
    if (u.tokensKnown === false) {
      lines.push(`    请求 ${u.requests} 次${reqTail ? `（${reqTail}）` : ''} · ⚠ 服务端未回报 token 用量，不伪造为 0，不估算金额`);
    } else {
      lines.push(`    请求 ${u.requests} 次${reqTail ? `（${reqTail}）` : ''} · 输入 ${(u.prompt / 1e6).toFixed(2)}M token`
        + `（其中缓存命中 ${(u.cached / 1e6).toFixed(2)}M${u.cacheWrite ? `，缓存写 ${(u.cacheWrite / 1e6).toFixed(2)}M` : ''}，未命中 ${(u.uncached / 1e6).toFixed(2)}M）`);
      lines.push(`    输出 ${(u.completion / 1e6).toFixed(2)}M token（正文 ${(u.output / 1e6).toFixed(2)}M + 推理 ${(u.reasoning / 1e6).toFixed(2)}M）`);
      if (res.cost) {
        const partialNote = res.cost.partial ? '，含部分未报费用调用' : '';
        const costNote = res.cost.basis === 'reported'
          ? `本次花费 $${res.cost.usd.toFixed(4)}（服务端实报${partialNote}）`
          : res.cost.basis === 'reported-zero'
            ? `本次花费 $0.0000（OpenCode 实报 0：免费/包月或未配置单价${partialNote}）`
            : res.cost.basis === 'reference-deepseek-v4.1-flash'
              ? `本次花费 $${res.cost.usd.toFixed(4)}（按 DeepSeek V4.1 Flash 参考价）`
              : `参考估算 $${res.cost.usd.toFixed(4)}（⚠ 按 DeepSeek Flash 单价粗估，与当前模型 ${u.model} 实际账单可能不同）`;
        lines.push(`    缓存命中率 ${(res.cost.hitRate * 100).toFixed(1)}%　→　${costNote}`);
        if (u.prompt && res.cost.hitRate < 0.5) {
          lines.push('    ⚠ 缓存命中率偏低：全价输入显著高于缓存读价，'
            + '若每轮都在改写请求前部（system/摘要），账单会成倍上升。');
        }
      }
    }
  } else {
    lines.push('');
    lines.push('  ⚠ 还没有 usage 记录（本次运行尚未落盘，或旧任务在加记账前跑完）。');
  }
  return lines.join('\n');
}

/* =================================================================== */
/* 跨视频端到端生产资源分析入口（vh cost --summary）                     */
/* =================================================================== */

const STAGE_LABELS = {
  'discovery:questions': '选题构思',
  'discovery:research': '选题调查',
  'production:opencode': '主制作(opencode)',
  'production:local': '主制作(local)',
  'script-review': '文稿审校',
  'content-review': '内容审稿',
  'partition-pick': '投稿分区',
};

const fmtTok = n => {
  if (n === null || n === undefined || !Number.isFinite(n)) return '缺测';
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return `${Math.round(n)}`;
};

const fmtPct = ratio => (ratio === null || ratio === undefined || !Number.isFinite(ratio) ? '-' : `${(ratio * 100).toFixed(1)}%`);

const fmtDuration = ms => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '缺测';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m${rem ? rem + 's' : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
};

function fmtCostSummary(b) {
  const parts = [];
  if (b.reportedCostRuns > 0) parts.push(`实报 $${b.reportedCostUsd.toFixed(4)}`);
  if (b.reportedZeroRuns > 0) parts.push(`OpenCode实报0×${b.reportedZeroRuns}`);
  if (b.referenceCostRuns > 0) {
    const tag = b.modelMismatchCostRuns > 0 ? '参考粗估(跨模型)' : '参考估算(DeepSeek Flash)';
    parts.push(`${tag} $${b.referenceCostUsd.toFixed(4)}`);
  }
  if (b.unknownCostRuns > 0) parts.push(`缺测×${b.unknownCostRuns}`);
  return parts.length ? parts.join(' + ') : '无模型计费';
}

export function analyzeSummary(root, { last = 10, since = null } = {}) {
  const ledgerPath = path.join(root, USAGE_LEDGER_REL);
  const entries = readUsageLedger(root, { since });
  let schedule = null;
  try { schedule = JSON.parse(fs.readFileSync(path.join(root, 'schedule.json'), 'utf8')); } catch {}
  const summary = summarizeUsageLedger(entries, { lastVideos: last, schedule, price: PRICE });
  return { ok: true, root, ledgerPath, since: since || null, last, ...summary };
}

export function reportSummary(res) {
  const lines = [`端到端生产资源汇总（账本：${res.ledgerPath}）`];
  if (!res.totalEntries) {
    lines.push('  当前尚无记录。正常生产视频时，选题、调查、主制作、文稿审校、内容审稿与投稿分区会自动写入账本，无需额外操作。');
    lines.push('  （排查提示：如设置了 VH_TELEMETRY=0，账本记录会被关闭。）');
    return lines.join('\n');
  }

  const t = res.totals;
  lines.push(`  时间范围：${res.timeRange.firstAt} ～ ${res.timeRange.lastAt}`);
  lines.push(`  记录总计：${res.totalEntries} 次阶段运行 · 覆盖 ${res.totalVideos} 支视频/选题${res.batchIdeationRuns ? `（另有 ${res.batchIdeationRuns} 次批量选题构思）` : ''}`);
  if (t.tokensKnown) {
    lines.push(`  Token 总计：${fmtTok(t.totalTokens)}（输入 ${fmtTok(t.prompt)}：缓存命中 ${fmtTok(t.cached)} [${fmtPct(t.hitRate)}]${t.cacheWrite ? ` / 缓存写 ${fmtTok(t.cacheWrite)}` : ''} / 未命中 ${fmtTok(t.uncached)}；输出 ${fmtTok(t.completion)}：正文 ${fmtTok(t.output)} + 推理 ${fmtTok(t.reasoning)}）`);
  } else {
    lines.push('  Token 总计：缺测（所有记录均未回报 token 用量，未伪造为 0）');
  }
  lines.push(`  调用与可靠性：模型请求 ${t.requests} 次 · 工具调用 ${t.toolCalls} 次${t.toolErrors ? `（工具错 ${t.toolErrors}）` : ''} · 失败请求 ${t.failedRequests} 次 · 重试 ${t.retries} 次${t.unknownTokenRequests ? ` · 缺测 token 请求 ${t.unknownTokenRequests} 次` : ''}`);
  lines.push(`  费用与耗时：${fmtCostSummary(t)} · 累计墙钟 ${fmtDuration(t.elapsedMs)}`);

  lines.push('', '一、各生产阶段资源消耗及占比');
  for (const s of res.stages) {
    const label = STAGE_LABELS[s.stage] || s.stage;
    const flags = [
      s.cachedRuns ? `缓存复用×${s.cachedRuns}` : '',
      s.skippedModelRuns ? `本地短路×${s.skippedModelRuns}` : '',
      s.failedRuns ? `失败×${s.failedRuns}` : '',
      s.recoveredRuns ? `中途恢复×${s.recoveredRuns}` : '',
    ].filter(Boolean).join('，');
    lines.push(`  - ${label}（${s.stage}）：${s.runs} 次${flags ? ` [${flags}]` : ''} · Token ${fmtTok(s.totalTokens)}（占比 ${fmtPct(s.tokenShare)}，缓存 ${fmtPct(s.hitRate)}）· 耗时 ${fmtDuration(s.elapsedMs)}（占比 ${fmtPct(s.elapsedShare)}）`);
    lines.push(`      请求 ${s.requests} · 工具 ${s.toolCalls}${s.toolErrors ? `(错${s.toolErrors})` : ''} · 失败/重试 ${s.failedRequests}/${s.retries}${s.unknownTokenRequests ? ` · 缺测 ${s.unknownTokenRequests}` : ''} · 费用：${fmtCostSummary(s)}`);
  }

  if (res.videos.length) {
    lines.push('', `二、每支视频端到端消耗（展示最近 ${res.videos.length}/${res.totalVideos} 支，项目清理后仍可查询）`);
    for (const v of res.videos) {
      const stageTags = v.stages.map(s => `${STAGE_LABELS[s.stage] || s.stage}×${s.runs}`).join(' + ');
      const reworkNote = v.reworkRuns > 0 ? ` · 返工/续跑 +${v.reworkRuns}` : '';
      lines.push(`  - ${v.label}`);
      lines.push(`      总 Token ${fmtTok(v.totalTokens)}（输入 ${fmtTok(v.prompt)} / 缓存 ${fmtPct(v.hitRate)} / 输出 ${fmtTok(v.completion)}[正文 ${fmtTok(v.output)}+推理 ${fmtTok(v.reasoning)}]）· 耗时 ${fmtDuration(v.elapsedMs)} · 费用：${fmtCostSummary(v)}`);
      lines.push(`      阶段：${stageTags}${reworkNote} · 请求 ${v.requests} · 工具 ${v.toolCalls}${v.toolErrors ? `(错${v.toolErrors})` : ''} · 失败/重试 ${v.failedRequests}/${v.retries}`);
    }
    if (res.spread.tokensKnownVideos >= 2) {
      lines.push(`  任务间差异（${res.spread.tokensKnownVideos} 支已测视频）：Token 最小 ${fmtTok(res.spread.minTokens)} / 中位 ${fmtTok(res.spread.medianTokens)} / 最大 ${fmtTok(res.spread.maxTokens)}；耗时 最小 ${fmtDuration(res.spread.minElapsedMs)} / 中位 ${fmtDuration(res.spread.medianElapsedMs)} / 最大 ${fmtDuration(res.spread.maxElapsedMs)}`);
    }
  }

  if (res.topHotspots.length) {
    lines.push('', '三、高消耗环节与实际执行轨迹入口（Top 5）');
    res.topHotspots.forEach((h, idx) => {
      const label = STAGE_LABELS[h.stage] || h.stage;
      const target = h.project || h.topic || '批量任务';
      const trace = h.sessionId ? `node scripts/audit-opencode-session.mjs ${h.sessionId}` : '（非 OpenCode 会话）';
      lines.push(`  ${idx + 1}. [${label}] ${target} · Token ${fmtTok(h.totalTokens)}（输出 ${fmtTok(h.completion)} / 推理 ${fmtTok(h.reasoning)}）· 耗时 ${fmtDuration(h.elapsedMs)} · ${h.model || '未知模型'} · ${h.status}`);
      lines.push(`     轨迹命令：${trace}`);
    });
  }
  return lines.join('\n');
}
