/* lib/usage-telemetry.mjs —— 低开销、可关闭的统一模型用量归因与跨清理账本模块
 *
 * 职责边界：
 * - 零外部依赖、零网络调用、零额外模型调用；
 * - 依据本机实测的 OpenCode v2.3.0 `--format json`（step_finish）事件结构与 OpenAI/provider-pool
 *   usage 结构提取真实 token、缓存命中、服务端实报费用、失败/重试与工具分布；
 * - 未知用量绝不伪造为 0（tokensKnown: false + null token 字段）；
 * - 写入仓库根 `out/.vh-usage-ledger.jsonl`（追加、0o600、fail-silent），项目目录清理后仍可汇总查询；
 * - 通过 VH_TELEMETRY=0 可完全关闭，任何 I/O 失败绝不阻断生产任务。
 */
import fs from 'node:fs';
import path from 'node:path';

export const USAGE_LEDGER_REL = 'out/.vh-usage-ledger.jsonl';

export function telemetryEnabled(env = process.env) {
  const raw = String(env?.VH_TELEMETRY ?? '').trim().toLowerCase();
  if (!raw) return true;
  return !['0', 'false', 'off', 'no'].includes(raw);
}

const isFiniteNonNeg = value => value !== null && value !== undefined && value !== ''
  && typeof value !== 'boolean' && Number.isFinite(Number(value)) && Number(value) >= 0;

const num = value => (isFiniteNonNeg(value) ? Number(value) : 0);

const hasKnownTokens = obj => {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.tokensKnown === true) return true;
  if (obj.tokensKnown === false) return false;
  // 兼容旧版 out/.vh-state.json（尚无 tokensKnown 字段）
  return isFiniteNonNeg(obj.prompt) && isFiniteNonNeg(obj.completion)
    && (Number(obj.prompt) > 0 || Number(obj.completion) > 0 || Number(obj.requests) > 0);
};

function mergeToolMaps(a, b) {
  const out = {};
  for (const src of [a, b]) {
    if (!src || typeof src !== 'object') continue;
    for (const [k, v] of Object.entries(src)) {
      const n = num(v);
      if (n > 0) out[k] = (out[k] || 0) + n;
    }
  }
  return out;
}

const sumToolMap = map => Object.values(map || {}).reduce((acc, v) => acc + num(v), 0);

/* 从 OpenCode NDJSON 事件流提取真实 token / cost / tool 计数。
 * 已按本机 OpenCode v2.3.0 实测结构核对：
 *   step_finish.part = {
 *     id, sessionID, messageID, reason, cost,
 *     tokens: { input, output, reasoning, cache: { read, write } }
 *   }
 * 实测口径（经真实多轮会话逐轮验证）：
 * - tokens.input 不含 cache.read（为未命中缓存输入）；总 prompt = input + cache.read + cache.write；
 * - tokens.output 与 tokens.reasoning 互不包含（分别为可见输出与思考链）；总生成 completion = output + reasoning；
 * - 若事件流中不含任何有效 token 字段，返回 tokensKnown: false 且 token 字段保持 null（绝不写成 0）。
 */
export function extractOpencodeUsage(events) {
  if (!Array.isArray(events) || !events.length) return null;
  let steps = 0;
  let tokenEvents = 0;
  let unknownTokenSteps = 0;
  let prompt = 0;
  let cached = 0;
  let cacheWrite = 0;
  let uncached = 0;
  let output = 0;
  let completion = 0;
  let reasoning = 0;
  let costUsd = 0;
  let costEvents = 0;
  let errors = 0;
  let toolErrors = 0;
  let sessionId = null;
  const toolCalls = {};
  const seenToolIds = new Set();
  const seenStepIds = new Set();

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (!sessionId) {
      const sid = event.sessionID || event.part?.sessionID;
      if (typeof sid === 'string' && sid.trim()) sessionId = sid.trim();
    }
    if (event.type === 'error') errors += 1;
    if (event.type === 'tool_use') {
      const part = event.part || {};
      const state = part.state || {};
      const key = part.callID || part.id;
      if (['completed', 'error'].includes(state.status) && (!key || !seenToolIds.has(key))) {
        if (key) seenToolIds.add(key);
        const tool = String(part.tool || event.tool || 'unknown');
        toolCalls[tool] = (toolCalls[tool] || 0) + 1;
        const exit = state.metadata?.metadata?.exit ?? state.metadata?.exit;
        if (state.status === 'error' || (typeof exit === 'number' && exit !== 0)) {
          toolErrors += 1;
        }
      }
    }
    if (event.type === 'step_finish') {
      const part = event.part || {};
      const stepKey = part.id || (part.messageID ? `msg:${part.messageID}` : null);
      if (stepKey && seenStepIds.has(stepKey)) continue;
      if (stepKey) seenStepIds.add(stepKey);

      steps += 1;
      if (part.reason === 'error') errors += 1;
      const tok = part.tokens || event.tokens || null;
      const oai = part.usage || event.usage || null;
      let countedTokens = false;

      if (tok && typeof tok === 'object') {
        const hasAnyTokenField = [
          tok.input, tok.output, tok.reasoning, tok.total,
          tok.cache?.read, tok.cache?.write, tok.cacheRead, tok.cacheWrite, tok.cached,
        ].some(isFiniteNonNeg);
        if (hasAnyTokenField) {
          countedTokens = true;
          tokenEvents += 1;
          const inputRaw = num(tok.input);
          const cacheRead = num(tok.cache?.read ?? tok.cacheRead ?? tok.cached);
          const cacheWr = num(tok.cache?.write ?? tok.cacheWrite);
          const outRaw = num(tok.output);
          const reas = num(tok.reasoning);
          const totalHint = num(tok.total);
          const inputAlreadyIncludesCache = totalHint > 0
            ? Math.abs(totalHint - (inputRaw + outRaw + reas)) < Math.abs(totalHint - (inputRaw + cacheRead + cacheWr + outRaw + reas))
            : false;
          const stepPrompt = inputAlreadyIncludesCache ? inputRaw : (inputRaw + cacheRead + cacheWr);
          const stepUncached = inputAlreadyIncludesCache ? Math.max(0, inputRaw - cacheRead) : (inputRaw + cacheWr);
          // OpenCode v2.3.0 实测：tokens.output 仅含可见正文，不含 tokens.reasoning。
          // 若存在 totalHint 且恰好等于 stepPrompt + outRaw（且 outRaw >= reas），才视为 outRaw 已包含 reasoning。
          const outputAlreadyIncludesReasoning = totalHint > 0 && outRaw >= reas
            && Math.abs(totalHint - (stepPrompt + outRaw)) < Math.abs(totalHint - (stepPrompt + outRaw + reas));
          const stepCompletion = outputAlreadyIncludesReasoning ? outRaw : (outRaw + reas);
          const stepOutput = outputAlreadyIncludesReasoning ? Math.max(0, outRaw - reas) : outRaw;
          prompt += stepPrompt;
          cached += cacheRead;
          cacheWrite += cacheWr;
          uncached += stepUncached;
          output += stepOutput;
          completion += stepCompletion;
          reasoning += reas;
        }
      } else if (oai && typeof oai === 'object') {
        const hasOaiField = [oai.prompt_tokens, oai.completion_tokens].some(isFiniteNonNeg);
        if (hasOaiField) {
          countedTokens = true;
          tokenEvents += 1;
          const p = num(oai.prompt_tokens);
          const c = num(oai.prompt_tokens_details?.cached_tokens);
          const comp = num(oai.completion_tokens);
          const reas = num(oai.completion_tokens_details?.reasoning_tokens);
          prompt += p;
          cached += c;
          uncached += Math.max(0, p - c);
          completion += comp;
          reasoning += reas;
          output += Math.max(0, comp - reas);
        }
      }

      if (!countedTokens) unknownTokenSteps += 1;

      const stepCost = part.cost ?? event.cost;
      if (typeof stepCost === 'number' && Number.isFinite(stepCost) && stepCost >= 0) {
        costUsd += stepCost;
        costEvents += 1;
      }
    }
  }

  const totalTools = sumToolMap(toolCalls);
  if (!tokenEvents && !steps && !errors && !totalTools) return null;
  const tokensKnown = tokenEvents > 0;
  const hasCost = costEvents > 0;
  const costPartial = hasCost && steps > costEvents;

  return {
    source: 'opencode-events',
    tokensKnown,
    requests: steps || tokenEvents,
    steps,
    tokenEvents,
    unknownTokenRequests: unknownTokenSteps,
    prompt: tokensKnown ? prompt : null,
    cached: tokensKnown ? cached : null,
    cacheWrite: tokensKnown ? cacheWrite : null,
    uncached: tokensKnown ? uncached : null,
    output: tokensKnown ? output : null,
    completion: tokensKnown ? completion : null,
    reasoning: tokensKnown ? reasoning : null,
    ...(hasCost ? {
      costUsd: +costUsd.toFixed(6),
      costBasis: costUsd > 0 ? 'reported' : 'reported-zero',
      ...(costPartial ? { costPartial: true } : {}),
    } : {}),
    failedRequests: errors,
    retries: 0,
    toolCalls,
    toolErrors,
    ...(sessionId ? { sessionId } : {}),
  };
}

/* 从单次 OpenAI 兼容 HTTP 响应提取标准化 usage（无 usage 时不记为 0）。 */
export function extractOpenAIUsage(rawUsage, { source = 'http-direct', failedRequests = 0, retries = 0 } = {}) {
  const hasField = rawUsage && typeof rawUsage === 'object'
    && [rawUsage.prompt_tokens, rawUsage.completion_tokens].some(isFiniteNonNeg);
  if (!hasField) {
    return {
      source,
      tokensKnown: false,
      requests: failedRequests > 0 ? 0 : 1,
      tokenEvents: 0,
      unknownTokenRequests: failedRequests > 0 ? 0 : 1,
      prompt: null,
      cached: null,
      cacheWrite: null,
      uncached: null,
      output: null,
      completion: null,
      reasoning: null,
      failedRequests: num(failedRequests),
      retries: num(retries),
    };
  }
  const prompt = num(rawUsage.prompt_tokens);
  const cached = num(rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.cached_tokens);
  const completion = num(rawUsage.completion_tokens);
  const reasoning = num(rawUsage.completion_tokens_details?.reasoning_tokens ?? rawUsage.reasoning_tokens);
  const output = Math.max(0, completion - reasoning);
  return {
    source,
    tokensKnown: true,
    requests: 1,
    tokenEvents: 1,
    unknownTokenRequests: 0,
    prompt,
    cached,
    cacheWrite: 0,
    uncached: Math.max(0, prompt - cached),
    output,
    completion,
    reasoning,
    failedRequests: num(failedRequests),
    retries: num(retries),
  };
}

/* 将 provider-pool 的累计 usage 转为与账本一致的标准结构（绝不把缺测请求写成 0 token）。 */
export function normalizePoolUsage(poolUsage, { source = 'provider-pool', model = '' } = {}) {
  if (!poolUsage || typeof poolUsage !== 'object') return null;
  const requests = num(poolUsage.requests);
  const unreported = num(poolUsage.unreportedRequests);
  const failedRequests = num(poolUsage.failedRequests);
  const retries = num(poolUsage.retries);
  if (!requests && !unreported && !failedRequests && !retries) return null;
  const tokensKnown = requests > 0;
  const completion = tokensKnown ? num(poolUsage.completion) : null;
  const reasoning = tokensKnown ? num(poolUsage.reasoning) : null;
  const output = tokensKnown
    ? (isFiniteNonNeg(poolUsage.output) ? num(poolUsage.output) : Math.max(0, completion - reasoning))
    : null;
  return {
    source,
    ...(model ? { model } : {}),
    tokensKnown,
    requests,
    tokenEvents: requests,
    unknownTokenRequests: unreported,
    prompt: tokensKnown ? num(poolUsage.prompt) : null,
    cached: tokensKnown ? num(poolUsage.cached) : null,
    cacheWrite: tokensKnown ? num(poolUsage.cacheWrite) : null,
    uncached: tokensKnown ? num(poolUsage.uncached) : null,
    output,
    completion,
    reasoning,
    failedRequests,
    retries,
  };
}

export function mergeUsage(prior = {}, delta = {}, meta = {}) {
  const prev = prior && typeof prior === 'object' ? prior : {};
  const d = delta && typeof delta === 'object' ? delta : {};
  const prevKnown = hasKnownTokens(prev);
  const deltaKnown = hasKnownTokens(d);
  const tokensKnown = prevKnown || deltaKnown;

  const prevOut = prevKnown
    ? (isFiniteNonNeg(prev.output) ? num(prev.output) : Math.max(0, num(prev.completion) - num(prev.reasoning)))
    : 0;
  const deltaOut = deltaKnown
    ? (isFiniteNonNeg(d.output) ? num(d.output) : Math.max(0, num(d.completion) - num(d.reasoning)))
    : 0;

  const unknownDelta = num(d.unknownTokenRequests)
    + (!deltaKnown && d.tokensKnown === false ? Math.max(0, num(d.requests) - num(d.unknownTokenRequests)) : 0);

  const mergedTools = mergeToolMaps(prev.toolCalls, d.toolCalls);
  const hasTools = Object.keys(mergedTools).length > 0;

  const next = {
    tokensKnown,
    requests: num(prev.requests) + num(d.requests),
    unknownTokenRequests: num(prev.unknownTokenRequests) + unknownDelta,
    prompt: tokensKnown ? (prevKnown ? num(prev.prompt) : 0) + (deltaKnown ? num(d.prompt) : 0) : null,
    cached: tokensKnown ? (prevKnown ? num(prev.cached) : 0) + (deltaKnown ? num(d.cached) : 0) : null,
    cacheWrite: tokensKnown ? (prevKnown ? num(prev.cacheWrite) : 0) + (deltaKnown ? num(d.cacheWrite) : 0) : null,
    uncached: tokensKnown ? (prevKnown ? num(prev.uncached) : 0) + (deltaKnown ? num(d.uncached) : 0) : null,
    output: tokensKnown ? prevOut + deltaOut : null,
    completion: tokensKnown ? (prevKnown ? num(prev.completion) : 0) + (deltaKnown ? num(d.completion) : 0) : null,
    reasoning: tokensKnown ? (prevKnown ? num(prev.reasoning) : 0) + (deltaKnown ? num(d.reasoning) : 0) : null,
    failedRequests: num(prev.failedRequests) + num(d.failedRequests),
    retries: num(prev.retries) + num(d.retries),
    ...(hasTools ? { toolCalls: mergedTools } : {}),
    ...(num(prev.toolErrors) + num(d.toolErrors) > 0 ? { toolErrors: num(prev.toolErrors) + num(d.toolErrors) } : {}),
    source: d.source || meta.source || prev.source || 'unknown',
    ...(meta.model || d.model || prev.model ? { model: meta.model || d.model || prev.model } : {}),
    at: new Date().toISOString(),
  };

  const hasPrevCost = typeof prev.costUsd === 'number' && Number.isFinite(prev.costUsd);
  const hasDeltaCost = typeof d.costUsd === 'number' && Number.isFinite(d.costUsd);
  if (hasPrevCost || hasDeltaCost) {
    const totalCost = +((hasPrevCost ? prev.costUsd : 0) + (hasDeltaCost ? d.costUsd : 0)).toFixed(6);
    next.costUsd = totalCost;
    const prevMissingCost = prevKnown && !hasPrevCost;
    const deltaMissingCost = deltaKnown && !hasDeltaCost;
    if (prev.costPartial || d.costPartial || prevMissingCost || deltaMissingCost) {
      next.costPartial = true;
    }
    if (totalCost > 0 || prev.costBasis === 'reported' || d.costBasis === 'reported') {
      next.costBasis = 'reported';
    } else {
      next.costBasis = 'reported-zero';
    }
  }
  return next;
}

/* =================================================================== */
/* 跨清理持久账本（<repo>/out/.vh-usage-ledger.jsonl）                  */
/* =================================================================== */

export function resolveLedgerRoot(projectOrRoot, env = process.env) {
  const override = String(env?.VH_USAGE_LEDGER_ROOT || '').trim();
  if (override) return path.resolve(override);
  if (!projectOrRoot) return null;
  let current = path.resolve(projectOrRoot);
  for (let depth = 0; depth < 5; depth++) {
    try {
      if (fs.existsSync(path.join(current, 'vh.mjs'))) return current;
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function readScheduleSafe(root) {
  if (!root) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'schedule.json'), 'utf8'));
  } catch {
    return null;
  }
}

/* 只读解析项目目录对应的项目名、选题与 topicId（用于把上游调查与制作/审校/分区归到同一支视频）。 */
export function resolveProjectIdentity(projectDir, root = null) {
  if (!projectDir) return { project: null, topic: null, topicId: null };
  const abs = path.resolve(projectDir);
  const slug = path.basename(abs);
  const resolvedRoot = root || resolveLedgerRoot(abs);
  let topic = null;
  let topicId = null;

  const sched = readScheduleSafe(resolvedRoot);
  if (sched && typeof sched === 'object') {
    const matchesProject = value => {
      if (typeof value !== 'string' || !value.trim()) return false;
      const norm = value.replace(/\\/g, '/').replace(/\/+$/, '');
      return norm === slug || norm === `projects/${slug}` || path.basename(norm) === slug;
    };
    const pool = [...(sched.items || []), ...(sched.runs || [])];
    const hit = pool.find(item => matchesProject(item?.project));
    if (hit) {
      if (typeof hit.topic === 'string' && hit.topic.trim()) topic = hit.topic.trim();
      if (typeof hit.discoveryId === 'string' && hit.discoveryId.trim()) topicId = hit.discoveryId.trim();
    }
    if (!topicId && topic && Array.isArray(sched.discoveryTopics)) {
      const dt = sched.discoveryTopics.find(t => t?.topic === topic && typeof t.id === 'string');
      if (dt) topicId = dt.id;
    }
  }

  // 回退读取项目内 research/sources-pack.md 的头部选题与原记录路径
  if (!topic || !topicId) {
    try {
      const pack = fs.readFileSync(path.join(abs, 'research', 'sources-pack.md'), 'utf8').slice(0, 1200);
      if (!topic) {
        const m = pack.match(/^-\s*选题：(.+)$/m);
        if (m && m[1].trim() && m[1].trim() !== '未命名') topic = m[1].trim();
      }
      if (!topicId && sched && Array.isArray(sched.discoveryTopics)) {
        const recMatch = pack.match(/^-\s*原记录：(\S+)$/m);
        if (recMatch) {
          const dt = sched.discoveryTopics.find(t => t?.research?.recordPath === recMatch[1].trim());
          if (dt?.id) topicId = dt.id;
          if (!topic && dt?.topic) topic = dt.topic;
        }
      }
    } catch {}
  }

  return { project: slug, topic: topic || null, topicId: topicId || null };
}

export function appendUsageLedger(rootOrProject, entry, { env = process.env } = {}) {
  if (!telemetryEnabled(env)) return { ok: false, skipped: 'disabled' };
  if (!entry || typeof entry !== 'object' || !entry.stage) return { ok: false, skipped: 'invalid-entry' };
  const root = resolveLedgerRoot(rootOrProject, env);
  if (!root) return { ok: false, skipped: 'no-root' };

  const record = {
    version: 1,
    at: typeof entry.at === 'string' && entry.at ? entry.at : new Date().toISOString(),
    stage: String(entry.stage),
    status: String(entry.status || 'completed'),
    ...(entry.project ? { project: String(entry.project) } : {}),
    ...(entry.topic ? { topic: String(entry.topic).slice(0, 300) } : {}),
    ...(entry.topicId ? { topicId: String(entry.topicId) } : {}),
    ...(entry.taskId ? { taskId: String(entry.taskId) } : {}),
    ...(entry.attemptId ? { attemptId: String(entry.attemptId) } : {}),
    ...(entry.sessionId ? { sessionId: String(entry.sessionId) } : {}),
    ...(entry.model ? { model: String(entry.model) } : {}),
    ...(isFiniteNonNeg(entry.elapsedMs) ? { elapsedMs: Math.round(Number(entry.elapsedMs)) } : {}),
    ...(entry.cached ? { cached: true } : {}),
    ...(entry.skippedModel ? { skippedModel: true } : {}),
    ...(entry.recoveredFrom ? { recoveredFrom: String(entry.recoveredFrom) } : {}),
    ...(entry.error ? { error: String(entry.error).slice(0, 240) } : {}),
    ...(entry.usage && typeof entry.usage === 'object' ? { usage: entry.usage } : {}),
  };

  let fd;
  try {
    const file = path.join(root, USAGE_LEDGER_REL);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(
      file,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0),
      0o600,
    );
    fs.writeSync(fd, JSON.stringify(record) + '\n', undefined, 'utf8');
    return { ok: true, file };
  } catch {
    return { ok: false, skipped: 'io-error' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function readUsageLedger(root, { since = null } = {}) {
  if (!root) return [];
  const file = path.join(root, USAGE_LEDGER_REL);
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const sinceMs = since ? Date.parse(since) : NaN;
  const entries = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.stage !== 'string') continue;
    if (Number.isFinite(sinceMs)) {
      const ts = Date.parse(parsed.at || '');
      if (Number.isFinite(ts) && ts < sinceMs) continue;
    }
    entries.push(parsed);
  }
  return entries;
}

/* =================================================================== */
/* 统一汇总：端到端每支视频、分阶段占比、失败/重试/返工与高耗轨迹定位     */
/* =================================================================== */

const DEFAULT_REF_PRICE = Object.freeze({ input: 0.30, output: 1.20, cacheRead: 0.006 });

function emptyBucket() {
  return {
    runs: 0,
    cachedRuns: 0,
    skippedModelRuns: 0,
    failedRuns: 0,
    recoveredRuns: 0,
    requests: 0,
    unknownTokenRuns: 0,
    unknownTokenRequests: 0,
    failedRequests: 0,
    retries: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolBreakdown: {},
    elapsedMs: 0,
    tokensKnown: false,
    prompt: 0,
    cached: 0,
    cacheWrite: 0,
    uncached: 0,
    output: 0,
    completion: 0,
    reasoning: 0,
    reportedCostUsd: 0,
    reportedCostRuns: 0,
    reportedZeroRuns: 0,
    referenceCostUsd: 0,
    referenceCostRuns: 0,
    modelMismatchCostRuns: 0,
    unknownCostRuns: 0,
    models: {},
  };
}

function addEntryToBucket(bucket, entry, price = DEFAULT_REF_PRICE) {
  bucket.runs += 1;
  if (entry.cached) bucket.cachedRuns += 1;
  if (entry.skippedModel) bucket.skippedModelRuns += 1;
  if (entry.status === 'failed' || entry.status === 'error') bucket.failedRuns += 1;
  if (entry.recoveredFrom || entry.status === 'recovered') bucket.recoveredRuns += 1;
  if (isFiniteNonNeg(entry.elapsedMs)) bucket.elapsedMs += Number(entry.elapsedMs);
  if (entry.model) bucket.models[entry.model] = (bucket.models[entry.model] || 0) + 1;

  const u = entry.usage;
  if (!u || typeof u !== 'object') {
    if (!entry.cached && !entry.skippedModel && entry.status !== 'failed') {
      bucket.unknownTokenRuns += 1;
    }
    return;
  }

  bucket.requests += num(u.requests);
  bucket.unknownTokenRequests += num(u.unknownTokenRequests);
  bucket.failedRequests += num(u.failedRequests);
  bucket.retries += num(u.retries);
  bucket.toolErrors += num(u.toolErrors);
  if (u.toolCalls && typeof u.toolCalls === 'object') {
    for (const [name, cnt] of Object.entries(u.toolCalls)) {
      const n = num(cnt);
      if (n > 0) {
        bucket.toolBreakdown[name] = (bucket.toolBreakdown[name] || 0) + n;
        bucket.toolCalls += n;
      }
    }
  }

  const known = hasKnownTokens(u);
  if (known) {
    bucket.tokensKnown = true;
    const p = num(u.prompt);
    const c = num(u.cached);
    const cw = num(u.cacheWrite);
    const unc = num(u.uncached);
    const comp = num(u.completion);
    const reas = num(u.reasoning);
    const out = isFiniteNonNeg(u.output) ? num(u.output) : Math.max(0, comp - reas);
    bucket.prompt += p;
    bucket.cached += c;
    bucket.cacheWrite += cw;
    bucket.uncached += unc;
    bucket.output += out;
    bucket.completion += comp;
    bucket.reasoning += reas;

    if (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd)) {
      bucket.reportedCostUsd += u.costUsd;
      if (u.costUsd > 0 || u.costBasis === 'reported') bucket.reportedCostRuns += 1;
      else bucket.reportedZeroRuns += 1;
    } else {
      const est = (unc / 1e6) * price.input + (comp / 1e6) * price.output + (c / 1e6) * price.cacheRead;
      bucket.referenceCostUsd += est;
      bucket.referenceCostRuns += 1;
      const m = entry.model || u.model || '';
      if (m && !/deepseek[-_/]?v4\.1[-_]?flash/i.test(m)) {
        bucket.modelMismatchCostRuns += 1;
      }
    }
  } else if (!entry.cached && !entry.skippedModel && (num(u.requests) > 0 || num(u.unknownTokenRequests) > 0)) {
    bucket.unknownTokenRuns += 1;
    bucket.unknownCostRuns += 1;
  }
}

function finalizeBucket(b) {
  const totalTokens = b.tokensKnown ? (b.prompt + b.completion) : null;
  const hitRate = b.tokensKnown && b.prompt > 0 ? b.cached / b.prompt : null;
  return {
    ...b,
    prompt: b.tokensKnown ? b.prompt : null,
    cached: b.tokensKnown ? b.cached : null,
    cacheWrite: b.tokensKnown ? b.cacheWrite : null,
    uncached: b.tokensKnown ? b.uncached : null,
    output: b.tokensKnown ? b.output : null,
    completion: b.tokensKnown ? b.completion : null,
    reasoning: b.tokensKnown ? b.reasoning : null,
    totalTokens,
    hitRate,
    reportedCostUsd: +b.reportedCostUsd.toFixed(6),
    referenceCostUsd: +b.referenceCostUsd.toFixed(6),
  };
}

function medianOf(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const normKey = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

export function summarizeUsageLedger(entries, { lastVideos = 10, schedule = null, price = DEFAULT_REF_PRICE } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const totals = emptyBucket();
  const stageMap = new Map();

  // 从 schedule.json 建立 topicId <-> project <-> topic 交叉映射，项目清理后仍能准确合并端到端阶段
  const projectToTopicId = new Map();
  const topicToTopicId = new Map();
  const topicIdToLabel = new Map();
  if (schedule && typeof schedule === 'object') {
    for (const dt of schedule.discoveryTopics || []) {
      if (dt?.id && dt?.topic) {
        topicToTopicId.set(normKey(dt.topic), dt.id);
        topicIdToLabel.set(dt.id, dt.topic);
      }
    }
    for (const item of [...(schedule.items || []), ...(schedule.runs || [])]) {
      const slug = typeof item?.project === 'string' && item.project.trim()
        ? path.basename(item.project.replace(/\\/g, '/').replace(/\/+$/, ''))
        : '';
      const tid = item?.discoveryId || (item?.topic ? topicToTopicId.get(normKey(item.topic)) : null);
      if (slug && tid) projectToTopicId.set(slug, tid);
      if (tid && item?.topic && !topicIdToLabel.has(tid)) topicIdToLabel.set(tid, item.topic);
    }
  }
  // 同时从账本自身补充 project <-> topicId 映射（即使 schedule.json 被轮转裁剪）
  for (const e of list) {
    if (e.project && e.topicId) projectToTopicId.set(e.project, e.topicId);
    if (e.topic && e.topicId) {
      topicToTopicId.set(normKey(e.topic), e.topicId);
      if (!topicIdToLabel.has(e.topicId)) topicIdToLabel.set(e.topicId, e.topic);
    }
  }

  const videoMap = new Map();
  const batchEntries = [];
  const hotspots = [];

  for (const entry of list) {
    addEntryToBucket(totals, entry, price);
    if (!stageMap.has(entry.stage)) stageMap.set(entry.stage, emptyBucket());
    addEntryToBucket(stageMap.get(entry.stage), entry, price);

    // 高耗追踪候选（排除缓存命中与零模型调用）
    const u = entry.usage;
    const entryTotalTok = hasKnownTokens(u) ? (num(u.prompt) + num(u.completion)) : null;
    if (!entry.cached && !entry.skippedModel && (entryTotalTok || isFiniteNonNeg(entry.elapsedMs))) {
      hotspots.push({
        at: entry.at,
        stage: entry.stage,
        status: entry.status,
        project: entry.project || null,
        topic: entry.topic || null,
        model: entry.model || u?.model || null,
        totalTokens: entryTotalTok,
        prompt: hasKnownTokens(u) ? num(u.prompt) : null,
        cached: hasKnownTokens(u) ? num(u.cached) : null,
        completion: hasKnownTokens(u) ? num(u.completion) : null,
        reasoning: hasKnownTokens(u) ? num(u.reasoning) : null,
        elapsedMs: isFiniteNonNeg(entry.elapsedMs) ? Number(entry.elapsedMs) : null,
        sessionId: entry.sessionId || u?.sessionId || null,
        failedRequests: num(u?.failedRequests),
        retries: num(u?.retries),
      });
    }

    // 批量选题构思（discovery:questions）不属于单支视频，单独记在批量阶段统计中，避免跨视频重复平摊失真
    if (entry.stage === 'discovery:questions' && !entry.project) {
      batchEntries.push(entry);
      continue;
    }

    const resolvedTopicId = entry.topicId
      || (entry.project ? projectToTopicId.get(entry.project) : null)
      || (entry.topic ? topicToTopicId.get(normKey(entry.topic)) : null)
      || null;
    const key = resolvedTopicId
      ? `topic:${resolvedTopicId}`
      : entry.project
        ? `project:${entry.project}`
        : entry.topic
          ? `title:${normKey(entry.topic)}`
          : `misc:${entry.taskId || entry.sessionId || entry.at}`;

    if (!videoMap.has(key)) {
      videoMap.set(key, {
        key,
        project: entry.project || null,
        topic: entry.topic || (resolvedTopicId ? topicIdToLabel.get(resolvedTopicId) : null) || null,
        topicId: resolvedTopicId,
        firstAt: entry.at,
        lastAt: entry.at,
        bucket: emptyBucket(),
        stages: new Map(),
        sessions: [],
        productionRuns: 0,
        reviewRuns: 0,
        researchRuns: 0,
      });
    }
    const v = videoMap.get(key);
    if (!v.project && entry.project) v.project = entry.project;
    if (!v.topic && entry.topic) v.topic = entry.topic;
    if (entry.at && (!v.firstAt || entry.at < v.firstAt)) v.firstAt = entry.at;
    if (entry.at && (!v.lastAt || entry.at > v.lastAt)) v.lastAt = entry.at;
    addEntryToBucket(v.bucket, entry, price);
    if (!v.stages.has(entry.stage)) v.stages.set(entry.stage, emptyBucket());
    addEntryToBucket(v.stages.get(entry.stage), entry, price);
    if (entry.stage.startsWith('production:')) v.productionRuns += 1;
    if (entry.stage === 'script-review' || entry.stage === 'content-review') v.reviewRuns += 1;
    if (entry.stage === 'discovery:research') v.researchRuns += 1;
    const sid = entry.sessionId || u?.sessionId;
    if (sid) {
      v.sessions.push({
        stage: entry.stage,
        sessionId: sid,
        status: entry.status,
        totalTokens: entryTotalTok,
        elapsedMs: isFiniteNonNeg(entry.elapsedMs) ? Number(entry.elapsedMs) : null,
      });
    }
  }

  const finalTotals = finalizeBucket(totals);
  const stages = [...stageMap.entries()]
    .map(([stage, b]) => {
      const f = finalizeBucket(b);
      return {
        stage,
        ...f,
        tokenShare: finalTotals.totalTokens && f.totalTokens !== null ? f.totalTokens / finalTotals.totalTokens : null,
        elapsedShare: finalTotals.elapsedMs > 0 ? f.elapsedMs / finalTotals.elapsedMs : null,
      };
    })
    .sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1) || b.elapsedMs - a.elapsedMs);

  const allVideos = [...videoMap.values()]
    .map(v => {
      const f = finalizeBucket(v.bucket);
      const stageBreakdown = [...v.stages.entries()].map(([stage, sb]) => {
        const sf = finalizeBucket(sb);
        return {
          stage,
          ...sf,
          tokenShare: f.totalTokens && sf.totalTokens !== null ? sf.totalTokens / f.totalTokens : null,
          elapsedShare: f.elapsedMs > 0 ? sf.elapsedMs / f.elapsedMs : null,
        };
      });
      return {
        key: v.key,
        label: v.project || v.topic || v.topicId || v.key,
        project: v.project,
        topic: v.topic,
        topicId: v.topicId,
        firstAt: v.firstAt,
        lastAt: v.lastAt,
        productionRuns: v.productionRuns,
        reviewRuns: v.reviewRuns,
        researchRuns: v.researchRuns,
        reworkRuns: Math.max(0, v.productionRuns - 1) + Math.max(0, v.researchRuns - 1),
        ...f,
        stages: stageBreakdown,
        sessions: v.sessions,
      };
    })
    .sort((a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || '')));

  const limit = Number.isInteger(lastVideos) && lastVideos > 0 ? lastVideos : allVideos.length;
  const videos = allVideos.slice(0, limit);

  const knownVideoTokens = allVideos.filter(v => v.totalTokens !== null).map(v => v.totalTokens);
  const videoElapsed = allVideos.filter(v => v.elapsedMs > 0).map(v => v.elapsedMs);
  const spread = {
    videoCount: allVideos.length,
    tokensKnownVideos: knownVideoTokens.length,
    minTokens: knownVideoTokens.length ? Math.min(...knownVideoTokens) : null,
    medianTokens: medianOf(knownVideoTokens),
    maxTokens: knownVideoTokens.length ? Math.max(...knownVideoTokens) : null,
    minElapsedMs: videoElapsed.length ? Math.min(...videoElapsed) : null,
    medianElapsedMs: medianOf(videoElapsed),
    maxElapsedMs: videoElapsed.length ? Math.max(...videoElapsed) : null,
  };

  const topHotspots = hotspots
    .sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1) || (b.elapsedMs ?? -1) - (a.elapsedMs ?? -1))
    .slice(0, 5);

  return {
    version: 1,
    totalEntries: list.length,
    timeRange: list.length ? { firstAt: list[0].at, lastAt: list.at(-1).at } : null,
    totals: finalTotals,
    stages,
    batchIdeationRuns: batchEntries.length,
    videos,
    totalVideos: allVideos.length,
    spread,
    topHotspots,
  };
}
