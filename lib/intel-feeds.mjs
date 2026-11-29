/* 零搜索 API 费用的轻量情报收件箱（低耦合、零外部依赖）。
 *
 * 职责边界：
 * - 只负责抓取免费的公开一手信源（RSS/Atom、Hugging Face Daily Papers JSON），
 *   解析、去重、按时效与信号排序，并缓存到 out/intel-inbox.json。
 * - 不依赖 HTTP 服务、UI、OpenCode 或 schedule.json；网络客户端可注入以便单测。
 * - 单个信源超时或报错不影响其他信源，保证无人值守稳定。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const INTEL_INBOX_FILE = 'out/intel-inbox.json';
export const INTEL_FEEDS_CONFIG_FILE = 'out/intel-feeds.json';
export const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000; // 30 分钟本地缓存
export const DEFAULT_WINDOW_HOURS = 72;

export const DEFAULT_INTEL_FEEDS = Object.freeze([
  { id: 'hf-daily-papers', name: 'Hugging Face Daily Papers', type: 'hf-papers', category: 'ai', weight: 1.3, url: 'https://huggingface.co/api/daily_papers' },
  { id: 'hn-frontpage', name: 'Hacker News', type: 'rss', category: 'tech', weight: 1.25, url: 'https://hnrss.org/frontpage?points=100' },
  { id: 'openai-news', name: 'OpenAI News', type: 'rss', category: 'ai', weight: 1.35, url: 'https://openai.com/news/rss.xml' },
  { id: 'deepmind-blog', name: 'Google DeepMind', type: 'rss', category: 'ai', weight: 1.3, url: 'https://deepmind.google/blog/rss.xml' },
  { id: 'hf-blog', name: 'Hugging Face Blog', type: 'rss', category: 'ai', weight: 1.2, url: 'https://huggingface.co/blog/feed.xml' },
  { id: 'simon-willison', name: 'Simon Willison', type: 'rss', category: 'ai', weight: 1.15, url: 'https://simonwillison.net/atom/everything/' },
  { id: 'arxiv-cs-ai', name: 'arXiv cs.AI', type: 'rss', category: 'ai', weight: 1.0, url: 'https://rss.arxiv.org/rss/cs.AI' },
  { id: 'quanta-mag', name: 'Quanta Magazine', type: 'rss', category: 'science', weight: 1.15, url: 'https://api.quantamagazine.org/feed/' },
  { id: 'nature-news', name: 'Nature', type: 'rss', category: 'science', weight: 1.1, url: 'https://www.nature.com/nature.rss' },
]);

function decodeEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripHtml(text) {
  return decodeEntities(text)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tagText(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? m[1].trim() : '';
}

function atomLink(block) {
  const alt = block.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i)
    || block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*\/?>/i)
    || block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
  if (alt?.[1]) return decodeEntities(alt[1]).trim();
  const text = tagText(block, 'link');
  return decodeEntities(text).trim();
}

function parseDateMs(raw) {
  const str = stripHtml(raw);
  if (!str) return 0;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : 0;
}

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

function itemId(url, title) {
  return crypto.createHash('sha256').update(url || title).digest('hex').slice(0, 16);
}

/* 解析 RSS 2.0 与 Atom XML，不依赖第三方 XML 库。 */
export function parseRssOrAtom(xml, feed = {}) {
  const raw = String(xml || '');
  if (!raw.trim()) return [];
  const blocks = [];
  for (const m of raw.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) blocks.push(m[1]);
  if (!blocks.length) {
    for (const m of raw.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) blocks.push(m[1]);
  }
  const out = [];
  for (const block of blocks) {
    const title = stripHtml(tagText(block, 'title')).slice(0, 220);
    const url = canonicalUrl(atomLink(block) || tagText(block, 'guid'));
    if (!title || !url) continue;
    const dateRaw = tagText(block, 'pubDate') || tagText(block, 'published') || tagText(block, 'updated') || tagText(block, 'dc:date');
    const publishedMs = parseDateMs(dateRaw);
    const descRaw = tagText(block, 'description') || tagText(block, 'summary') || tagText(block, 'content:encoded') || tagText(block, 'content');
    const snippet = stripHtml(descRaw).slice(0, 240);
    out.push({
      id: itemId(url, title),
      title,
      url,
      source: feed.name || feed.id || 'RSS',
      feedId: feed.id || 'rss',
      category: feed.category || 'general',
      publishedAt: publishedMs ? new Date(publishedMs).toISOString().slice(0, 10) : '',
      publishedMs,
      snippet,
      score: Number(feed.weight) || 1,
    });
  }
  return out;
}

/* 解析 Hugging Face Daily Papers JSON API。 */
export function parseHfDailyPapers(json, feed = {}) {
  if (!Array.isArray(json)) return [];
  const out = [];
  for (const entry of json) {
    const paper = entry?.paper || entry;
    const title = stripHtml(paper?.title || entry?.title || '').slice(0, 220);
    const paperId = typeof paper?.id === 'string' ? paper.id.trim() : '';
    const url = canonicalUrl(paperId ? `https://huggingface.co/papers/${paperId}` : (entry?.url || paper?.url || ''));
    if (!title || !url) continue;
    const publishedMs = parseDateMs(entry?.publishedAt || paper?.publishedAt || '');
    const upvotes = Math.max(0, Number(paper?.upvotes ?? entry?.upvotes ?? 0) || 0);
    const snippet = stripHtml(paper?.summary || entry?.summary || '').slice(0, 240);
    const baseWeight = Number(feed.weight) || 1.3;
    out.push({
      id: itemId(url, title),
      title,
      url,
      source: feed.name || 'Hugging Face Daily Papers',
      feedId: feed.id || 'hf-daily-papers',
      category: feed.category || 'ai',
      publishedAt: publishedMs ? new Date(publishedMs).toISOString().slice(0, 10) : '',
      publishedMs,
      snippet,
      upvotes,
      score: Number((baseWeight + Math.min(2, Math.log10(upvotes + 1))).toFixed(2)),
    });
  }
  return out;
}

/* 读取自定义信源清单（若存在 out/intel-feeds.json），否则使用内置默认免费源。 */
export function loadIntelFeeds(root) {
  if (root) {
    const customPath = path.join(root, INTEL_FEEDS_CONFIG_FILE);
    try {
      const parsed = JSON.parse(fs.readFileSync(customPath, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.feeds) ? parsed.feeds : null;
      if (list && list.length) {
        return list.filter(f => f && typeof f.url === 'string' && /^https?:\/\//i.test(f.url) && f.enabled !== false);
      }
    } catch {}
  }
  return [...DEFAULT_INTEL_FEEDS];
}

async function fetchOneFeed(feed, { fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(feed.url, {
      headers: {
        'user-agent': 'video-harness-intel/1.0 (+local-rss-reader)',
        accept: feed.type === 'hf-papers' ? 'application/json' : 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (feed.type === 'hf-papers') {
      const data = await res.json();
      return parseHfDailyPapers(data, feed);
    }
    const text = await res.text();
    return parseRssOrAtom(text, feed);
  } finally {
    clearTimeout(timer);
  }
}

function normTitle(title) {
  return String(title || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/* 并发拉取所有免费信源，过滤时间窗口、去重并按时效+权重排序。 */
export async function refreshIntelInbox(root, {
  feeds = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  windowHours = DEFAULT_WINDOW_HOURS,
  maxItems = 80,
  now = Date.now(),
  persist = true,
} = {}) {
  const activeFeeds = Array.isArray(feeds) ? feeds : loadIntelFeeds(root);
  const errors = [];
  const rawItems = [];

  await Promise.all(activeFeeds.map(async feed => {
    try {
      const items = await fetchOneFeed(feed, { fetchImpl, timeoutMs });
      rawItems.push(...items);
    } catch (error) {
      errors.push({ feedId: feed.id || feed.url, name: feed.name || feed.id, error: error?.message || String(error) });
    }
  }));

  const cutoff = windowHours > 0 ? now - windowHours * 3600 * 1000 : 0;
  const seenUrl = new Set();
  const seenTitle = new Set();
  const deduped = [];
  for (const item of rawItems) {
    if (cutoff && item.publishedMs && item.publishedMs < cutoff) continue;
    const tKey = normTitle(item.title);
    if (!tKey || seenUrl.has(item.url) || seenTitle.has(tKey)) continue;
    seenUrl.add(item.url);
    seenTitle.add(tKey);
    const ageHours = item.publishedMs ? Math.max(0, (now - item.publishedMs) / 3600000) : 24;
    const recencyBoost = Math.max(0.2, 1.5 - ageHours / Math.max(24, windowHours));
    deduped.push({
      ...item,
      rank: Number(((Number(item.score) || 1) * recencyBoost).toFixed(3)),
    });
  }

  deduped.sort((a, b) => (b.rank - a.rank) || ((b.publishedMs || 0) - (a.publishedMs || 0)));
  const items = deduped.slice(0, maxItems);
  const inbox = {
    version: 1,
    fetchedAt: now,
    windowHours,
    feedCount: activeFeeds.length,
    okFeeds: activeFeeds.length - errors.length,
    errors,
    items,
  };

  if (persist && root) {
    const file = path.join(root, INTEL_INBOX_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(inbox, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  return inbox;
}

export function readIntelInbox(root) {
  if (!root) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, INTEL_INBOX_FILE), 'utf8'));
    if (parsed?.version === 1 && Array.isArray(parsed.items)) return parsed;
  } catch {}
  return null;
}

/* 按用户关注方向从收件箱筛选最相关的高信号情报条目（纯函数）。 */
export function selectIntelForQuery(items, query = '', { limit = 12 } = {}) {
  if (!Array.isArray(items) || !items.length) return [];
  const q = String(query || '').toLowerCase();
  const wantsAi = /\b(ai|llm|agent|gpt|claude|gemini|model|rag|ml|nlp)\b|大模型|人工智能|机器学习|模型|智能体/i.test(q);
  const wantsScience = /\b(science|bio|physics|nature|med|neuro|gene|protein)\b|科学|生物|物理|医学|神经|生命|自然/i.test(q);
  const wantsTech = /\b(tech|code|dev|data|compute|cloud|open\s?source|rust|python)\b|技术|计算机|编程|数据|开源|工程|算法/i.test(q);
  const keywords = [...new Set(q.split(/[\s、,，;；｜|/／]+/).filter(w => w.length >= 2))];

  const scored = items.map(item => {
    let bonus = 0;
    const text = `${item.title} ${item.snippet || ''} ${item.source || ''}`.toLowerCase();
    for (const kw of keywords) {
      if (text.includes(kw)) bonus += 1.2;
    }
    if (wantsAi && item.category === 'ai') bonus += 0.8;
    if (wantsScience && item.category === 'science') bonus += 0.8;
    if (wantsTech && item.category === 'tech') bonus += 0.6;
    return { item, total: (Number(item.rank) || Number(item.score) || 1) + bonus };
  });

  scored.sort((a, b) => b.total - a.total);
  return scored.slice(0, Math.max(1, limit)).map(x => x.item);
}

/* 统一入口：优先读未过期的本地缓存，过期或缺失则免费拉取刷新。 */
export async function getIntelInbox(root, {
  query = '',
  limit = 12,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  forceRefresh = false,
  now = Date.now(),
  fetchImpl = globalThis.fetch,
  feeds = null,
  windowHours = DEFAULT_WINDOW_HOURS,
} = {}) {
  let inbox = !forceRefresh ? readIntelInbox(root) : null;
  const fresh = inbox && Number.isFinite(inbox.fetchedAt) && (now - inbox.fetchedAt) <= maxAgeMs && inbox.items.length > 0;
  if (!fresh) {
    inbox = await refreshIntelInbox(root, { feeds, fetchImpl, windowHours, now, persist: Boolean(root) });
  }
  return {
    ...inbox,
    selected: selectIntelForQuery(inbox.items, query, { limit }),
  };
}
