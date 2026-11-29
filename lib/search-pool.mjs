/* 多搜索源配额路由器（低耦合、零外部依赖、额度耗尽平滑轮替与静默降级）。
 *
 * 职责边界：
 * - 只负责管理免费搜索 API 池（Tavily / Brave / Serper / Exa 等），维护按自然月清零的本地配额账本。
 * - 当某家额度用完、返回 402/432/401/403 或 429 限流、或网络超时时，同一次调用内无缝切到下一家可用源；
 *   全部耗尽或未配置时静默返回空结果，绝不抛错阻塞上层业务。
 * - 不依赖 HTTP 服务、UI、OpenCode、intel-feeds.mjs 或 schedule.json；网络客户端与适配器均可注入测试。
 *
 * 凭据与账本默认存于用户私有目录（不进 Git 仓库）：
 *   ~/.config/video-harness/search-providers.json  (0600)
 *   ~/.config/video-harness/search-quota.json      (0600)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PROVIDERS_REL = '.config/video-harness/search-providers.json';
export const QUOTA_REL = '.config/video-harness/search-quota.json';
export const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000; // 429 临时限流冷却 15 分钟

function canonicalUrl(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  try {
    const u = new URL(str);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|ref|source|fbclid|gclid|mc_)/i.test(k)) u.searchParams.delete(k);
    }
    u.hash = '';
    return u.toString();
  } catch {
    return '';
  }
}

function parseDateMs(raw) {
  const str = String(raw || '').trim();
  if (!str) return 0;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : 0;
}

function normalizeResult(item, { source, category = 'ai', score = 1.35 } = {}) {
  const title = String(item?.title || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  const url = canonicalUrl(item?.url || item?.link || '');
  if (!title || !url) return null;
  const publishedMs = parseDateMs(item?.publishedAt || item?.published_date || item?.publishedDate || item?.date || '');
  const snippet = String(item?.snippet || item?.content || item?.description || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  return {
    id: crypto.createHash('sha256').update(url).digest('hex').slice(0, 16),
    title,
    url,
    source: source || 'Search',
    category,
    publishedAt: publishedMs ? new Date(publishedMs).toISOString().slice(0, 10) : '',
    publishedMs,
    snippet,
    score: Number(score) || 1.35,
  };
}

function makeHttpError(status, bodyText) {
  const msg = String(bodyText || '').slice(0, 240);
  const err = new Error(`HTTP ${status}${msg ? ': ' + msg : ''}`);
  err.httpStatus = status;
  return err;
}

/* 可扩展的搜索适配器注册表：每新增一家免费搜索 API，只需在此加一个纯函数。 */
export const SEARCH_ADAPTERS = {
  /* Tavily: 每月 1,000 credits 免费，basic 深度每次消耗 1 credit。 */
  async tavily({ query, apiKey, maxResults = 6, topic = 'news', days = 7, fetchImpl, signal }) {
    const body = {
      api_key: apiKey,
      query,
      search_depth: 'basic',
      max_results: Math.max(1, Math.min(10, Number(maxResults) || 6)),
      topic: topic === 'news' ? 'news' : 'general',
      ...(topic === 'news' && Number.isFinite(days) && days > 0 ? { days: Math.round(days) } : {}),
      include_answer: false,
      include_raw_content: false,
    };
    const res = await fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw makeHttpError(res.status, await res.text().catch(() => ''));
    const data = await res.json();
    const list = Array.isArray(data?.results) ? data.results : [];
    return {
      cost: 1,
      results: list.map(r => normalizeResult({
        title: r.title, url: r.url, snippet: r.content, publishedAt: r.published_date,
      }, { source: 'Tavily' })).filter(Boolean),
    };
  },

  /* Brave Search API: 免费层每月 2,000 次。 */
  async brave({ query, apiKey, maxResults = 6, days = 7, fetchImpl, signal }) {
    const params = new URLSearchParams({
      q: query,
      count: String(Math.max(1, Math.min(10, Number(maxResults) || 6))),
      ...(days <= 1 ? { freshness: 'pd' } : days <= 7 ? { freshness: 'pw' } : { freshness: 'pm' }),
    });
    const res = await fetchImpl(`https://api.search.brave.com/res/v1/web/search?${params}`, {
      method: 'GET',
      headers: { accept: 'application/json', 'x-subscription-token': apiKey },
      signal,
    });
    if (!res.ok) throw makeHttpError(res.status, await res.text().catch(() => ''));
    const data = await res.json();
    const list = Array.isArray(data?.web?.results) ? data.web.results : [];
    return {
      cost: 1,
      results: list.map(r => normalizeResult({
        title: r.title, url: r.url, snippet: r.description, publishedAt: r.page_age || r.age,
      }, { source: 'Brave Search' })).filter(Boolean),
    };
  },

  /* Serper.dev: 注册送 2,500 次 Google 搜索。 */
  async serper({ query, apiKey, maxResults = 6, topic = 'news', fetchImpl, signal }) {
    const endpoint = topic === 'news' ? 'https://google.serper.dev/news' : 'https://google.serper.dev/search';
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ q: query, num: Math.max(1, Math.min(10, Number(maxResults) || 6)) }),
      signal,
    });
    if (!res.ok) throw makeHttpError(res.status, await res.text().catch(() => ''));
    const data = await res.json();
    const list = Array.isArray(data?.news) ? data.news : Array.isArray(data?.organic) ? data.organic : [];
    return {
      cost: 1,
      results: list.map(r => normalizeResult({
        title: r.title, url: r.link, snippet: r.snippet, publishedAt: r.date,
      }, { source: r.source ? `Serper · ${r.source}` : 'Serper' })).filter(Boolean),
    };
  },

  /* Exa: 注册送免费额度，擅长博客/论文语义检索。 */
  async exa({ query, apiKey, maxResults = 6, days = 7, fetchImpl, signal }) {
    const startPublishedDate = Number.isFinite(days) && days > 0
      ? new Date(Date.now() - days * 86400 * 1000).toISOString()
      : undefined;
    const res = await fetchImpl('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({
        query,
        numResults: Math.max(1, Math.min(10, Number(maxResults) || 6)),
        ...(startPublishedDate ? { startPublishedDate } : {}),
        contents: { text: { maxCharacters: 300 } },
      }),
      signal,
    });
    if (!res.ok) throw makeHttpError(res.status, await res.text().catch(() => ''));
    const data = await res.json();
    const list = Array.isArray(data?.results) ? data.results : [];
    return {
      cost: 1,
      results: list.map(r => normalizeResult({
        title: r.title, url: r.url, snippet: r.text || r.summary, publishedAt: r.publishedDate,
      }, { source: 'Exa' })).filter(Boolean),
    };
  },
};

export function providersConfigPath(home = process.env.HOME) {
  if (!home || !path.isAbsolute(home)) return null;
  return path.join(home, PROVIDERS_REL);
}

export function quotaLedgerPath(home = process.env.HOME) {
  if (!home || !path.isAbsolute(home)) return null;
  return path.join(home, QUOTA_REL);
}

function monthKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 7);
}

function atomicWriteJson(file, data) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/* 读取搜索源配置：优先读私有配置文件，其次兼容环境变量（便于快速启用或 CI 测试）。 */
export function loadSearchProviders({ home = process.env.HOME, env = process.env, providers = null } = {}) {
  const rawList = [];
  if (Array.isArray(providers)) {
    rawList.push(...providers);
  } else {
    const file = providersConfigPath(home);
    if (file) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : [];
        rawList.push(...list);
      } catch {}
    }
    // 若配置文件里尚未包含对应环境变量类型，自动作为低优先级兜底补入
    const existingTypes = new Set(rawList.map(p => String(p?.type || p?.id || '').toLowerCase()));
    const envFallbacks = [
      { id: 'tavily-env', type: 'tavily', envKey: 'TAVILY_API_KEY', monthlyLimit: 950, priority: 10 },
      { id: 'brave-env', type: 'brave', envKey: 'BRAVE_API_KEY', monthlyLimit: 1900, priority: 20 },
      { id: 'serper-env', type: 'serper', envKey: 'SERPER_API_KEY', monthlyLimit: 2400, priority: 30 },
      { id: 'exa-env', type: 'exa', envKey: 'EXA_API_KEY', monthlyLimit: 500, priority: 40 },
    ];
    for (const fb of envFallbacks) {
      const key = typeof env?.[fb.envKey] === 'string' ? env[fb.envKey].trim() : '';
      if (key && !existingTypes.has(fb.type)) {
        rawList.push({ id: fb.id, type: fb.type, apiKey: key, monthlyLimit: fb.monthlyLimit, priority: fb.priority, enabled: true });
      }
    }
  }

  return rawList
    .map((p, idx) => {
      if (!p || typeof p !== 'object' || p.enabled === false) return null;
      const type = String(p.type || p.id || '').trim().toLowerCase();
      const id = String(p.id || type || `provider-${idx}`).trim();
      const apiKey = typeof p.apiKey === 'string' ? p.apiKey.trim() : '';
      if (!type || !id || !apiKey) return null;
      const limit = Number(p.monthlyLimit);
      const monthlyLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 950;
      const priority = Number.isFinite(Number(p.priority)) ? Number(p.priority) : (idx + 1) * 10;
      return { id, type, apiKey, monthlyLimit, priority, _order: idx };
    })
    .filter(Boolean)
    .sort((a, b) => (a.priority - b.priority) || (a._order - b._order));
}

export function readQuotaLedger({ home = process.env.HOME, now = Date.now() } = {}) {
  const month = monthKey(now);
  const file = quotaLedgerPath(home);
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.version === 1 && parsed.month === month && parsed.providers && typeof parsed.providers === 'object') {
        return parsed;
      }
    } catch {}
  }
  // 跨月自动清零开启新账本
  return { version: 1, month, providers: {} };
}

function classifyProviderError(error) {
  const status = Number(error?.httpStatus || error?.status || 0);
  const msg = String(error?.message || error || '');
  // 401/402/403/432 或明确额度耗尽文案 -> 本月直接熔断，立刻切下一家
  if ([401, 402, 403, 432].includes(status) || /quota|credit|limit exceeded|out of|exhausted|insufficient|unauthorized|invalid api key/i.test(msg)) {
    return 'exhausted';
  }
  // 429 瞬时频控 -> 短暂冷却 15 分钟，同轮立刻切下一家，但不废掉整月额度
  if (status === 429 || /rate limit|too many requests|throttle/i.test(msg)) {
    return 'rate-limit';
  }
  return 'transient';
}

/* 查看各搜索源本月剩余额度与可用状态（只读，不暴露 apiKey）。 */
export function getSearchPoolStatus({ home = process.env.HOME, env = process.env, providers = null, now = Date.now() } = {}) {
  const list = loadSearchProviders({ home, env, providers });
  const ledger = readQuotaLedger({ home, now });
  return {
    month: ledger.month,
    providers: list.map(p => {
      const rec = ledger.providers[p.id] || {};
      const used = Number(rec.used) || 0;
      const exhausted = Boolean(rec.exhausted) || used >= p.monthlyLimit;
      const coolingDown = Number(rec.cooldownUntil) > now;
      return {
        id: p.id,
        type: p.type,
        priority: p.priority,
        monthlyLimit: p.monthlyLimit,
        used,
        remaining: exhausted ? 0 : Math.max(0, p.monthlyLimit - used),
        available: !exhausted && !coolingDown,
        exhausted,
        cooldownUntil: coolingDown ? rec.cooldownUntil : 0,
        lastError: rec.lastError || null,
      };
    }),
  };
}

/* 核心入口：按优先级自动挑选有额度的搜索源，失败/耗尽时同轮无缝轮替，全耗尽静默返回空列表。 */
export async function searchWithQuota(query, {
  home = process.env.HOME,
  env = process.env,
  providers = null,
  adapters = SEARCH_ADAPTERS,
  fetchImpl = globalThis.fetch,
  maxResults = 6,
  topic = 'news',
  days = 7,
  timeoutMs = 8000,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = Date.now(),
  persist = true,
} = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, exhausted: false, provider: null, results: [], tried: [] };

  const list = loadSearchProviders({ home, env, providers });
  if (!list.length) return { ok: false, exhausted: true, provider: null, results: [], tried: [] };

  const ledger = readQuotaLedger({ home, now });
  const ledgerFile = persist ? quotaLedgerPath(home) : null;
  const tried = [];
  let ledgerDirty = false;

  for (const p of list) {
    const adapter = adapters?.[p.type];
    if (typeof adapter !== 'function') {
      tried.push({ id: p.id, type: p.type, status: 'skipped', reason: 'unsupported-type' });
      continue;
    }
    const rec = ledger.providers[p.id] || (ledger.providers[p.id] = { used: 0, exhausted: false, cooldownUntil: 0, lastError: null, lastUsedAt: 0 });
    if (rec.exhausted || rec.used >= p.monthlyLimit) {
      rec.exhausted = true;
      tried.push({ id: p.id, type: p.type, status: 'skipped', reason: 'quota-exhausted' });
      continue;
    }
    if (rec.cooldownUntil && now < rec.cooldownUntil) {
      tried.push({ id: p.id, type: p.type, status: 'skipped', reason: 'cooldown' });
      continue;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const out = await adapter({
        query: q,
        apiKey: p.apiKey,
        maxResults,
        topic,
        days,
        fetchImpl,
        signal: controller.signal,
      });
      const cost = Math.max(1, Number(out?.cost) || 1);
      rec.used = (Number(rec.used) || 0) + cost;
      rec.lastUsedAt = now;
      rec.lastError = null;
      rec.cooldownUntil = 0;
      if (rec.used >= p.monthlyLimit) rec.exhausted = true;
      ledgerDirty = true;
      if (ledgerFile) atomicWriteJson(ledgerFile, ledger);
      const results = Array.isArray(out?.results) ? out.results : [];
      tried.push({ id: p.id, type: p.type, status: 'ok', count: results.length, used: rec.used, limit: p.monthlyLimit });
      return { ok: true, exhausted: false, provider: p.id, type: p.type, results, tried };
    } catch (error) {
      const kind = classifyProviderError(error);
      rec.lastError = String(error?.message || error).slice(0, 200);
      if (kind === 'exhausted') {
        rec.exhausted = true;
        ledgerDirty = true;
      } else if (kind === 'rate-limit') {
        rec.cooldownUntil = now + Math.max(1000, cooldownMs);
        ledgerDirty = true;
      }
      tried.push({ id: p.id, type: p.type, status: kind, error: rec.lastError });
      // 不中断，直接平滑轮替到下一个可用 provider
    } finally {
      clearTimeout(timer);
    }
  }

  if (ledgerDirty && ledgerFile) atomicWriteJson(ledgerFile, ledger);
  return { ok: false, exhausted: true, provider: null, results: [], tried };
}
