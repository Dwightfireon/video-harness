/* 选题材料规则：纯函数，不访问网络/磁盘，不把模型自报的检索当工具证据。 */
import { dateOnly, normalizeTopicResearch } from './topic-contract.mjs';
import { classifyDiscipline, isExplicitTech, DISCIPLINE } from './discovery-prompts.mjs';
export { dateOnly, normalizeTopicResearch } from './topic-contract.mjs';
const clean = (value, max = 2000) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const compact = value => String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const dayMs = 86400000;
function urlKey(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = ''; return url.href;
  } catch { return null; }
}

const localDayStr = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/* 只执行可明确解析的时间范围；其余原文限制仍交给编辑，不假称全部已机器校验。 */
export function discoveryWindow(query, now = Date.now()) {
  const today = localDayStr(now), end = Date.parse(today + 'T00:00:00Z');
  const range = String(query).match(/(\d{4}-\d{2}-\d{2})\s*(?:至|到|~|～)\s*(\d{4}-\d{2}-\d{2})/);
  if (range && dateOnly(range[1]) && dateOnly(range[2]) && range[1] <= range[2]) {
    if (range[1] > today) return null; // never produce inverted interval (from > to)
    return { from: range[1], to: range[2] < today ? range[2] : today, explicit: true };
  }
  if (/昨天|昨日/.test(query)) { const day = new Date(end - dayMs).toISOString().slice(0, 10); return { from: day, to: day }; }
  if (/今天|今日/.test(query)) return { from: new Date(end - 2 * dayMs).toISOString().slice(0, 10), to: today };
  const match = String(query).match(/(?:最近|过去|近)\s*(\d{1,3}|一|两|二|三|七|十)?\s*(天|日|周|个月|月)/);
  if (!match) return null;
  if (match[1] !== undefined && /^\d+$/.test(match[1]) && Number(match[1]) <= 0) return null;
  const count = Number(match[1]) || ({ 一: 1, 两: 2, 二: 2, 三: 3, 七: 7, 十: 10 }[match[1]]) || 1;
  const days = Math.min(3650, count * ({ 天: 1, 日: 1, 周: 7, 个月: 30, 月: 30 }[match[2]]));
  return { from: new Date(end - (days - 1) * dayMs).toISOString().slice(0, 10), to: today };
}

export function createDiscoveryResearchAccumulator() {
  return { searches: [], pages: [], failures: [], seenQueries: new Set() };
}

export function applyDiscoveryResearchEvent(acc, event) {
  if (event?.type !== 'tool_use') return acc;
  const part = event.part || {}, state = part.state || {};
  const tool = part.tool || event.tool, input = state.input || {};
  // 失败的工具调用要留证据：否则界面只会说“没搜到”，用户不知道是没额度、被拦还是网络问题。
  if (['websearch', 'webfetch'].includes(tool) && state.status !== 'completed') {
    const error = clean(state.error || state.output, 300) || ('工具调用未完成（' + (state.status || '未知状态') + '）');
    const statusMatch = /HTTP\s*(\d{3})|status\s+code\s*\(?(\d{3})\b/i.exec(error);
    acc.failures.push({ tool, target: clean(tool === 'websearch' ? input.query : input.url, 300), error,
      status: statusMatch ? (statusMatch[1] || statusMatch[2]) : null });
    return acc;
  }
  if (state.status !== 'completed' || typeof state.output !== 'string' || !state.output.trim()) return acc;
  if (tool === 'websearch') {
    const query = clean(input.query, 2000);
    if (query && !acc.seenQueries.has(query)) {
      acc.seenQueries.add(query);
      acc.searches.push({ query, output: state.output });
    }
  }
  if (tool === 'webfetch') {
    const url = urlKey(input.url);
    // 失败页/拦截页不能当原文，模型也不得用搜索摘要补成“已读”。
    const blocked = /^(?:#\s*)?(?:error\s*:|failed\s*:|fetch failed|access denied\b|verify you are human\b|just a moment\b|请完成验证|访问被拒绝)|cloudflare ray id\s*:/i.test(state.output.trim());
    if (url && !blocked) acc.pages.push({ url, body: state.output });
  }
  return acc;
}

export function collectDiscoveryResearch(events) {
  const acc = createDiscoveryResearchAccumulator();
  for (const event of events) applyDiscoveryResearchEvent(acc, event);
  return { searches: acc.searches, pages: acc.pages, failures: acc.failures };
}

const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
function dateInQuote(date, quote) {
  if (!dateOnly(date)) return false;
  const [y, m, d] = date.split('-').map(Number), value = compact(quote).toLowerCase();
  const numeric = new RegExp(`(?<!\\d)${y}\\s*(?:[-/.]|年)\\s*0?${m}\\s*(?:[-/.]|月)\\s*0?${d}(?:日|号)?(?!\\d)`);
  const month = months[m - 1], enMonth = `(?:${month}|${month.slice(0, 3)}\\.?)`;
  return numeric.test(value) || new RegExp(`\\b${enMonth}\\s+0?${d}(?:st|nd|rd|th)?[,]?\\s+${y}\\b`).test(value) ||
    new RegExp(`\\b0?${d}\\s+${enMonth}[,]?\\s+${y}\\b`).test(value);
}

/* ---------- 按学科分层的权威来源域名白名单 ----------
 * 只用于"不要求一手论文全文"的放宽路径，不影响一般的原文可读性检查。
 * 营销号、问答帖、AI 水文无论哪个学科都拒绝。 */
const NATURAL_SCIENCE_AUTHORITATIVE = /(?:^|\.)(?:nature\.com|science\.org|sciencedirect\.com|cell\.com|pnas\.org|thelancet\.com|nejm\.org|bmj\.com|nih\.gov|cdc\.gov|who\.int|nasa\.gov|noaa\.gov|quantamagazine\.org|sciencedaily\.com|phys\.org|eurekalert\.org|ncbi\.nlm\.nih\.gov|pmc\.ncbi\.nlm\.nih\.gov)$/i;
const SOCIAL_SCIENCE_AUTHORITATIVE = /(?:^|\.)(?:oecd\.org|worldbank\.org|imf\.org|ilo\.org|pewresearch\.org|nber\.org|ssrn\.com|ourworldindata\.org|brookings\.edu|rand\.org|piie\.com|cepr\.org|voxeu\.org|journals\.uchicago\.edu|academic\.oup\.com|cambridge\.org|jstor\.org)$/i;
const PHILOSOPHY_AUTHORITATIVE = /(?:^|\.)(?:plato\.stanford\.edu|iep\.utm\.edu|philpapers\.org|jstor\.org|cambridge\.org|academic\.oup\.com|gutenberg\.org|sacred-texts\.com|marxists\.org|earlymoderntexts\.com)$/i;
/* 所有学科通用拒绝名单：营销号、鸡汤、论坛、AI水文 */
const JUNK_DOMAINS = /(?:^|\.)(?:zhihu\.com|quora\.com|reddit\.com|medium\.com|csdn\.net|jianshu\.com|toutiao\.com|sohu\.com|163\.com|sina\.com\.cn|baijiahao\.baidu\.com|mp\.weixin\.qq\.com|zhuanlan\.zhihu\.com)$/i;

function domainOf(rawUrl) {
  try { return new URL(rawUrl).hostname.toLowerCase(); } catch { return ''; }
}

export function isAuthoritativeForDiscipline(url, discipline) {
  const host = domainOf(url);
  if (!host) return false;
  if (JUNK_DOMAINS.test(host)) return false;
  switch (discipline) {
    case DISCIPLINE.NATURAL_SCIENCE: return NATURAL_SCIENCE_AUTHORITATIVE.test(host);
    case DISCIPLINE.SOCIAL_SCIENCE: return SOCIAL_SCIENCE_AUTHORITATIVE.test(host);
    case DISCIPLINE.PHILOSOPHY: return PHILOSOPHY_AUTHORITATIVE.test(host);
    default: return false;
  }
}

export function assessDiscoveryCandidate(candidate, { sources, research, now = Date.now(), window = null, discipline: explicitDiscipline } = {}) {
  const reject = reason => ({ ok: false, reason });
  if (!['news', 'evergreen', 'opinion'].includes(candidate.kind)) return reject('未区分新闻、深度材料与观点思辨');
  if (![candidate.selectionReason, candidate.why, candidate.outline].every(value => clean(value).length >= 12)) return reject('推荐理由或讲述材料不足');
  const allowed = new Set((sources || []).map(urlKey).filter(Boolean)), evidence = [], caveats = [];
  const today = localDayStr(now);
  /* 检测学科：外部可显式指定，否则从候选文本中推断 */
  const discipline = explicitDiscipline || classifyDiscipline([candidate.topic, candidate.coreQuestion, candidate.why, candidate.outline].filter(Boolean).join(' '));
  const pagesByUrl = new Map();
  for (const p of (Array.isArray(research?.pages) ? research.pages : [])) {
    let bucket = pagesByUrl.get(p.url);
    if (!bucket) { bucket = []; pagesByUrl.set(p.url, bucket); }
    bucket.push(p);
  }
  const compactBodies = new Map();
  const bodyOf = page => {
    let cached = compactBodies.get(page);
    if (cached === undefined) { cached = compact(page.body); compactBodies.set(page, cached); }
    return cached;
  };
  for (const item of (Array.isArray(candidate.evidence) ? candidate.evidence : []).slice(0, 8)) {
    const url = urlKey(item?.url), quote = clean(item?.quote), supports = clean(item?.supports, 1000);
    const compactQuote = compact(quote);
    if (!url || !allowed.has(url) || compactQuote.length < 40 || supports.length < 12) continue;
    /* 通用拒绝：营销号等垃圾域名的内容不可作为依据 */
    if (JUNK_DOMAINS.test(domainOf(url))) continue;
    const pages = pagesByUrl.get(url);
    if (!pages) continue;
    const page = pages.find(p => bodyOf(p).includes(compactQuote));
    if (!page) continue;
    const pageBody = bodyOf(page);
    const entry = { url, title: clean(item.title, 300), sourceType: item.sourceType, quote, supports };
    for (const [key, quoteKey] of [['publishedAt', 'publicationQuote'], ['eventDate', 'eventQuote']]) {
      const date = dateOnly(item[key]), dateQuote = clean(item[quoteKey], 600);
      const publicationOnly = key === 'eventDate' && /^(?:(?:last\s+)?(?:published|updated|posted)(?:\s+(?:on|at))?\s*[:：]?\s*\d|(?:last\s+)?(?:published|updated|posted)\s*[:：]\s*|(?:发表|发布|更新)(?:日期|时间|于)\s*[:：]?)/i.test(dateQuote);
      const compactDateQuote = compact(dateQuote);
      if (!publicationOnly && date && date <= today && compactDateQuote.length >= 8 && pageBody.includes(compactDateQuote) && dateInQuote(date, dateQuote)) {
        entry[key] = date; entry[quoteKey] = dateQuote;
      } else if (item[key]) caveats.push(key === 'eventDate' ? '事件日期未能匹配原文，未采信' : '发表日期未能匹配原文，未采信');
    }
    if (!evidence.some(old => old.url === url)) evidence.push(entry);
  }
  if (!evidence.length) return reject('没有可匹配已读取原文的有效片段');
  if (candidate.kind === 'news' && !evidence.some(item => item.eventDate)) return reject('新闻缺少可核对的事件日期');
  const dateKey = candidate.kind === 'news' ? 'eventDate' : 'publishedAt';
  const enforceWindow = Boolean(window && (candidate.kind === 'news' || window.explicit));
  if (enforceWindow && !evidence.some(item => item[dateKey] >= window.from && item[dateKey] <= window.to)) return reject('材料日期不在明确要求的时间范围内');
  if (window && !enforceWindow && !evidence.some(item => item[dateKey] && item[dateKey] >= window.from && item[dateKey] <= window.to)) {
    caveats.push(candidate.kind === 'opinion' ? '本题为观点思辨材料，未按近期时间范围排除较早资料' : '本题为长期机制材料，未按近期时间范围排除较早资料');
  }
  const explicitTech = isExplicitTech([candidate.topic, candidate.subject, candidate.coreQuestion, candidate.why, candidate.outline].filter(Boolean).join(' '));
  if (!window) {
    const cutoff90d = new Date(now - 90 * dayMs).toISOString().slice(0, 10);
    if (candidate.kind === 'news' && !evidence.some(item => item.eventDate && item.eventDate >= cutoff90d)) {
      return reject(explicitTech ? 'AI 新闻类选题材料已超过近 90 天默认时效窗口' : '新闻动态类选题材料已超过近 90 天默认时效窗口');
    }
    if (explicitTech) {
      const cutoff18m = new Date(now - 540 * dayMs).toISOString().slice(0, 10);
      const inferDateFromUrl = rawUrl => {
        const s = String(rawUrl || '');
        const arxiv = s.match(/arxiv\.org\/(?:abs|html|pdf)\/(\d{2})(0[1-9]|1[0-2])\.\d{4,5}/i);
        if (arxiv) return `20${arxiv[1]}-${arxiv[2]}-01`;
        const ymd = s.match(/\/(20\d{2})\/(0[1-9]|1[0-2])(?:\/(0[1-9]|[12]\d|3[01]))?\//);
        if (ymd) return `${ymd[1]}-${ymd[2]}-${ymd[3] || '01'}`;
        return null;
      };
      const dated = evidence.map(item => item.eventDate || item.publishedAt || inferDateFromUrl(item.url)).filter(Boolean);
      if (candidate.kind === 'evergreen' && dated.length > 0 && !dated.some(d => d >= cutoff18m)) {
        return reject('AI/技术类选题全部依据均早于近 18 个月，需补充近期进展或新模型复现材料后再入队');
      }
    }
  }
  if (!evidence.some(item => item.publishedAt)) caveats.push('来源发表日期未确认');
  /* 按学科与材料定位分层的一手来源要求 */
  const hasPrimary = evidence.some(item => item.sourceType === 'primary');
  if (!hasPrimary) {
    if (candidate.kind === 'opinion' || discipline === DISCIPLINE.OPINION) {
      caveats.push('观点与思辨类依据，已核对引文出处；涉及的客观事实前提与论证自洽性仍需在写稿时把关');
    } else if (discipline === DISCIPLINE.TECH) {
      caveats.push('未提供一手来源，需在写稿时继续追溯');
    } else if (discipline === DISCIPLINE.PHILOSOPHY) {
      /* 哲学：权威学术百科（SEP/IEP/PhilPapers）直接作为一级依据，不要求一手论文 */
      const hasPhilAuthority = evidence.some(item => isAuthoritativeForDiscipline(item.url, DISCIPLINE.PHILOSOPHY));
      if (hasPhilAuthority) {
        caveats.push('依据来自权威学术百科/综述，非一手论文');
      } else {
        caveats.push('未提供一手来源或权威学术百科，需在写稿时继续追溯');
      }
    } else if (discipline === DISCIPLINE.SOCIAL_SCIENCE) {
      /* 社科：机构报告/工作论文/政策简报直接作为一级依据 */
      const hasSocialAuthority = evidence.some(item => isAuthoritativeForDiscipline(item.url, DISCIPLINE.SOCIAL_SCIENCE));
      if (hasSocialAuthority) {
        caveats.push('依据来自权威机构报告/工作论文，非一手实证论文');
      } else {
        caveats.push('未提供一手来源或权威机构报告，需在写稿时继续追溯');
      }
    } else if (discipline === DISCIPLINE.NATURAL_SCIENCE) {
      /* 自然科学：允许「摘要/DOI页 + 权威解读」组合 */
      const hasNatSciAuthority = evidence.some(item => isAuthoritativeForDiscipline(item.url, DISCIPLINE.NATURAL_SCIENCE));
      if (hasNatSciAuthority) {
        caveats.push('核心论文在付费墙后，依据来自权威机构解读，非开放全文');
      } else {
        caveats.push('未提供一手来源，需在写稿时继续追溯');
      }
    } else {
      caveats.push('未提供一手来源，需在写稿时继续追溯');
    }
  }
  if (clean(candidate.limitations)) caveats.push(clean(candidate.limitations, 500));
  const result = normalizeTopicResearch({ version: 1, kind: candidate.kind, checkedAt: now,
    selectionReason: candidate.selectionReason, caveats: [...new Set(caveats)], sources: evidence }, sources);
  return { ok: true, research: result, sources: evidence.map(item => item.url), discipline };
}
