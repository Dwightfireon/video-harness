/* lib/script-craft.mjs —— 口播「抓人 / 节奏 / 口语」确定性体检（script-check 的一部分）
 *
 * 定位：clarity 管讲没讲清、humanize 管去 AI 味与字幕，本文件补它们都不管的三件事：
 *   1. 开头钩子：S1 前两句不得只是复述选题或主体；最好落在具体数字、画面或矛盾上；
 *   2. 节奏与口语：整场没有一句短促句、全稿没有一句对观众说话、书面连词过密；
 *   3. 具体锚点：整场只有抽象判断，没有数字、名称、引语或时间。
 *
 * 设计约束（来自 docs/agent-text-ablation-2026-12-04.md 与 script-check 的防死循环原则）：
 *   - 纯函数、零依赖、零模型调用；只输出定位线索与可直接照抄的改写方向，不改原稿。
 *   - 只有「开场复述选题」一条是 P0（一次就能修好）；其余全部是 P1，且同类合并成一条，
 *     整份报告最多 4 条，避免诱发反复改稿。
 *   - 只对「新建项目」生效：PROJECT.json 的 createdAt 不早于 CRAFT_EPOCH，或调用方显式 force。
 *     已在制作的旧项目行为完全不变。VH_SCRIPT_CRAFT=0 可整体关闭。
 */
import fs from 'node:fs';
import path from 'node:path';

export const CRAFT_EPOCH = Date.parse('2026-12-05T11:50:00Z');
export const PUNCH_MAX_CJK = 10;

const CJK_RE = /[\u4e00-\u9fff]/g;
const cjk = text => (String(text || '').match(CJK_RE) || []).length;

/* 数量词锚点。单独的「一个/一条/一步」满篇都是，不算具体；「一百/一万」这类才算。 */
const QUANTITY_RE = /(?:[二三四五六七八九十百千万亿两几半][零一二三四五六七八九十百千万亿两几半]*|一[十百千万亿][零一二三四五六七八九十]*)[个台块条家人次张份亿美元年月天秒分场层道步页行]/;
const ANCHOR_RES = [
  /\d/, // 阿拉伯数字
  /[「『“"][^」』”"]{2,}[」』”"]/, // 引语或专名
  /[A-Za-z]{2,}/, // 英文专名/缩写
  QUANTITY_RE,
  /第[一二三四五六七八九十]/,
];
const TIME_RE = /这周|本周|今天|昨天|去年|今年|上周|上个月|当天|同一天/;
const hasAnchor = text => ANCHOR_RES.some(re => re.test(text));
/* 钩子用的严格锚点：不把英文产品名算数（「这一期讲 OpenDesign」只是报幕）。 */
const hasStrongAnchor = text => ANCHOR_RES.filter(re => !/A-Za-z/.test(re.source)).some(re => re.test(text));

const TENSION_RE = /[？?]|为什么|凭什么|怎么会|怎么能|竟|居然|偏偏|反而|却|可是|但是|然而|没想到|撒谎|\d/;
const ADDRESS_RE = /你|咱们|咱|大家/;
/* 书面连词/代词：口播里读出来像公文。刻意不收「但是/所以/因为」这类口语也常用的词。 */
const WRITTEN_RE = /此外|与此同时|鉴于|据悉|据称|倘若|诸如|以及|并且|而非|亦|予以|该(?![死])|其(?!他|实|中|次)/;
const ATTRIBUTION_SRC = '起诉书(?:说|称|写)|起诉材料说|报道(?:同时)?写明|据报道|她(?:还)?表示|他(?:还)?表示|她认为|他认为|公告(?:说|称|写)|称[，：]';
const ATTRIBUTION_RE = new RegExp(ATTRIBUTION_SRC, 'g');
const ATTRIBUTION_ONE = new RegExp(ATTRIBUTION_SRC);
const WEAK_ENDING_RE = /(?:值得(?:我们)?(?:持续)?关注|拭目以待|未来可期|让我们(?:共同)?期待|还有很长的路要走|这是一个值得思考的问题|仁者见仁|见仁见智)/;
const VAGUE_QUANT_RE = /(?:大幅(?:提升|提高|降低|下降|缩减|增长|增加)|显著(?:提升|提高|降低|改善|减少)|极大(?:提升|提高|降低|缩短)|成倍(?:增长|提升|放大)|海量(?:数据|用户|请求))/g;
const TECH_TOKEN_RE = /\b[A-Za-z][A-Za-z0-9-]{2,}\b/g;

function parseScenes(markdown) {
  const scenes = [];
  let current = null;
  for (const raw of String(markdown || '').split('\n')) {
    const heading = /^##\s+S(\d+)\s*[·•\-—]?\s*(.*)$/.exec(raw);
    if (heading) {
      current = { scene: Number(heading[1]), title: (heading[2] || '').trim(), lines: [] };
      scenes.push(current);
      continue;
    }
    if (/^##\s/.test(raw)) { current = null; continue; }
    const line = /^\s*\d+[.、)]\s+(.+)$/.exec(raw);
    if (current && line) current.lines.push(line[1].trim());
  }
  return scenes.filter(s => s.lines.length > 0);
}

function metaField(markdown, label) {
  const m = new RegExp(`\\*\\*${label}\\*\\*\\s*[：:]\\s*(.+)`).exec(markdown);
  return m ? m[1].trim() : '';
}

function stripPunct(text) {
  return String(text || '').replace(/[\s，。、：；！？“”「」『』（）()《》\-—·,.:;!?"']/g, '');
}

function bigrams(text) {
  const s = stripPunct(text);
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

/* 开场句是否只是复述选题：含主体原文，或大部分二字组都出自选题且没有任何数字。 */
export function restatesTopic(line, topicTexts) {
  const text = stripPunct(line);
  if (!text || hasStrongAnchor(line)) return false;
  for (const t of topicTexts) {
    const topic = stripPunct(t);
    if (topic.length >= 6 && text.includes(topic)) return true;
  }
  if (hasStrongAnchor(line)) return false;
  const lineGrams = bigrams(line);
  if (lineGrams.size < 4) return false;
  const topicGrams = new Set(topicTexts.flatMap(t => [...bigrams(t)]));
  let hit = 0;
  for (const g of lineGrams) if (topicGrams.has(g)) hit++;
  return hit / lineGrams.size >= 0.5;
}

/* 在全稿里挑一句最具体的候选，给作者「照这个方向改」的参照。 */
function pickHookCandidate(scenes) {
  let best = null;
  for (const sc of scenes) {
    if (sc.scene === 1) continue;
    sc.lines.forEach((text, i) => {
      const n = cjk(text);
      if (n < 8 || n > 28) return;
      if (!/\d|[「『“]/.test(text)) return;
      let score = 0;
      if (/\d/.test(text)) score += 2;
      if (QUANTITY_RE.test(text)) score += 1;
      if (/[「『“]/.test(text)) score += 1;
      if (/却|竟|居然|反而|偏偏|没有|不是|而是/.test(text)) score += 1;
      if (ATTRIBUTION_ONE.test(text)) score -= 1;
      if (!best || score > best.score) best = { score, scene: sc.scene, index: i + 1, text };
    });
  }
  return best && best.score >= 2 ? best : null;
}

export function craftEnabled(project, { force = false } = {}) {
  if (process.env.VH_SCRIPT_CRAFT === '0') return false;
  if (force) return true;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(project, 'PROJECT.json'), 'utf8'));
    const at = Date.parse(meta?.createdAt || '');
    return Number.isFinite(at) && at >= CRAFT_EPOCH;
  } catch {
    return false;
  }
}

export function analyzeScriptCraftText(markdown, { topic = '' } = {}) {
  const scenes = parseScenes(markdown);
  const p0 = [];
  const p1 = [];
  if (!scenes.length) return { applied: true, p0, p1, stats: { scenes: 0 } };

  const allLines = scenes.flatMap(s => s.lines);
  const topicTexts = [topic, metaField(markdown, '主体'), (/^#\s+(.+)$/m.exec(markdown) || [])[1] || '']
    .map(t => String(t || '').replace(/^脚本[：:]\s*/, '').trim())
    .filter(Boolean);

  /* 1) 开头钩子：前 3 句（约 10 秒）内必须出现具体数字、设问或反差 */
  const s1 = scenes.find(s => s.scene === 1) || scenes[0];
  const opening = s1.lines.slice(0, 3);
  const restated = s1.lines.slice(0, 2).map((l, i) => ({ l, i })).filter(x => restatesTopic(x.l, topicTexts));
  const hookSignal = opening.some(l => TENSION_RE.test(l) || hasStrongAnchor(l));
  const candidate = pickHookCandidate(scenes);
  const candidateNote = candidate
    ? `可参考本稿最具体的一句：S${candidate.scene} 第 ${candidate.index} 句「${candidate.text}」，把它或同类的具体一幕提到开头`
    : '改成素材里最具体的一幕、一个数字或一个反差';
  if (restated.length && !hookSignal) {
    p0.push({
      kind: 'hook-restate',
      scene: s1.scene,
      msg: `开场前三句既在复述选题/主体（「${restated[0].l.slice(0, 24)}…」），又没有任何数字、设问或反差，观众前 10 秒得不到新信息。${candidateNote}；选题名留给标题，不用在第一句重说。`,
    });
  } else if (restated.length) {
    p1.push({
      kind: 'hook-restate',
      scene: s1.scene,
      msg: `开场第 ${restated.map(x => x.i + 1).join('/')} 句只是在复述选题/主体（「${restated[0].l.slice(0, 24)}…」），白占了最宝贵的第一句。${candidateNote}，或直接删掉这句、让第一句就是那个具体的东西。`,
    });
  } else if (!hookSignal) {
    p1.push({
      kind: 'hook-no-tension',
      scene: s1.scene,
      msg: `开场前三句没有数字、设问或反差，容易读成新闻导语。${candidateNote}。`,
    });
  }

  /* 2) 节奏：整场没有短促句 */
  const longScenes = scenes.filter(s => s.lines.length >= 6);
  const noPunch = longScenes.filter(s => !s.lines.some(l => cjk(l) <= PUNCH_MAX_CJK));
  if (longScenes.length >= 2 && noPunch.length >= Math.max(2, Math.ceil(longScenes.length / 2))) {
    p1.push({
      kind: 'rhythm-no-punch',
      scene: noPunch[0].scene,
      msg: `${noPunch.length}/${longScenes.length} 个场（${noPunch.slice(0, 6).map(s => 'S' + s.scene).join('、')}）没有一句 ≤${PUNCH_MAX_CJK} 字的短句，整片是同一个呼吸长度。每场挑一个结论或转折单独成句（例：「就差这一步。」「问题出在这。」），不要为此切碎因果。`,
    });
  }

  /* 3) 口语：全稿没有对观众说话 */
  if (allLines.length >= 40) {
    const hasQuestion = allLines.some(l => /[？?]/.test(l));
    const hasAddress = allLines.some(l => ADDRESS_RE.test(l));
    if (!hasQuestion && !hasAddress) {
      p1.push({
        kind: 'no-address',
        msg: '全稿没有一句设问（？），也没有一次「你/咱们」，是单向播报。挑 1–2 处观众最可能卡住的地方，直接替他问出来再回答（例：「那为什么拦不住？」）。',
      });
    }
  }

  /* 4) 口语：书面连词过密 / 同一归因句式反复 */
  const written = allLines.filter(l => WRITTEN_RE.test(l));
  const attributions = allLines.reduce((n, l) => n + (l.match(ATTRIBUTION_RE) || []).length, 0);
  const writtenRatio = written.length / allLines.length;
  const attrRatio = attributions / allLines.length;
  if (writtenRatio >= 0.1 || attributions >= 8 || attrRatio >= 0.15) {
    const parts = [];
    if (writtenRatio >= 0.1) parts.push(`${written.length} 句带书面连词/代词（此外、以及、该、其…）`);
    if (attributions >= 8 || attrRatio >= 0.15) parts.push(`「起诉书说/她表示」一类归因句式出现 ${attributions} 次`);
    p1.push({
      kind: 'written-register',
      msg: `${parts.join('；')}，读出来像公文。限定条件（指控、未判决）要保留，但同一归因每稿只在最关键处明说，其余用主语直述，书面词换成口语。`,
    });
  }

  /* 5) 具体锚点：整场只有抽象判断 */
  const noAnchor = scenes.filter(s => s.lines.length >= 5 && !s.lines.some(l => hasAnchor(l) || TIME_RE.test(l)));
  if (noAnchor.length) {
    p1.push({
      kind: 'scene-no-anchor',
      scene: noAnchor[0].scene,
      msg: `${noAnchor.slice(0, 6).map(s => 'S' + s.scene).join('、')} 整场没有数字、名称、引语或时间，只有抽象判断。每场补一个观众能想象的具体物件/数字/一幕（有来源才补，没有就收窄判断，不编造）。`,
    });
  }

  /* 6) 术语大小写前后不一致（如同一份稿子混写 vLLM / vllm 或 OpenAI / openai） */
  const tokenVariants = new Map();
  for (const line of allLines) {
    TECH_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TECH_TOKEN_RE.exec(line)) !== null) {
      const tok = m[0];
      const lower = tok.toLowerCase();
      let map = tokenVariants.get(lower);
      if (!map) { map = new Map(); tokenVariants.set(lower, map); }
      map.set(tok, (map.get(tok) || 0) + 1);
    }
  }
  const inconsistentTerms = [];
  for (const [, variants] of tokenVariants) {
    if (variants.size < 2) continue;
    const keys = [...variants.keys()];
    // 只对含内部大写/缩写形态的专有词或各方均出现 ≥2 次的混写告警，避免普通英文句首大写误报
    const hasBrandCasing = keys.some(k => /[a-z][A-Z]|[A-Z]{2,}/.test(k));
    const bothMulti = [...variants.values()].filter(n => n >= 2).length >= 2;
    if (hasBrandCasing || bothMulti) {
      inconsistentTerms.push(keys.slice(0, 3).join(' / '));
    }
  }
  if (inconsistentTerms.length) {
    p1.push({
      kind: 'term-inconsistency',
      msg: `同一专有名词在脚本里大小写不统一（${inconsistentTerms.slice(0, 4).join('；')}），字幕里会显得粗糙；请全稿统一成同一种拼写。`,
    });
  }

  /* 7) 结尾乏力空话：最后一场末两句以「值得持续关注/未来可期/拭目以待」收尾 */
  const lastScene = scenes[scenes.length - 1];
  const weakEnding = scenes.length >= 2 && lastScene.lines.slice(-2).some(l => WEAK_ENDING_RE.test(l) && !/\d/.test(l));
  if (weakEnding) {
    p1.push({
      kind: 'weak-ending',
      scene: lastScene.scene,
      msg: `结尾 S${lastScene.scene} 落在「值得关注 / 拭目以待 / 未来可期」一类空泛收束上，看完记忆点会散掉；请收在一个具体判断、真实取舍或前文问题的明确答案上。`,
    });
  }

  /* 8) 无数字支撑的模糊量词夸大（如「大幅提升/显著降低/海量数据」多次出现却全场无具体数字） */
  const vagueScenes = [];
  let vagueCount = 0;
  for (const sc of scenes) {
    if (sc.lines.length < 4) continue;
    const joined = sc.lines.join(' ');
    const hits = joined.match(VAGUE_QUANT_RE);
    if (hits && !/\d/.test(joined) && !QUANTITY_RE.test(joined)) {
      vagueCount += hits.length;
      vagueScenes.push(`S${sc.scene}(${hits[0]})`);
    }
  }
  if (vagueCount >= 2) {
    p1.push({
      kind: 'vague-quantifier',
      msg: `检出 ${vagueCount} 处无数字支撑的模糊程度词（${vagueScenes.slice(0, 4).join('、')}），所在场次没有任何具体数字或基准；有来源就补实测幅度，没数据就收窄表述。`,
    });
  }

  const stats = {
    scenes: scenes.length,
    lines: allLines.length,
    punchLines: allLines.filter(l => cjk(l) <= PUNCH_MAX_CJK).length,
    questions: allLines.filter(l => /[？?]/.test(l)).length,
    addressLines: allLines.filter(l => ADDRESS_RE.test(l)).length,
    attributionPhrases: attributions,
    writtenLines: written.length,
    scenesWithoutAnchor: noAnchor.length,
    inconsistentTerms: inconsistentTerms.length,
    weakEnding,
    vagueQuantifiers: vagueCount,
  };
  return { applied: true, p0, p1: p1.slice(0, 4), stats };
}

export function analyzeScriptCraft(project, options = {}) {
  if (!craftEnabled(project, options)) return { applied: false, p0: [], p1: [], stats: {} };
  let scriptText = options.scriptText;
  if (typeof scriptText !== 'string') {
    const scriptPath = path.join(project, '脚本.md');
    if (!fs.existsSync(scriptPath)) return { applied: false, p0: [], p1: [], stats: {} };
    scriptText = fs.readFileSync(scriptPath, 'utf8');
  } else if (!scriptText) {
    return { applied: false, p0: [], p1: [], stats: {} };
  }
  let topic = options.topic || '';
  if (!topic) {
    try { topic = JSON.parse(fs.readFileSync(path.join(project, 'PROJECT.json'), 'utf8'))?.name || ''; } catch {}
  }
  return analyzeScriptCraftText(scriptText, { topic });
}
