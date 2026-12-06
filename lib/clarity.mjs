/* lib/clarity.mjs —— 解释质量评估器（references/clarity.md 的机器可查部分）
 *
 * 能查的（硬性）：
 *   1. 术语首现未定义：脚本里第一次出现的关键词/英文标识符/引号词，必须当场解释，或在「## 术语」表登记
 *   2. 依赖倒挂/缺失：每场的「← 依赖：…」只能指向更早的场；开场场必须写「无」
 *   3. 开场依赖未闭合：前 3 句里出现的术语，必须已定义（因为还没有任何台阶可站）
 *   4. 术语表定义必须含「它是什么」的动作词，不能是另一个未解释抽象词
 * 只能提示的（待审，不算通过也不算失败）：
 *   5. 因果缺中段：出现因为/所以/导致/才能…但没有机制类词（通过/步骤/过程/把…变成/先…再…）
 *   6. 关键结论附近没有可见的“依据 → 变化/判断规则 → 结论”桥（待登记，不猜语义）
 *   7. 抽象空转：整句只有抽象名词（能力/体系/机制/流程/价值/生态），没有具体对象、数字、例子
 *   8. 内部术语表不等于口播解释；强类比需要逐项对应与边界（只提示，不自动判语义）
 * 输出：审查-解释.md（含每场「隐性知识追问」清单）
 */
import fs from 'node:fs';
import path from 'node:path';
import { authorEvidenceStatus, evidenceComparisonMarkdown } from './author-evidence.mjs';

/* ---------- 读取 ---------- */
function readIf(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }

/* 受众基线：从 方案.md 抓「已经知道 / 不知道」两段（支持冒号标记、表格，以及「## 受众基线」下的自然段写法） */
function audienceBaseline(方案, { legacy = false } = {}) {
  const known = [], unknown = [];
  let mode = null, columns = null, inBaselineSection = false;
  const clean = line => line.replace(/\*\*|__/g, '').trim();
  const kind = text => /^(?:观众|读者)?(?:已经知道|已知)$/.test(clean(text)) ? 'known'
    : new RegExp('^(?:观众|读者)?(?:不知道|尚未知道|不清楚|还不知道)' + (legacy ? '$' : '(?:\\s*[/／、]\\s*容易误解)?$')).test(clean(text)) ? 'unknown' : null;
  const push = (line, targetMode = mode) => {
    // 去掉行首标记与引用符号，按顿号/逗号/分号切项
    const items = line.replace(/^[-*>\s]+/, '').split(/[、，,；;]/).map(s => s.trim())
      .map(s => s.replace(/^[`「『"]+|[`」』"]+$/g, '').trim())
      .filter(s => s.length >= 2 && (legacy ? s.length <= 40 : true));
    (targetMode === 'known' ? known : unknown).push(...items);
  };
  for (const raw of 方案.split('\n')) {
    const line = clean(raw);
    if (line.startsWith('|')) {
      const cells = line.replace(/^\||\|$/g, '').split('|').map(clean);
      if (cells.some(cell => kind(cell))) { columns = cells.map(kind); mode = null; continue; }
      if (columns && !cells.every(cell => /^:?-+:?$/.test(cell))) {
        cells.forEach((cell, i) => { if (columns[i]) { mode = columns[i]; push(cell); } });
      }
      mode = null;
      continue;
    }
    columns = null;
    if (!line) { mode = null; continue; }                       // 空行结束当前段
    if (/^#{1,6}\s/.test(line)) {
      mode = null;
      inBaselineSection = !legacy && /^#{1,6}\s*.*(?:受众基线|初始认知)/.test(line);
      continue;
    }
    if (/^(#|\|)/.test(line)) continue;
    if (/^(?:已经知道|已知|观众已经知道|读者已经知道)(?:\s*[（(][^）)]{0,30}[）)])?\s*[：:]/.test(line)) {
      mode = 'known';
      push(line.replace(/^[^：:]*[：:]/, ''));
      continue;
    }
    if ((legacy
      ? /^(?:观众|读者)?(不知道|尚未知道|不清楚|还不知道)\s*[：:]/
      : /^(?:观众|读者)?(不知道|尚未知道|不清楚|还不知道)(?:\s*[/／、]\s*容易误解)?(?:\s*[（(][^）)]{0,30}[）)])?\s*[：:]/).test(line)) {
      mode = 'unknown';
      push(line.replace(/^[^：:]*[：:]/, ''));
      continue;
    }
    if (mode) { push(line); continue; }
    // 自然段形式的受众基线（如「默认他们知道囊胚是什么，但不清楚高置信细胞比例怎么来的」）
    if (inBaselineSection) {
      for (const sent of line.split(/[。！？]/)) {
        const s = sent.trim();
        if (!s) continue;
        const mKnown = s.match(/(?:默认|假定|通常)?(?:他们|观众|读者)?(?:已经)?(?:知道|了解|听说过)([^；。，,]*?)(?=(?:[，,；]\s*(?:但|不过|但是|却|并不|不|没|尚)|$))/);
        if (mKnown?.[1]) push(mKnown[1].replace(/是什么|的基本概念/g, ''), 'known');
        const mUnknown = s.match(/(?:但|不过|但是|却|也)?(?:并)?(?:不知道|不清楚|不了解|不熟悉|没读过|尚未知道|缺少)([^。；]+)/);
        if (mUnknown?.[1]) push(mUnknown[1].replace(/(?:是什么|这种指标怎么来的|怎么来的|的用法|的方法学)$/g, ''), 'unknown');
      }
    }
  }
  return { known: [...new Set(known)], unknown: [...new Set(unknown)] };
}

/* 脚本：## Sm · 标题 + 编号行；以及可选的 ## 术语 / ## 概念台阶 / ## 数字与来源 */
function parseScript(md) {
  const scenes = [];
  const terms = {};           // 术语 -> 定义
  let cur = null, section = null;
  for (const raw of md.split('\n')) {
    const h = raw.match(/^##\s+(.*)$/);
    if (h) {
      const title = h[1].trim();
      const sm = title.match(/^S(\d+)\s*[·•\-—]?\s*(.*)$/);
      if (sm) { cur = { n: +sm[1], title: sm[2], lines: [], deps: null }; scenes.push(cur); section = 'scene'; continue; }
      section = /术语/.test(title) ? 'terms' : /台阶/.test(title) ? 'ladder' : 'other';
      cur = null; continue;
    }
    if (cur && section === 'scene') {
      const dep = raw.match(/^←\s*依赖\s*[：:]\s*(.+)$/);
      if (dep) { cur.deps = dep[1].trim(); continue; }
      const lm = raw.match(/^\s*(\d+)[.、)]\s*(.+)$/);
      if (lm) cur.lines.push(lm[2].trim());
      continue;
    }
    if (section === 'terms' && raw.trim()) {
      const tm = raw.match(/^\s*[-*|]?\s*([^：:|]+?)\s*[：:|]\s*(.+)$/);
      if (tm) terms[tm[1].trim()] = tm[2].trim();
    }
  }
  return { scenes, terms };
}

/* ---------- 术语提取 ---------- */
// 只挡「对任何受众都属常识、解释反而啰嗦」的日常消费词/通用单位（协议：不要无意义地重复常识）；
// 任何技术专业词/框架/模型架构/论文缩写（如 NLP/MoE/Token/Transformer/BERT/GPT/RLVR/vLLM/SVG）一律不豁免，交给受众基线或当场解释。
const STOP = new Set([
  'AI', 'IT', 'OK', 'App', 'APP', 'Bug', 'bug',
  'iPhone', 'iOS', 'Android', 'Google', 'ChatGPT',
  'GB', 'MB', 'TB', 'Pro', 'Max', 'Pro Max',
  'CPU', 'GPU', 'Wi-Fi', 'USB', 'PDF', 'PNG', 'JPG', 'JPEG', 'CEO',
]);
const ENGLISH_FUNC_WORDS = new Set(['is', 'are', 'am', 'was', 'were', 'the', 'and', 'a', 'an', 'to', 'of', 'in', 'on', 'she', 'he', 'it', 'they', 'we', "it's", "don't"]);
const EXAMPLE_LINE_RE = /(?:英语|英文|例子|比如|例如|逐个单词|翻译成|句子|拆成|词根|子词)/;

function isEnglishExamplePhrase(phrase, contextLine) {
  if (!EXAMPLE_LINE_RE.test(contextLine)) return false;
  const words = phrase.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length >= 2 && words.filter(w => ENGLISH_FUNC_WORDS.has(w)).length >= 1) return true;
  if (words.length === 1 && /['’]/.test(words[0])) return true;
  return false;
}

function extractTerms(text, drop) {
  const found = new Map();          // term -> 首个出现的行号
  const dropSet = new Set();
  const dropList = [];
  for (const d of drop) {
    if (!d) continue;
    dropSet.add(d);
    dropList.push(d);
  }
  const lines = Array.isArray(text) ? text : text.split('\n');
  lines.forEach((l, i) => {
    const prev = i > 0 ? lines[i - 1] : '';
    const lineCtx = prev + ' ' + l;
    const cands = [];
    // 连续英文词组（如 Simon Willison / Google Drive / SWE-bench Verified 或完整英文例句）整体提取，兼容撇号缩写并去掉末尾句点
    for (const m of l.matchAll(/[A-Za-z][A-Za-z0-9_.+#/'’-]*(?:\s+[A-Za-z][A-Za-z0-9_.+#/'’-]*){0,7}/g)) {
      const cleaned = m[0].replace(/[.。]+$/, '').trim();
      if (cleaned.length < 2) continue;
      if (ENGLISH_FUNC_WORDS.has(cleaned.toLowerCase())) continue;
      if (isEnglishExamplePhrase(cleaned, lineCtx)) continue;
      cands.push(cleaned);
    }
    // 引号内容要区分「概念」与「台词/例子」：
    //   台词/例子通常带语气词、标点、口语（「行，我看看」「哦，好吧」），不当作术语
    //   概念才是短名词性短语（「下次一定」「边界两件套」）
    for (const m of l.matchAll(/[「『"“]([^」』"”]{2,20})[」』"”]/g)) {
      const q = m[1];
      if (/[，。！？、；：]/.test(q)) continue;            // 含标点 → 台词，不是术语
      if (/^[那这他她我你](是|要|说|看)/.test(q)) continue;
      if (/^(行|哦|好|嗯|对|就是|可以|没事)/.test(q) && q.length <= 4) continue;  // 口语应答
      if (q.length > 10 && /[他她我你我们]/.test(q)) continue;   // 完整句子（带主语）→ 例子
      if (/(会不会|能不能|要不要|不接|不回|不行|谢谢)/.test(q) && q.length > 6) continue;   // 口语规则句/抱怨句
      if (/^(别|不|没事|行|哦|嗯)/.test(q) && q.length <= 6) continue;                       // 短口语（「别冲突」）
      if (/[了着过]/.test(q) && EXAMPLE_LINE_RE.test(lineCtx)) continue;                     // 语境中的动作例句（「喝了一杯」）
      // 普通中文疑问/判断/动作短句与日常抽象名词不是需要词典定义的专业术语
      if (/^(?:降幅|涨幅|比例|上限|下限|成本|效果|差距|风险|前提|条件|边界|结果|过程|原理|方法|标准|范围|重点|核心|原因|变化|影响|问题|答案|结论|细节|规则|指标|数据|模型|方案|工具|系统|平台|套餐|额度|替身|尺子|门槛|底线|红线)$/.test(q)) continue;
      if (/(?:像不像|有多像|有没有|差在哪|发生了什么|不知道|对得上|对不上|站不住|多少算够|够不够|算不算|干什么|长不成|更准确|模型里有|在某阶段|怎么|为什么|像到什么程度|能代表)/.test(q)) continue;
      if (/[吗呢么呀吧啊]$/.test(q)) continue;
      if (q.length >= 6 && /(?:里有|发生了|正在|已经|不能|不会|没有|可以|必须|应该|能代表)/.test(q)) continue;
      cands.push(q);
    }
    for (const c of cands) {
      const t = c.trim();
      if (!t || t.length < 2) continue;
      if (STOP.has(t) || dropSet.has(t) || found.has(t)) continue;
      if (dropList.some(d => t.includes(d) || d.includes(t))) continue;
      found.set(t, i + 1);
    }
  });
  return found;
}

/* 判断「术语首次出现处」是否当场解释了它（术语锚定，不能用整行有冒号就算过） */
const DEF_VERB = /(是|指的是|意思是|即|叫做|称为|也就是|所谓)/;
const TERM_DEF_CACHE = new Map();
function termDefPatterns(term) {
  let pat = TERM_DEF_CACHE.get(term);
  if (pat) return pat;
  const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  pat = {
    parenAfter: new RegExp(esc + '\\s*[（(][^）)]{2,}[）)]'),
    parenBefore: new RegExp('[（(][^）)]{4,}[）)]\\s*' + esc),
    commaDef: new RegExp(esc + '[」』”"]?\\s*[，,]\\s*(?:是(?!否|不是)|指的是|(?:的)?(?:意思|含义|定义)是|即|叫做|称为|也就是)\\s*\\S'),
    inlineDef: new RegExp(esc + '[」』”"]?\\s*(?:是(?!否|不是)|指的是|(?:的)?(?:意思|含义|定义)是|即|叫做|称为|也就是|(?:位于|在最|贴着|包在|负责|专门|用来|用于|参与形成|日后(?:长成|形成)))\\s*\\S'),
    clauseEndDef: new RegExp(esc + '[」』”"]?\\s*(?:指的是|(?:的)?(?:意思|含义|定义)是)\\s*$'),
    colonDef: new RegExp(esc + '\\s*(——|：|:|=|＝)\\s*\\S'),
    nextDef: new RegExp(esc + '[」』”"]?\\s*(?:是(?!否|不是)|指的是|(?:的)?(?:意思|含义|定义)是|即|叫做|称为|也就是|可以表示)\\s*\\S'),
    metaphorDef: new RegExp(esc + '[^。；]{0,16}(当|作为|用来)[^。；]{0,10}(标尺|例子|比喻|方式|方法|标准)'),
  };
  if (TERM_DEF_CACHE.size > 512) TERM_DEF_CACHE.clear();
  TERM_DEF_CACHE.set(term, pat);
  return pat;
}
function hasDefinition(lines, idx, term, { legacy = false } = {}) {
  const line = lines[idx] || '';
  const next = lines[idx + 1] || '';
  const pat = termDefPatterns(term);
  // 1) 术语后紧跟括号注释：Artifact（一次运行留下的文件）
  if (pat.parenAfter.test(line)) return true;
  // 2) 术语前有括号解释再给术语：（跑完一次留下的文件）Artifact
  if (pat.parenBefore.test(line)) return true;
  // 3) 同一小句或紧邻逗号里对术语下定义：X 是… / X，是… / X 指的是… / X：…… / X —— ……
  if (!legacy && pat.commaDef.test(line)) return true;
  const clauses = line.split(/[，,。；;]/);
  const ci = clauses.findIndex(c => c.includes(term));
  if (ci >= 0) {
    const c = clauses[ci];
    if (legacy ? DEF_VERB.test(c) : pat.inlineDef.test(c)) return true;
    if (!legacy && (clauses[ci + 1] || '').trim() && pat.clauseEndDef.test(c)) return true;
    if (pat.colonDef.test(c)) return true;
    // 4) 「X，也就是 Y」/「X，既可以表示 Y」：下一小句在解释
    const nx = (clauses[ci + 1] || '').trim();
    if (/^(也就是|即|指的是|意思是|包括|换成|既可以表示|可以表示|表示)/.test(nx)) return true;
  }
  // 5) 下一句整句在解释该术语
  if (legacy ? next.includes(term) && DEF_VERB.test(next) : pat.nextDef.test(next)) return true;
  // 6) 引号短语紧跟同位语/用途说明，也算当场解释：
  //    「下次一定」的期票 / 用「婚礼你到底想邀谁」当标尺 / 作为例子
  const pos = line.indexOf(term);
  const after = pos >= 0 ? line.slice(pos + term.length, pos + term.length + 24) : '';
  if ((legacy ? /^[」』”"）)]?\s*(的|是指|指的是|当|作为|用来|就是)/ : /^[」』”"）)]?\s*(是指|指的是|就是)/).test(after)) return true;
  if (pat.metaphorDef.test(line)) return true;
  return false;
}

/* 具名实体身份同位语：当人名、机构名、开源项目、论文或评测集在口播里已带出中文身份标签
 * （如「开源老兵 Simon Willison」「独立评测机构 METR」「知名框架 Django」「METR 团队」），
 * 观众已能听懂其角色归属，不再逼迫作者套用「X 是指…」词典句式或为避检删掉真名打哑谜。
 * 注意：仅对未列入 方案.md「不知道」清单的顺带专有名词生效；核心必讲概念仍走严格定义检查。 */
const ROLE_PREFIX_RE = /(?:开发者|程序员|工程师|老兵|创始人|联合创始人|作者|博主|研究者|教授|博士|学者|[\u4e00-\u9fff]{1,4}学家|主持人|嘉宾|负责人|首席执行官|总监|设计师|机构|团队|实验室|公司|厂商|平台|网站|社区|播客|节目|频道|期刊|杂志|大学|学院|组织|框架|工具|软件|客户端|系统|应用|插件|语言|大模型|小模型|模型|套餐|档位|方案|版本|系列|论文|报告|实验|(?:评测|数据|测试|修补|问题|任务|代码)?集|榜单|基准(?:测试)?|项目|仓库|程序库|服务|(?:一档|一份|一种|一款|最便宜的|最强的|名叫|叫作|叫做|名为|简称为?|英文叫|英语叫|英文称|英文全称(?:叫|是)?|写作|读作)|(?<!不|别|没)叫)\s*(?:[「『"“《])?$/;
const ROLE_SUFFIX_RE = /^(?:[」』"”》])?\s*(?:的)?(?:团队|机构|实验室|公司|平台|网站|播客|节目|项目|仓库|框架|工具|软件|客户端|大模型|小模型|模型|套餐|方案|版本|系列|论文|报告|实验|评测集?|基准|系统|插件|服务|语言|对照组|实验组|教授|博士|本人)/;

const ENUM_ROLE_CONTEXT_RE = /(?:模型|套餐|档位|一档|那档|四档|几档|工具|平台|系统|框架|期刊|杂志|公司|厂商|机构|团队|系列|版本|产品|服务|款)/;
/* 不透明实验/标准代号（如 H/TDM、N2B、PALLY、EPSC、HSLA、NHTSA、NCAP）在口播里列举仍会制造听觉黑箱，不走列举自动放行 */
const OPAQUE_CODE_RE = /^(?:[A-Z]{3,6}|[A-Z0-9]{1,4}\/[A-Z0-9]{2,6}|[A-Z]{2,5}\s*\d{2,4}|[A-Z]\d[A-Z])$/;

function hasEntityAppositive(lines, idx, term) {
  const line = lines[idx] || '';
  const pos = line.indexOf(term);
  if (pos < 0) return false;
  const before = line.slice(Math.max(0, pos - 18), pos);
  const after = line.slice(pos + term.length, pos + term.length + 14);
  if (ROLE_PREFIX_RE.test(before) || ROLE_SUFFIX_RE.test(after)) return true;
  if (OPAQUE_CODE_RE.test(term.trim())) return false;
  // 并列列举场景（如「比如 MiniMax、Hy4、GLM」「它们是 Claude Haiku、GPT-6 Luna」）
  const prev = lines[idx - 1] || '';
  const isListed = /(?:比如|例如|包括|分别是|依次是|它们是|其中有|叫|为|、|，|和|以及|还有)\s*$/.test(before)
    || /^[，,、和及与]/.test(after);
  if (isListed && (ENUM_ROLE_CONTEXT_RE.test(line) || ENUM_ROLE_CONTEXT_RE.test(prev))) return true;
  return false;
}

/* ---------- 抽象/因果启发式 ---------- */
const ABSTRACT = /(能力|体系|机制|流程|价值|生态|范式|框架|方法|思路|策略|理念|模式|维度|层面|赋能|闭环|抓手)/g;
const CONCRETE = /(\d|[一二三四五六七八九十]+[个项条步秒天]|例如|比如|举个例子|字段|文件|按钮|命令行|截图|表格|目录|节点|如图|如下|姓名|金额|时间)/;
const CAUSAL = /(因为|所以|因此|导致|才能|就会|于是|从而)/;
const MECHANISM = /(通过|步骤|过程|先把|然后|再|第一步|每一步|把.{0,12}(变成|拆成|分成|写成)|中间|一开始|接着)/;
// 只识别需要观众据此作判断或采取行动的句子。不是给每句结论贴标签，
// 更不以“所以”一词代替完整推导。
const CLAIM = /(优先|建议|应该|该(?:选|用|做)|选择|适合|更对题|更值得|不要(?:选|用)|推荐|领先|优于|胜过|更强|更高(?:分|效|准确))/;
const BRIDGE = /(把.{0,16}(变成|拆成|分成|写成)|先.{0,18}(再|然后)|(?:导致|使得|从而|因此|所以|这样).{0,16}(能|会|让|使)|如果.{0,24}(就|再|才)|当.{0,24}时|解决.{0,20}(问题|痛点)|意味着|换句话说|也就是说)/;

function unknownTerm(value) {
  const quoted = value.match(/[「“"]([^」”"]{2,20})[」”"]/);
  if (quoted) return quoted[1];
  return value.replace(/^(?:不知道|尚未知道|不清楚|还不知道)/, '')
    .replace(/(?:是什么意思|是什么|的意思)[。.]?$/, '').replace(/[「」"“”]/g, '').trim();
}

function keyClaims(flat, context, { legacy = false } = {}) {
  const claims = [];
  flat.forEach((line, index) => {
    if (!CLAIM.test(line) && (legacy || !/(证明|意味着|说明了|不等于|不能说明|没(?:有)?证明|不是.{0,18}(?:份额|判决|永久|成品)|结论.{0,12}(?:失效|成立|属性))/.test(line))) return;
    const scene = sceneOfLine(context, index + 1)?.n || null;
    // 只用相邻口播寻找桥；不能让五场之前的事实自动为现在的建议背书。
    const nearby = flat.slice(Math.max(0, index - 2), index + 1).join(' ');
    claims.push({ scene, line, index, hasNearbyBridge: BRIDGE.test(nearby) });
  });
  return claims;
}

export function analyze(project, options = {}) {
  const script = typeof options.scriptText === 'string' ? options.scriptText : readIf(path.join(project, '脚本.md'));
  const plan = typeof options.planText === 'string' ? options.planText : readIf(path.join(project, '方案.md'));
  const { known, unknown } = audienceBaseline(plan, options);
  const { scenes, terms } = parseScript(script);
  const flat = [];
  const context = [];
  for (const s of scenes) {
    for (const line of s.lines) {
      flat.push(line);
      context.push({ line, scene: s.n });
    }
  }
  const out = { fail: [], warn: [], pending: [], terms, known, unknown, scenes, keyClaims: [] };

  if (!script) { out.fail.push('没有 脚本.md'); return out; }
  if (!known.length && !unknown.length) out.warn.push('方案.md 未检出受众基线；没有基线不代表观众已经知道所有术语');

  const knownSet = new Set(known);
  const termEntries = Object.keys(terms);

  /* 1) 明确声明「不知道」的项：简洁概念词必须在口播里实际解释；整句型前提转语义待核而不强套词典句式 */
  for (const u of unknown) {
    const key = options.legacy ? u.replace(/[「」"“”]/g, '').trim() : unknownTerm(u);
    if (!key || key.length < 2) continue;
    const isClausePremise = !options.legacy && (
      /[。！？]$/.test(key)
      || key.length > 14
      || /(?:不结转|不包含|按.*重置|怎么|如何|为什么|是否|能否|是不是|不会|不能|没有|导致|影响|区别|关系)/.test(key)
    );
    const appears = flat.some(l => l.includes(key));
    if (isClausePremise) {
      if (!appears) out.pending.push(`[受众前提待核] ${u}：未按字面定位；须语义核对是否涉及及是否补齐，不能视为已知或已解释。`);
      continue;
    }
    if (!options.legacy && !appears) out.pending.push(`[受众前提待核] ${u}：未按字面定位；须语义核对是否涉及及是否补齐，不能视为已知或已解释。`);
    const spokenDefined = flat.some((l, i) => l.includes(key) && (hasDefinition(flat, i, key, options) || (!options.legacy && hasEntityAppositive(flat, i, key))));
    const legacyTableDefined = options.legacy && (terms[key] || termEntries.some(k => k.includes(key) || key.includes(k)));
    if (appears && !spokenDefined && !legacyTableDefined) {
      out.fail.push(`受众基线里列为「不知道」的「${key}」出现在口播里，但未在口播中解释（不能只写进 ## 术语 表，须在首次出现处用一句白话带出）`);
    }
  }

  /* 表只供作者与工具阅读，不能当成观众已经听到了；对开场出现或全片反复出现的核心术语升格为显式预警。 */
  for (const term of termEntries) {
    if (knownSet.has(term)) continue;
    let firstIdx = -1, count = 0;
    for (let k = 0; k < flat.length; k++) {
      if (flat[k].includes(term)) {
        if (firstIdx < 0) firstIdx = k;
        count++;
      }
    }
    if (firstIdx >= 0 && !hasDefinition(flat, firstIdx, term, options) && (options.legacy || !hasEntityAppositive(flat, firstIdx, term))) {
      const sc = sceneOfLine(context, firstIdx + 1);
      out.pending.push(`[口播解释待核] 第 ${sc ? sc.n + ' 场' : firstIdx + 1} 首次说到「${term}」；内部术语表已登记，但首现及下一句未检出解释。核对观众能否仅听旁白理解，不靠表格放行。`);
      if (!options.legacy && ((sc && sc.n === 1) || count >= 2)) {
        out.warn.push(`口播缺解释：第 ${sc ? 'S' + sc.n : firstIdx + 1} 场首次出现「${term}」（全片出现 ${count} 次），仅写在 ## 术语 表里观众听不到；若该概念超出受众基线且影响主线理解，请在口播首现处用一句白话带出`);
      }
    }
  }

  /* 2) 术语首现未定义 */
  const drop = [...known, ...termEntries];
  const firstAt = extractTerms(flat, drop);
  const introducedNameParts = new Map(); // 词素 -> 首次完整具名行号（如前文已交代「开源工程师 Simon Willison」，后文简称「Simon」不再误报）
  for (const [term, ln] of firstAt) {
    const i = ln - 1;
    const registerParts = () => {
      if (!options.legacy && /\s/.test(term)) {
        for (const part of term.split(/\s+/)) {
          if (part.length >= 3 && !introducedNameParts.has(part)) introducedNameParts.set(part, ln);
        }
      }
    };
    if (terms[term]) { registerParts(); continue; }
    if (hasDefinition(flat, i, term, options)) { registerParts(); continue; }
    if (!options.legacy && hasEntityAppositive(flat, i, term)) { registerParts(); continue; }
    if (!options.legacy && introducedNameParts.has(term) && introducedNameParts.get(term) < ln) continue;
    const sc = sceneOfLine(context, ln);
    out.fail.push(`术语「${term}」在第 ${sc ? sc.n + ' 场' : ln + ' 行'}首次出现，但没有解释它是什么（用一句身份同位语如「评测机构 X」带出，或当场一句话说清）`);
  }

  /* 3) 依赖闭合：只能指向更早的场；开场必须是「无」 */
  const sceneNumbers = new Set(scenes.map(s => s.n));
  scenes.forEach((s, i) => {
    if (s.deps == null) { out.fail.push(`第 ${s.n} 场缺「← 依赖：…」行（写不出依赖就说明这场要么跳步、要么不该有）`); return; }
    const refs = [...s.deps.matchAll(/S(\d+)/g)].map(m => +m[1]);
    if (i === 0 && (!/^无(?:[（(][^）)]*[）)])?[。.]?$/.test(s.deps) || refs.length)) out.fail.push(`第 ${s.n} 场是开场，依赖必须写「无」（现在写的是「${s.deps}」）`);
    for (const r of refs) {
      if (!sceneNumbers.has(r)) out.fail.push(`第 ${s.n} 场依赖不存在的 S${r}，不能据此确认链条闭合`);
      else if (r >= s.n) out.fail.push(`第 ${s.n} 场的依赖指向第 ${r} 场（后面/自己）—— 依赖倒挂，必须先立后依`);
    }
    if (!refs.length && !/无/.test(s.deps)) out.warn.push(`第 ${s.n} 场的依赖没写场号（「${s.deps}」）—— 无法核对是否成立`);
  });

  /* 4) 开场前 3 句：术语必须已定义（没有台阶可站） */
  const head3 = flat.slice(0, 3);
  const headTerms = extractTerms(head3, drop);
  for (const [t] of headTerms) {
    if (terms[t]) continue;
    const idx = head3.findIndex(l => l.includes(t));
    if (idx >= 0 && !hasDefinition(head3, idx, t, options) && (options.legacy || !hasEntityAppositive(head3, idx, t))) {
      out.fail.push(`开场前 3 句里出现未定义的「${t}」—— 观众此时还没有任何台阶可站`);
    }
  }

  /* 4b) 认知负荷与口径对账预警（只给提示，不作硬拦截）：
   *   - 单场首次引入 ≥ 4 个专业术语，或开场 S1 集中出现 ≥ 3 个术语表名词，提示听众认知负荷偏高；
   *   - 旁白里出现的百分比数字若未登记在「## 数字与来源」，提示核对分母与口径。 */
  const seenTerms = new Set(known);
  const termKeys = Object.keys(terms)
    .flatMap(raw => raw.replace(/\*\*/g, '').split(/\s*[/／]\s*/))
    .map(t => t.trim())
    .filter(t => t.length >= 2 && !STOP.has(t));
  for (const s of scenes) {
    const body = s.lines.join('\n');
    const newlyIntroduced = [];
    for (const t of termKeys) {
      if (seenTerms.has(t) || !body.includes(t)) continue;
      seenTerms.add(t);
      newlyIntroduced.push(t);
    }
    if (s.n === 1 && newlyIntroduced.length >= 3) {
      out.warn.push(`开场 S1 集中出现 ${newlyIntroduced.length} 个专业术语（${newlyIntroduced.slice(0, 5).join('、')}），建议先用具体场景或问题把观众带进来，把专业概念后移到 S2+`);
    } else if (newlyIntroduced.length >= 4) {
      out.warn.push(`第 S${s.n} 场一次引入 ${newlyIntroduced.length} 个新术语（${newlyIntroduced.slice(0, 5).join('、')}），听众认知负荷偏高；建议拆分或用日常说法替代次要名词`);
    }
  }
  const sourceSectionMatch = script.match(/^##\s+数字与来源[\s\S]*$/m);
  const sourceSection = sourceSectionMatch ? sourceSectionMatch[0] : '';
  const pctInSpeech = [...new Set([...flat.join('\n').matchAll(/\d+(?:\.\d+)?%/g)].map(m => m[0]))];
  if (pctInSpeech.length) {
    const missingPct = pctInSpeech.filter(p => !sourceSection.includes(p));
    if (missingPct.length) {
      out.warn.push(`旁白中出现的百分比（${missingPct.slice(0, 6).join('、')}${missingPct.length > 6 ? ' 等' : ''}）未在「## 数字与来源」表中查到对应记录，建议补全分母与出处口径`);
    }
  }
  const verboseNumbers = [...new Set([...flat.join('\n').matchAll(/[一二三四五六七八九十百千万零两]{4,}万[一二三四五六七八九零两]*千[一二三四五六七八九零两]*百[一二三四五六七八九零两]*十?[一二三四五六七八九]?|[一二三四五六七八九两]万[一二三四五六七八九]千[一二三四五六七八九]百[一二三四五六七八九]?十[一二三四五六七八九]?/g)].map(m => m[0]))];
  if (verboseNumbers.length) {
    out.warn.push(`旁白出现过于精确的长数字读法（${verboseNumbers.slice(0, 4).join('、')}），口播建议取整为「约一百万 / 约六万五」这类人话，精确数字留给画面标注或来源表`);
  }
  if (scenes.length >= 10) {
    out.warn.push(`脚本共 ${scenes.length} 场偏多，建议核对是否把同一批对象先逐个报参数、又按维度重报一遍，或末尾存在双总结；尽量收敛在 6–8 场单主线推进`);
  }
  const LEGACY_AI_MODEL = /\b(?:GPT-?3(?:\.5)?|GPT-?4(?!\.\d)|Claude\s*2(?:\.\d)?|Llama\s*2|PaLM\s*2|Gemini\s*1(?:\.0)?)\b/i;
  const ERA_QUALIFIER = /(?:202[0-5]\s*年|早期|当年|此前|过去|早年|那批|时代|旧版|早期版本|一代)/;
  const legacyHits = [];
  flat.forEach((line, i) => {
    const match = line.match(LEGACY_AI_MODEL);
    if (!match) return;
    const windowText = flat.slice(Math.max(0, i - 1), i + 2).join(' ');
    if (!ERA_QUALIFIER.test(windowText)) {
      const sc = sceneOfLine(context, i + 1);
      legacyHits.push(`${sc ? 'S' + sc.n : '第' + (i + 1) + '句'}「${match[0]}」`);
    }
  });
  if (legacyHits.length) {
    out.warn.push(`旁白提及早期 AI 模型但附近未见年代或阶段限定（${legacyHits.slice(0, 4).join('、')}），请明确交代实验年份或说明新模型现状，避免显得情报过时`);
  }

  /* 5) 待审：因果缺中段 / 抽象空转 */
  flat.forEach((l, i) => {
    const sc = sceneOfLine(context, i + 1);
    if (/(同一[个种]?结构|结构[上是]*相同|本质[上是]*一样|本质[上是]*相同|没有区别|完全等[同价])/.test(l)) {
      const excerpt = flat.slice(Math.max(0, i - 1), i + 2).join(' / ');
      out.pending.push(`[类比跨步待核] 第 ${sc ? sc.n + ' 场' : i + 1}：「${excerpt}」—— 两边各是什么，具体哪一步对应，差别在哪？相似不等于同一机制；也可能是在否定或引用，须读上下文。`);
    }
    if (CAUSAL.test(l) && l.length > 12) {
      const window3 = flat.slice(Math.max(0, i - 1), i + 2).join(' ');
      if (!MECHANISM.test(window3) && !CONCRETE.test(window3)) {
        out.pending.push(`[因果缺中段] 第 ${sc ? sc.n + ' 场' : i + 1} 句：「${l.slice(0, 40)}…」—— 说了因果但相邻上下文未交代中间机制或具体对象`);
      }
    }
    const abs = (l.match(ABSTRACT) || []).length;
    if (abs >= 2 && !CONCRETE.test(l)) {
      out.pending.push(`[抽象空转] 第 ${sc ? sc.n + ' 场' : i + 1} 句：「${l.slice(0, 40)}…」—— 抽象名词堆叠但没有具体对象/数字/例子`);
    }
  });
  out.keyClaims = keyClaims(flat, context, options);
  for (const claim of out.keyClaims) {
    if (claim.hasNearbyBridge) continue;
    out.pending.push(`[结论链待核] 第 ${claim.scene ? claim.scene + ' 场' : claim.index + 1} 句：「${claim.line.slice(0, 52)}…」—— 这是会影响比较、推荐或行动的判断，但附近口播未检出“依据 → 中间变化/判断规则 → 结论”。补出其中缺的一步，或在内容审稿中用编号旁白逐项登记。`);
  }
  out.evidence = authorEvidenceStatus(project, { plan, script });
  out.pending.push(...out.evidence.integrityIssues.map(issue => '[原文锚完整性待核] ' + issue), ...out.evidence.pending);
  return out;
}

function scriptLines(script) {
  // 返回 [{line, scene}]：把每句旁白对应到它的场
  const out = [];
  let cur = null;
  for (const raw of script.split('\n')) {
    const h = raw.match(/^##\s*S(\d+)/);
    if (h) { cur = +h[1]; continue; }
    const lm = raw.match(/^\s*(\d+)[.、)]\s*(.+)$/);
    if (lm && cur) out.push({ line: lm[2].trim(), scene: cur });
  }
  return out;
}
function sceneOfLine(context, n) {
  const item = context[n - 1];
  return item ? { n: item.scene } : null;
}

/* ---------- 报告 ---------- */
export function writeReport(project, res) {
  const tacitQuestions = [
    '要理解/执行这句话，我还必须已经知道什么？',
    '这里有没有默认前提（工具、环境、前置状态）？观众是否具备？',
    '有没有行业惯例或经验判断被省掉了？（观察到什么 → 为什么注意它 → 如何判断 → 采取什么行动 → 如何从结果获得反馈）',
    '边界在哪：什么时候不适用？有没有反例？',
    '同一句话里混了事实/推断/假设/建议吗？有没有标出来？',
  ];
  const sections = [];
  sections.push('# 解释质量审查（vh clarity）\n');
  sections.push(`生成时间：${new Date().toLocaleString('zh-CN')}\n`);
  sections.push('机器只查「依赖闭合」里可判定的部分；机制对不对、隐性知识补齐没有，必须人工过。术语表和依赖行是内部记录，不证明观众听懂。\n');
  sections.push('先只读编号旁白，不看标题、画面或术语表：每个关键判断的依据和中间变化是否真的说出口？若接不上，先补讲述或删掉站不住的关联，再做画面。\n');
  if (res.evidence) sections.push(evidenceComparisonMarkdown(res.evidence));
  sections.push(`\n## 硬性未通过（${res.fail.length}）\n`);
  sections.push(res.fail.length ? res.fail.map(s => '- ' + s).join('\n') : '- 无\n');
  sections.push(`\n## 提示（${res.warn.length}）\n`);
  sections.push(res.warn.length ? res.warn.map(s => '- ' + s).join('\n') : '- 无\n');
  sections.push(`\n## 待人工判定（${res.pending.length}）\n`);
  sections.push(res.pending.length ? res.pending.map(s => '- ' + s).join('\n') : '- 无\n');
  sections.push(`\n## 关键结论链（${res.keyClaims?.length || 0}）\n`);
  sections.push(res.keyClaims?.length
    ? res.keyClaims.map(item => `- 第 ${item.scene || '?'} 场：${item.line}${item.hasNearbyBridge ? '（附近检出桥接线索；仍须人工核对）' : '（未检出附近桥接线索，须补讲或登记）'}`).join('\n')
    : '- 未检出需要登记的比较、推荐或行动结论\n');
  sections.push('\n## 术语（已登记）\n');
  const tk = Object.keys(res.terms);
  sections.push(tk.length ? tk.map(k => `- ${k}：${res.terms[k]}`).join('\n') : '- （无）\n');
  sections.push('\n## 受众基线\n');
  sections.push(`- 已经知道：${res.known.join('、') || '（方案.md 未写）'}`);
  sections.push(`- 不知道：${res.unknown.join('、') || '（方案.md 未写）'}\n`);
  sections.push('\n## 逐场「隐性知识追问」（每场都要有人回答，不许空白）\n');
  for (const s of res.scenes) {
    sections.push(`### 第 ${s.n} 场 · ${s.title}`);
    sections.push(`依赖：${s.deps || '（缺）'}`);
    for (const q of tacitQuestions) sections.push(`- [ ] ${q}`);
    sections.push('');
  }
  const p = path.join(project, '审查-解释.md');
  fs.writeFileSync(p, sections.join('\n'));
  return p;
}
