/* 选题去重纯函数契约：零 I/O、零跨模块依赖。
 *
 * 职责边界：
 *   - 字面 2-gram 兜底 + 底层机制/概念锚点匹配 + 规范化 URL 同源重合检测 + 早期历史压缩格式；
 *   - 不读写磁盘、不联网、不调用模型，供 discovery.mjs 与 discovery-prompts.mjs 单向复用。
 */

const NORM_CACHE = new Map();
const GRAM_CACHE = new Map();
const URL_CACHE = new Map();
const SIG_CACHE = new Map();
const RECORD_META = new WeakMap();
const MAX_CACHE = 2048;
const cachePut = (map, key, val) => {
  if (map.size >= MAX_CACHE) map.delete(map.keys().next().value);
  map.set(key, val);
  return val;
};

function popcount32(x) {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function makeBitSet(set) {
  let lo = 0, hi = 0;
  for (const g of set) {
    let h = (g.charCodeAt(0) * 31 + (g.length > 1 ? g.charCodeAt(1) : 0)) | 0;
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    const bit = (h ^ (h >>> 16)) & 63;
    if (bit < 32) lo |= (1 << bit);
    else hi |= (1 << (bit - 32));
  }
  return { set, size: set.size, lo, hi };
}

/* Exact zero-false-negative upper bound on |A ∩ B| via 64-bit bloom complement:
 * every bit in B(small) \ B(big) witnesses a distinct element in small \ big. */
function jaccardUpperBoundExceeds(a, b, minShared, minScore) {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < minShared) return false;
  const miss = popcount32(small.lo & ~big.lo) + popcount32(small.hi & ~big.hi);
  const maxShared = small.size - miss;
  if (maxShared < minShared) return false;
  return maxShared / (big.size + miss) >= minScore;
}

export const normalized = value => {
  const raw = String(value || '');
  if (!raw) return '';
  const hit = NORM_CACHE.get(raw);
  if (hit !== undefined) return hit;
  return cachePut(NORM_CACHE, raw, raw.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]/gu, ''));
};

function bigramsOf(value) {
  let entry = GRAM_CACHE.get(value);
  if (entry) return entry;
  const set = new Set();
  for (let i = 0; i < value.length - 1; i++) set.add(value.slice(i, i + 2));
  return cachePut(GRAM_CACHE, value, makeBitSet(set));
}

function similarBitSets(a, x, b, y, minLength, minRatio, threshold) {
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = a.length < b.length ? a.length : b.length;
  const maxLen = a.length > b.length ? a.length : b.length;
  if (minLen < minLength || minLen / maxLen < minRatio) return false;
  if (!jaccardUpperBoundExceeds(x, y, 1, threshold)) return false;
  const [small, big] = x.size <= y.size ? [x.set, y.set] : [y.set, x.set];
  let shared = 0;
  for (const part of small) if (big.has(part)) shared++;
  return shared / (x.size + y.size - shared) >= threshold;
}

export function similar(a, b, { minLength = 10, minRatio = 0.75, threshold = 0.8 } = {}) {
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = a.length < b.length ? a.length : b.length;
  const maxLen = a.length > b.length ? a.length : b.length;
  if (minLen < minLength || minLen / maxLen < minRatio) return false;
  return similarBitSets(a, bigramsOf(a), b, bigramsOf(b), minLength, minRatio, threshold);
}

export function sourceIdentity(value) {
  if (typeof value !== 'string' || !value) return null;
  const hit = URL_CACHE.get(value);
  if (hit !== undefined) return hit;
  let result = null;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      url.hash = '';
      for (const key of [...url.searchParams.keys()]) if (/^utm_|^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
      url.searchParams.sort();
      result = url.href;
    }
  } catch {}
  return cachePut(URL_CACHE, value, result);
}

/* 通用高频英文泛词：不能单独作为去重依据 */
const EN_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which', 'how', 'why',
  'llm', 'llms', 'ai', 'gpt', 'chatgpt', 'claude', 'gemini', 'llama', 'openai', 'anthropic', 'google', 'apple', 'meta',
  'agent', 'agents', 'model', 'models', 'system', 'systems', 'data', 'code', 'tool', 'tools', 'user', 'users',
  'task', 'tasks', 'work', 'time', 'cost', 'price', 'study', 'paper', 'research', 'human', 'prompt', 'prompts',
  'text', 'long', 'short', 'high', 'low', 'real', 'test', 'news', 'new', 'use', 'using', 'into', 'over', 'more',
]);

/* 高辨识度中文机制/效应锚点（命中同一特定现象或机制时，即使换了大白话标题也高度疑似撞题） */
const ZH_NAMED_MECHANISMS = [
  '上下文退化', '逆诅咒', '模型崩溃', '自消耗训练', '间接提示注入',
  '捷径学习', '奖励作弊', '规格博弈', '对抗样本', '对抗脆弱性', '姆潘巴',
  '辛普森悖论', '回归均值', '火积云', '火风暴', '实体混淆', '准液态层', '内聚力张力',
  '菌根真菌', '生物标志气体', '查询优化器',
];

/* 组合型机制锚点（修饰词必须与对应主体成对出现，避免“长时程迁移”与“长时程 agent”跨领域误撞） */
const COMPOSITE_MECHANISMS = [
  { id: 'long-horizon-agent', pattern: /(?:长时程.{0,16}(?:agent|智能体)|(?:agent|智能体).{0,16}长时程)/i },
  { id: 'indirect-prompt-injection', pattern: /(?:隐藏指令|间接提示注入|prompt\s*injection)/i },
];

/* 正交维度词（如“计费/定价/花多少钱” vs “技术机制/体验”）：避免把同一产品的不同切口误杀 */
const COST_DIMENSION = /(?:计费|定价|收费|成本|花(?:的)?钱|预算|token\s*算|省(?:下|多少)|账单|订阅费)/i;

/* 中文泛词停用片段：剥除后再做概念相似度，避免“大模型/为什么/机制”制造假相似 */
const ZH_FILLER = /(?:大语言模型|大模型|人工智能|机器学习|深度学习|为什么|凭什么|是不是|会不会|到底|怎么|如何|什么|真的|反而|越来越|其实|问题|机制|原理|原因|现象|过程|影响|变化|研究|实验|分析|系统|技术|方法|模式|表现|效果|任务|内容|工具|模型|以及|还是|或者|一个|一种|两种|同一|不同|普通人|用户|企业|公司|团队)/g;

function extractEnglishTerms(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  // 只提取多词/连字符英文专有机制短语（如 llm-as-a-judge, context rot, mpemba effect, prompt injection），
  // 避免单个泛用英文词（如 coding/cursor/control/github）造成跨题误杀。
  for (const m of s.matchAll(/\b[a-z][a-z0-9]{2,}(?:[- ][a-z][a-z0-9]{1,}){1,3}\b/g)) {
    const phrase = m[0].replace(/\s+/g, ' ').trim();
    const parts = phrase.split(/[- ]/);
    const specificCount = parts.filter(p => p.length >= 4 && !EN_STOP.has(p)).length;
    if (specificCount >= 2 || (parts.length >= 3 && specificCount >= 1)) out.add(phrase);
  }
  return out;
}

function extractZhBigrams(text) {
  const cleaned = String(text || '').replace(ZH_FILLER, ' ').replace(/[^\u4e00-\u9fff]+/g, ' ').trim();
  const grams = new Set();
  for (const seg of cleaned.split(/\s+/)) {
    if (seg.length < 2) continue;
    for (let i = 0; i < seg.length - 1; i++) grams.add(seg.slice(i, i + 2));
  }
  return grams;
}

function jaccardBitSet(a, b, minShared, minScore) {
  if (!jaccardUpperBoundExceeds(a, b, minShared, minScore)) return false;
  const [small, big] = a.size <= b.size ? [a.set, b.set] : [b.set, a.set];
  let shared = 0;
  for (const item of small) if (big.has(item)) shared++;
  return shared >= minShared && shared / (a.size + b.size - shared) >= minScore;
}

function cachedConceptSignature(item = {}) {
  const topic = String(item?.topic || '');
  const subject = String(item?.subject || '');
  const core = String(item?.coreQuestion || '');
  const key = `${topic}\0${subject}\0${core}`;
  const hit = SIG_CACHE.get(key);
  if (hit) return hit;
  const full = `${topic} ${subject} ${core}`;
  const namedZh = new Set(ZH_NAMED_MECHANISMS.filter(term => full.includes(term)));
  for (const { id, pattern } of COMPOSITE_MECHANISMS) {
    if (pattern.test(full)) namedZh.add(id);
  }
  const enTerms = extractEnglishTerms(full);
  const subjectGrams = makeBitSet(extractZhBigrams(subject || topic));
  const coreGrams = makeBitSet(extractZhBigrams(core || topic));
  const isCostAngle = COST_DIMENSION.test(full);
  return cachePut(SIG_CACHE, key, { namedZh, enTerms, subjectGrams, coreGrams, isCostAngle });
}

export function extractConceptSignature(item = {}) {
  const sig = cachedConceptSignature(item);
  return {
    namedZh: new Set(sig.namedZh),
    enTerms: new Set(sig.enTerms),
    subjectGrams: new Set(sig.subjectGrams.set),
    coreGrams: new Set(sig.coreGrams.set),
    isCostAngle: sig.isCostAngle,
  };
}

function signaturesOverlap(sigA, sigB) {
  // 若一方明确讲计费/成本而另一方讲非成本机制，视为正交切口，不误杀
  if (sigA.isCostAngle !== sigB.isCostAngle) return false;

  // 1. 命中同一高辨识度中文机制锚点（如“长时程”“逆诅咒”“辛普森悖论”“模型崩溃”）
  if (sigA.namedZh.size && sigB.namedZh.size) {
    for (const term of sigA.namedZh) {
      if (sigB.namedZh.has(term)) return true;
    }
  }

  // 2. 命中同一高辨识度英文多词专有机制短语（如 context rot / mpemba effect / llm-as-a-judge）
  if (sigA.enTerms.size && sigB.enTerms.size) {
    for (const term of sigA.enTerms) {
      if (sigB.enTerms.has(term)) return true;
    }
  }

  // 3. subject 与 coreQuestion 去泛词后的双重高重叠（防止仅换口语标题绕过）
  if (!jaccardBitSet(sigA.subjectGrams, sigB.subjectGrams, 3, 0.45)) return false;
  return jaccardBitSet(sigA.coreGrams, sigB.coreGrams, 2, 0.35);
}

/**
 * 高精度概念重合判定：只拦截「底层机制或专有概念一致且讲述维度非正交」的改写重复题，
 * 不误杀同一对象下完全不同切口（如“语音打断机制” vs “语音计费成本”）。
 */
export function hasConceptOverlap(a, b) {
  return signaturesOverlap(cachedConceptSignature(a), cachedConceptSignature(b));
}

function recordMeta(item) {
  if (item && typeof item === 'object') {
    const cached = RECORD_META.get(item);
    if (cached && cached.rawTopic === item.topic && cached.rawSubject === item.subject && cached.rawCore === item.coreQuestion) {
      return cached;
    }
    const topic = normalized(item.topic);
    const core = normalized(item.coreQuestion);
    const subject = normalized(item.subject);
    const sig = cachedConceptSignature(item);
    const meta = {
      rawTopic: item.topic, rawSubject: item.subject, rawCore: item.coreQuestion,
      topic, topicGrams: topic.length >= 2 ? bigramsOf(topic) : null,
      core, coreGrams: core.length >= 2 ? bigramsOf(core) : null,
      subject, subjectGrams: subject.length >= 2 ? bigramsOf(subject) : null,
      sig,
    };
    RECORD_META.set(item, meta);
    return meta;
  }
  const topic = normalized(item?.topic);
  const core = normalized(item?.coreQuestion);
  const subject = normalized(item?.subject);
  return {
    topic, topicGrams: topic.length >= 2 ? bigramsOf(topic) : null,
    core, coreGrams: core.length >= 2 ? bigramsOf(core) : null,
    subject, subjectGrams: subject.length >= 2 ? bigramsOf(subject) : null,
    sig: cachedConceptSignature(item),
  };
}

/* 语义判断主靠编辑提示词；本地兜底覆盖字面近似 + 高精度机制/概念锚点重合。 */
export function duplicateOf(item, known) {
  const m = recordMeta(item);
  const { topic, topicGrams, core, coreGrams, subject, subjectGrams, sig: sigItem } = m;
  return known.find(previous => {
    const p = recordMeta(previous);
    if (topic && p.topic && similarBitSets(topic, topicGrams, p.topic, p.topicGrams, 10, 0.75, 0.8)) return true;
    if (core && p.core) {
      if (similarBitSets(core, coreGrams, p.core, p.coreGrams, 10, 0.75, 0.8) &&
        (!subject || !p.subject || similarBitSets(subject, subjectGrams, p.subject, p.subjectGrams, 10, 0.75, 0.8))) return true;
      if (subject && p.subject && subject.length >= 2 && subject === p.subject &&
        similarBitSets(core, coreGrams, p.core, p.coreGrams, 8, 0.6, 0.6)) return true;
    }
    if (signaturesOverlap(sigItem, p.sig)) return true;
    return false;
  });
}

/**
 * 调查完成后的同源重合检测：
 * 共享单一综合报道不直接判重，但若「≥2 篇核心来源重合」或「全部来源重合且概念锚点重叠」，
 * 返回对应历史记录供写进限定提示或阻止自动入队重复翻拍。
 */
export function findSourceOverlap(sources, known, { ignoreId = '', updateOf = '', target = null } = {}) {
  const currentSet = new Set();
  if (Array.isArray(sources)) {
    for (const s of sources) {
      const id = sourceIdentity(s);
      if (id) currentSet.add(id);
    }
  }
  const currentCount = currentSet.size;
  if (!currentCount) return null;
  const sigTarget = target ? cachedConceptSignature(target) : null;
  let best = null;
  for (const previous of Array.isArray(known) ? known : []) {
    if (!previous || previous.id === ignoreId || previous.id === updateOf || previous.status === 'duplicate') continue;
    let sharedSet = null;
    if (Array.isArray(previous.sources)) {
      for (const s of previous.sources) {
        const id = sourceIdentity(s);
        if (id && currentSet.has(id)) {
          if (!sharedSet) sharedSet = new Set();
          sharedSet.add(id);
        }
      }
    }
    const resSources = previous.research?.sources;
    if (Array.isArray(resSources)) {
      for (const s of resSources) {
        const id = sourceIdentity(s?.url);
        if (id && currentSet.has(id)) {
          if (!sharedSet) sharedSet = new Set();
          sharedSet.add(id);
        }
      }
    }
    if (!sharedSet) continue;
    const sharedUrls = [...sharedSet];
    const fullOverlap = sharedUrls.length === currentCount;
    const conceptHit = sigTarget ? signaturesOverlap(sigTarget, cachedConceptSignature(previous)) : false;
    if (sharedUrls.length >= 2 || (fullOverlap && conceptHit)) {
      if (!best || sharedUrls.length > best.sharedUrls.length) {
        best = { previous, sharedUrls, total: currentCount, fullOverlap };
      }
    }
  }
  return best;
}

/**
 * 压缩早期历史条目（第 41 条以后）：在保留简洁标题的同时附带精简机制/对象锚点，
 * 避免模型只看到大白话标题而认不出底层机制已讲过。
 */
export function formatOlderHistoryEntry(item) {
  const title = String(item?.topic || '').trim();
  if (!title) return '';
  const subject = String(item?.subject || '').trim();
  if (!subject) return title;
  const normTitle = normalized(title);
  const normSubj = normalized(subject);
  if (!normSubj || normTitle.includes(normSubj) || normSubj.includes(normTitle)) return title;
  const compactSubj = subject.length > 26 ? subject.slice(0, 26) + '…' : subject;
  return `${title}〔${compactSubj}〕`;
}
