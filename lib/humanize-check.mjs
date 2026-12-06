/* lib/humanize-check.mjs —— 中文口播「去 AI 味 + 去翻译腔 + 短句字幕」确定性体检（v2）
 *
 * 职责边界：
 * - 纯函数、零外部依赖、零模型调用；不依赖 HTTP、UI 或 OpenCode。
 * - 规则深度融合 OpenCode `humanize`、`dewesternise`、`story-deslop`、`writing` 四套技能，并针对中文视频口播适配：
 *   1. Hard：
 *      - AI 官腔与浮夸总结词（humanize C1/C2/V1/V3）
 *      - 否定平行句泛滥（不是…而是… / 不只是…更是… ≥2 次，humanize S2）
 *      - 主播报幕元话语与提纲标签泄漏（写到这儿/前面几场/我不打算糊过去/反方最有力的顾虑/带走的一句话，writing & humanize）
 *      - 宽泛容器动词聚簇（接住/接不住/没接走/带走/被拿走/挪了位置/卡点挪了/拉满/闭环 ≥3 次，story-deslop）
 *      - 模糊归属与匿名打哑谜聚簇（说这话的人/另一拨研究/有个实验/许多专家认为 ≥3 次，humanize C3）
 *      - 典型英文直译病句与生硬熟语钙化（代码已被解决/没有把握的答案/真正买的是/误差范围跨过零等，dewesternise）
 *      - 多场结尾泼冷水式免责瘫痪（≥3 场末句重复「先别当结论/数据不可靠/没人算清」）
 *      - 单条字幕超长遮画面（>38 视觉字宽）
 *   2. Soft：
 *      - 三连排比（humanize S1）
 *      - 欧化翻译腔（进行/作出/展开+动词、句首「作为一名…」、透过+抽象词、密集被动句、4 层以上「的」字长定语，dewesternise）
 *      - 少量容器动词或模糊归属提醒（1–2 次）
 *      - 同场连续均长句节奏呆板、单条字幕偏长（29–38 字宽）
 * - 只输出可读的定位线索与改写建议，不擅自改写作者原稿。
 */
import fs from 'node:fs';
import path from 'node:path';

export const SUBTITLE_SOFT_WIDTH = 28; // 单条编号旁白舒适上限（基本保证 1 行、最多 2 行）
export const SUBTITLE_HARD_WIDTH = 38; // 超过此宽度在横/竖屏易折成 3+ 行压住视频画面

/* 视觉宽度：中文/全角算 1，ASCII 算 0.55（与 lib/subtitle.mjs 口径一致，但保持零耦合独立实现）。 */
export function visualWidth(text) {
  let n = 0;
  for (const ch of String(text || '')) {
    const c = ch.codePointAt(0);
    n += (c >= 0x2e80 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef) ? 1 : 0.55;
  }
  return n;
}

export function parseNarrationScenes(markdown) {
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
    const line = /^\s*(\d+)[.、)]\s+(.+)$/.exec(raw);
    if (current && line) current.lines.push({ index: Number(line[1]), text: line[2].trim() });
  }
  return scenes.filter(s => s.lines.length > 0);
}

const AI_CLICHE_PATTERNS = [
  { re: /(?:值得注意的是|综上所述|总而言之|总的来看|毫无疑问|不可否认|毋庸置疑|展望未来|我们有理由相信)/g, why: '空洞过渡/总结词，直接删掉或换成具体事实' },
  { re: /(?:至关重要|不可或缺|举足轻重|里程碑式?|不可磨灭|深刻地?改变|颠覆性(?:变革|改变)?)/g, why: '浮夸宏观词，改成具体改变了什么数字或行为' },
  { re: /(?:底层逻辑|范式转移|全新范式|赋能|助力|生态体系|打造出?)/g, why: 'AI/公关高频腔调词，换成日常大白话动词' },
  { re: /(?:扮演着?.{0,10}角色|发挥着?.{0,10}作用|标志着?.{0,12}(?:时代|转折|时刻))/g, why: '回避简单系词「是/做了」，直接说它干了什么' },
];

/* 主播报幕元话语与提纲工程词漏入台词 [Hard] */
const META_ANNOUNCE_PATTERNS = [
  { re: /(?:写到这[儿里]|把话往回说(?:一句)?|我不打算糊过去|把前面几场连起来|前面几场说的|(?:上|下)一场(?:我们|咱们|里|讲)|这一节(?:我们|咱们))/g, why: '工程结构词/报幕废话漏进口播（口播不是写文章，不要汇报「写到这儿/前面几场」），直接进入事实或转折' },
  { re: /(?:反方最有力的(?:顾虑|地方|反对)|带走的一句话|能带走的(?:一句话|判断|结论)|换个角度量同一件事)/g, why: '提示词/大纲分析标签直接漏入正文，请改成针对具体问题的自然人话' },
];

/* 英文直译病句与生硬熟语钙化（dewesternise Calques）[Hard] */
const TRANSLATIONESE_CALQUE_PATTERNS = [
  { re: /(?:代码|编码|编程)已被(?:\s*AI\s*)?解决/g, why: '英文 "coding is solved" 生硬直译（中文不说「解决代码」），请意译为「写代码这事已经被 AI 攻克了 / 不用人操心了」' },
  { re: /(?:没有把握的答案|真正买的是|误差范围还?跨过零|置信区间跨过零|把这句话放回它出来的地方|原型(?:更是)?(?:几乎)?免费)/g, why: '明显英文句式逐词硬翻（翻译腔病句），请按中文母语习惯重说真实意思（如「连他自己也拿不准」「真正图的是」「算上误差连快慢都定不下来」「做个样板几乎不花时间」）' },
];

/* 新式口播 AI 腔：无具体动作支撑的宽泛容器动词（story-deslop） */
const CONTAINER_VERB_RE = /(?:接不住|没接走|接走了|接住(?:这|那|了|它|最|上)|兜不住|带走(?:了|的|一句)|被拿走了?|挪了位置|挪到了?别处|卡点挪了|拉满|打通.{0,6}闭环|形成闭环)/g;

/* 模糊归属与匿名打哑谜（humanize C3 Vague Attribution） */
const VAGUE_ATTRIBUTION_RE = /(?:说这话的人|另一拨研究|有一?个(?:随机对照)?实验|许多专家认为|学者普遍认为|广泛被认为是|受到各界关注|研究(?:者|人员)造了)/g;

const NEGATIVE_PARALLEL_RE = /(?:这?不(?:仅仅)?是.{1,22}[，,、；;]\s*而是|并非.{1,22}[，,、；;]\s*而是|重点不在于.{1,20}[，,、；;]\s*而在于|不(?:仅|只)是.{1,20}[，,、；;]\s*更是)/;
const CROSS_NEG_HEAD_RE = /(?:(?<!是)不是|不只是|不仅是|并非|重点不在于)[^。！？?]{1,24}[。，,]?$/;
const CROSS_NEG_TAIL_RE = /^(?:而是|而在于|更是|更像|是(?!的|否|不是|什么|因为|为了|吧|吗|呢))/;

const TRICOLON_RE = /(?:不仅.{1,18}[，,、]\s*而且.{1,18}[，,、]\s*更|从.{1,12}到.{1,12}再到.{1,12}|既.{1,14}[，,、]\s*又.{1,14}[，,、]\s*还)/;

/* 双重否定逻辑反转硬伤（如「没有可靠证据证明。不存在一个通用漏洞。」本意要说「没有证据证明存在」，写重了否定变成说反） [Hard] */
const DOUBLE_NEG_RE = /(?:没有|并无|缺乏)[^。！？]{0,12}(?:证据|依据|数据|研究)(?:证明|说明|显示|表明)[，,。\s]{0,3}(?:不存在|没有任何)/;
const DOUBLE_NEG_HEAD_RE = /(?:没有|并无|缺乏)[^。！？]{0,12}(?:证据|依据|数据|研究)(?:证明|说明|显示|表明)[，,。]?$/;
const DOUBLE_NEG_TAIL_RE = /^(?:不存在|没有任何)/;

/* 句号硬切残句：为凑短句在主谓/动宾或条件从句中间强打句号，导致 TTS 硬停顿与听感结巴 */
const FRAG_COND_HEAD_RE = /^(?:不过[，,]?)?(?:如果|只要|虽然|尽管|哪怕|因为|由于|比起)[^。！？]{2,22}。$/;
const FRAG_INTRO_HEAD_RE = /(?:还发现|进一步发现|通常以为|研究表明|报告指出|证据证明|这些数字说明)[。]$/;
const FRAG_BARE_PRED_RE = /^(?:发布了|公开了|推出了|实现了|主要针对|不等于|根本不需要|一起做的|出现在|并窃取|就能触发|就可能让|换更)/;

const EUROPEANIZED_PATTERNS = [
  { re: /进行了?(?:深入|全面|详细|系统|充分|进一步|有效)?(?:分析|讨论|研究|评估|测试|比较|处理|优化|探索|改进|验证|计算|部署|排查)/g, why: '欧化「进行+动词」，直接用单动词（如「分析/测试/对比」）' },
  { re: /(?:作出了?|展开了?|予以|加以)(?:深入|全面|正式|强烈|进一步)?(?:回应|反应|决定|讨论|调查|分析|限制|处理|说明|解释|评估)/g, why: '欧化弱动词拐杖（作出/展开/予以+名词），直接改为单动词（如「回应/调查/限制/解释」）' },
  { re: /(?:具有.{1,10}的能力|为了实现这一目标|由于.{1,14}的事实|在这个时间点上)/g, why: '翻译腔冗余词组，可简化为「能 / 为此 / 因为 / 现在」' },
  { re: /(?:(?:^|[，。；])\s*作为一(?:名|个|种|项)[^，。]{1,12}[，,]|透过(?:努力|分析|研究|实验|数据|这种方式)|就.{1,12}而言)/g, why: '欧化介词套译（作为…/透过…/就…而言），请直接用主谓句陈述' },
  { re: /(?:在某种程度上|从某种意义上(?:来说|来看)?|从某个角度来看|相对而言)/g, why: '过度避险填充词，要么删掉，要么说出具体边界' },
];

const PASSIVE_VOICE_RE = /被(?:解决|拿走|视为|认为|指出|称为|要求|允许|证明|证实|替代|定义为)/g;

/* 物理/工程字面义豁免（如「带走热量」「反馈闭环」「控制闭环」不是 AI 口播容器套话） */
const LITERAL_PHYSICAL_EXEMPT_RE = /(?:带走(?:热量|水分|能量|废热|温度|电荷|氧气)|(?:反馈|控制|纠错|验证|调节|回路)闭环|闭环(?:反馈|控制|调节|系统|回路))/;
/* 严谨科学逻辑区分豁免（如「缺乏证据不等于证明不存在」并非说反的双重否定） */
const VALID_LOGICAL_DISTINCTION_RE = /(?:不等于|并不等于|并不证明|不能据此(?:说明|证明|推出)|不代表)(?:证明|说明)?(?:不存在|没有任何)/;
/* 严谨方法学边界声明豁免（避免误杀对论文局限的正常说明） */
const VALID_METHOD_BOUNDARY_RE = /(?:作者明确|仅限(?:转录组|实测|单机|该渠道)|无法独立拆出|未做过.*验证)/;

const COLD_WATER_ENDING_RE = /(?:先别当成?.{0,10}(?:结论|结局|定论)|不等于.{0,12}(?:结论|证明|结局)|不能(?:直接)?代表.{0,10}|这份数据不可靠|至今没人算清|暂时没定论)/;

/* 误入编号旁白的 Markdown 语法、裸链接或 HTML 标签 [Hard]：会直接烧进字幕并干扰 TTS */
const MARKDOWN_LEAK_RE = /(?:\*\*[^*\n]{1,40}\*\*|`[^`\n]{1,40}`|\[[^\]\n]{1,30}\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s，。；、]+|<\/?(?:br|em|strong|span|div|p|b|i)\b[^>]*>)/i;

/* 现代软 AI 口头禅/套话（偶发 1 次无妨，全片高频复读则 AI 味极重） */
const SOFT_AI_TIC_RE = /(?:值得(?:持续|特别|重点)?关注|(?:非常|很|极)有价值(?:的)?|有意思的是|容易被忽略(?:的)?|提供了?.{0,8}(?:解决方案|观察样本|技术路线|参考价值)|并不存在一个.{0,12}(?:最好|万能)|未来可期|拭目以待|还有很长的路要走)/g;

/* 句首连接词雷同检测（防连续多句机械重复同一开头） */
const REPETITIVE_OPENER_RE = /^(当然|但是|不过|所以|因此|如果|过去|现在|此外|另外|其实|比如|首先|其次|最后|同时|也就是说|换句话说)[，,]/;

/* 标点卫生：中文间误混半角标点或重复终端标点 */
const MIXED_PUNCT_RE = /(?:[\u4e00-\u9fff][,?!:][\u4e00-\u9fff]|。。|，，|！！|？？|,,)/;

export function analyzeHumanizeText(markdown, {
  softSubtitleWidth = SUBTITLE_SOFT_WIDTH,
  hardSubtitleWidth = SUBTITLE_HARD_WIDTH,
} = {}) {
  const scenes = parseNarrationScenes(markdown);
  if (!scenes.length) {
    return { ok: true, hardCount: 0, softCount: 0, findings: [], summary: '未解析到编号旁白' };
  }

  const findings = [];
  const negParallelHits = [];
  const containerHits = [];
  const vagueAttrHits = [];
  const coldWaterScenes = [];
  const fragSplitHits = [];
  const softTicHits = [];
  const softTicCounts = new Map();
  const punctHits = [];

  for (const sc of scenes) {
    const widths = [];
    const singleNegLines = new Set();
    let scenePassiveCount = 0;
    const openerCounts = new Map();
    let streakOpener = '', streakCount = 0, openerReported = false;

    /* 场标题如果直接照抄提纲分类词也记提示 */
    if (/(?:反方最有力的(?:顾虑|地方|反对)|带走的一句话)/.test(sc.title || '')) {
      findings.push({
        severity: 'soft',
        kind: 'outline-title',
        scene: sc.scene,
        line: 0,
        match: sc.title,
        quote: sc.title,
        msg: `S${sc.scene} 场标题「${sc.title}」直接照搬了提示词/大纲模板标签，建议改成具体内容标题`,
      });
    }

    for (const { index, text } of sc.lines) {
      const vw = Math.round(visualWidth(text));
      widths.push({ index, vw, text });

      /* 1. 字幕超长检查（长篇大论堆成多行压画面） */
      if (vw > hardSubtitleWidth) {
        findings.push({
          severity: 'hard',
          kind: 'subtitle-wall',
          scene: sc.scene,
          line: index,
          quote: text.slice(0, 48) + (text.length > 48 ? '…' : ''),
          msg: `S${sc.scene} 第 ${index} 句视觉宽度 ${vw}（>${hardSubtitleWidth}），烧录字幕会折成多行遮挡画面；必须按自然停顿拆成 2–3 条短编号旁白（保留完整因果，不删逻辑）`,
        });
      } else if (vw > softSubtitleWidth) {
        findings.push({
          severity: 'soft',
          kind: 'subtitle-long',
          scene: sc.scene,
          line: index,
          quote: text.slice(0, 48) + (text.length > 48 ? '…' : ''),
          msg: `S${sc.scene} 第 ${index} 句视觉宽度 ${vw}（>${softSubtitleWidth}），建议按换气点拆成 2 条 12–26 字短句（不删中间原因）`,
        });
      }

      /* 2. AI 官腔与空洞词 [Hard] */
      for (const { re, why } of AI_CLICHE_PATTERNS) {
        re.lastIndex = 0;
        const m = re.exec(text);
        if (m) {
          findings.push({
            severity: 'hard',
            kind: 'ai-cliche',
            scene: sc.scene,
            line: index,
            match: m[0],
            quote: text.slice(0, 48),
            msg: `S${sc.scene} 第 ${index} 句含 AI 官腔「${m[0]}」：${why}`,
          });
        }
      }

      /* 2b. 主播报幕元话语与提纲词泄漏 [Hard] */
      for (const { re, why } of META_ANNOUNCE_PATTERNS) {
        re.lastIndex = 0;
        const m = re.exec(text);
        if (m) {
          findings.push({
            severity: 'hard',
            kind: 'meta-announce',
            scene: sc.scene,
            line: index,
            match: m[0],
            quote: text.slice(0, 48),
            msg: `S${sc.scene} 第 ${index} 句含报幕/提纲泄漏词「${m[0]}」：${why}`,
          });
        }
      }

      /* 2c. 英文直译病句与熟语钙化 [Hard] */
      for (const { re, why } of TRANSLATIONESE_CALQUE_PATTERNS) {
        re.lastIndex = 0;
        const m = re.exec(text);
        if (m) {
          findings.push({
            severity: 'hard',
            kind: 'translationese-calque',
            scene: sc.scene,
            line: index,
            match: m[0],
            quote: text.slice(0, 48),
            msg: `S${sc.scene} 第 ${index} 句含生硬英文直译「${m[0]}」：${why}`,
          });
        }
      }

      /* 2d. 收集宽泛容器动词（接住/接不住/没接走/带走/挪了位置等；豁免字面物理/工程词） */
      CONTAINER_VERB_RE.lastIndex = 0;
      let cm;
      while ((cm = CONTAINER_VERB_RE.exec(text)) !== null) {
        const snippet = text.slice(Math.max(0, cm.index - 6), cm.index + cm[0].length + 6);
        if (LITERAL_PHYSICAL_EXEMPT_RE.test(snippet)) continue;
        containerHits.push({ scene: sc.scene, line: index, match: cm[0], text });
      }

      /* 2e. 收集模糊归属与匿名打哑谜 */
      VAGUE_ATTRIBUTION_RE.lastIndex = 0;
      let vm;
      while ((vm = VAGUE_ATTRIBUTION_RE.exec(text)) !== null) {
        vagueAttrHits.push({ scene: sc.scene, line: index, match: vm[0], text });
      }

      /* 3. 否定平行句计数（全片偶尔 1 次可接受，≥2 次属于明显 AI 模板） */
      const np = NEGATIVE_PARALLEL_RE.exec(text);
      if (np) {
        singleNegLines.add(index);
        negParallelHits.push({ scene: sc.scene, line: index, match: np[0], text });
      }

      /* 3b. 单句双重否定语义反转 [Hard]（豁免「缺乏证据不等于证明不存在」类严谨逻辑区分） */
      const dn = DOUBLE_NEG_RE.exec(text);
      if (dn && !VALID_LOGICAL_DISTINCTION_RE.test(text)) {
        findings.push({
          severity: 'hard',
          kind: 'double-negation',
          scene: sc.scene,
          line: index,
          match: dn[0],
          quote: text.slice(0, 48),
          msg: `S${sc.scene} 第 ${index} 句出现双重否定「${dn[0]}」，字面意思可能与原意说反（如「没有证据证明不存在」=可能存在），请核对并改为单重否定`,
        });
      }

      /* 4. 三连排比 [Soft] */
      const tri = TRICOLON_RE.exec(text);
      if (tri) {
        findings.push({
          severity: 'soft',
          kind: 'tricolon',
          scene: sc.scene,
          line: index,
          match: tri[0],
          quote: text.slice(0, 48),
          msg: `S${sc.scene} 第 ${index} 句出现三连排比「${tri[0].slice(0, 24)}」，可删成 1–2 个具体点避免朗诵腔`,
        });
      }

      /* 5. 欧化/翻译腔 + 多层「的」字长定语 [Soft] */
      for (const { re, why } of EUROPEANIZED_PATTERNS) {
        re.lastIndex = 0;
        const m = re.exec(text);
        if (m) {
          findings.push({
            severity: 'soft',
            kind: 'europeanized',
            scene: sc.scene,
            line: index,
            match: m[0].trim(),
            quote: text.slice(0, 48),
            msg: `S${sc.scene} 第 ${index} 句含翻译腔「${m[0].trim()}」：${why}`,
          });
        }
      }
      const deCount = (text.match(/的/g) || []).length;
      if (deCount >= 4) {
        findings.push({
          severity: 'soft',
          kind: 'long-modifier',
          scene: sc.scene,
          line: index,
          quote: text.slice(0, 48),
          msg: `S${sc.scene} 第 ${index} 句单句连用 ${deCount} 个「的」（头重脚轻长定语），建议拆短或把修饰语挪到后半句`,
        });
      }
      const passives = text.match(PASSIVE_VOICE_RE);
      if (passives) scenePassiveCount += passives.length;

      /* 5a. Markdown / 裸链接 / HTML 标签泄漏到旁白 [Hard] */
      const mdLeak = MARKDOWN_LEAK_RE.exec(text);
      if (mdLeak) {
        findings.push({
          severity: 'hard',
          kind: 'markdown-leak',
          scene: sc.scene,
          line: index,
          match: mdLeak[0],
          quote: text.slice(0, 48),
          msg: `S${sc.scene} 第 ${index} 句旁白残留格式标记/链接「${mdLeak[0]}」，会直接烧进字幕并干扰配音；请去掉星号、反引号、HTML 标签或裸 URL，改用纯口播文字`,
        });
      }

      /* 5b0. 收集现代软 AI 口头禅（高频复读聚簇） */
      SOFT_AI_TIC_RE.lastIndex = 0;
      let tm;
      while ((tm = SOFT_AI_TIC_RE.exec(text)) !== null) {
        const key = tm[0].replace(/的$/, '');
        softTicHits.push({ scene: sc.scene, line: index, match: tm[0], key });
        softTicCounts.set(key, (softTicCounts.get(key) || 0) + 1);
      }

      /* 5b1. 标点卫生：中英混用半角标点或重复标点 */
      const pm = MIXED_PUNCT_RE.exec(text);
      if (pm) {
        punctHits.push({ scene: sc.scene, line: index, match: pm[0] });
      }

      /* 5b2. 同场句首连接词机械复读检测 */
      const om = REPETITIVE_OPENER_RE.exec(text);
      if (om) {
        const op = om[1];
        openerCounts.set(op, (openerCounts.get(op) || 0) + 1);
        if (op === streakOpener) {
          streakCount++;
          if (streakCount >= 3 && !openerReported) {
            openerReported = true;
            findings.push({
              severity: 'soft',
              kind: 'repetitive-opener',
              scene: sc.scene,
              line: index,
              match: op,
              msg: `S${sc.scene} 连续 ${streakCount} 句以「${op}，」开头，过渡单调像列表模板；建议删掉重复连词或直接进入事实`,
            });
          }
        } else {
          streakOpener = op;
          streakCount = 1;
        }
      } else {
        streakOpener = '';
        streakCount = 0;
      }
    }

    if (!openerReported && sc.lines.length >= 6) {
      for (const [op, count] of openerCounts) {
        if (count >= 4 && count / sc.lines.length >= 0.5) {
          findings.push({
            severity: 'soft',
            kind: 'repetitive-opener',
            scene: sc.scene,
            line: 1,
            match: op,
            msg: `S${sc.scene} 有 ${count}/${sc.lines.length} 句以「${op}，」开头，句式重复度过高；建议变化起句方式`,
          });
          break;
        }
      }
    }

    /* 5b. 同场相邻句跨行检测（防按短句换行后绕过单行正则：跨行否定平行、跨行三连排比、跨句双重否定反转、句号硬切残句） */
    for (let i = 0; i + 1 < sc.lines.length; i++) {
      const a = sc.lines[i];
      const b = sc.lines[i + 1];
      if (!singleNegLines.has(a.index) && !singleNegLines.has(b.index)
        && CROSS_NEG_HEAD_RE.test(a.text) && CROSS_NEG_TAIL_RE.test(b.text)) {
        negParallelHits.push({
          scene: sc.scene,
          line: a.index,
          match: `${a.text.slice(-14)} / ${b.text.slice(0, 12)}`,
          text: `${a.text} ${b.text}`,
        });
      }
      if (DOUBLE_NEG_HEAD_RE.test(a.text) && DOUBLE_NEG_TAIL_RE.test(b.text)) {
        findings.push({
          severity: 'hard',
          kind: 'double-negation',
          scene: sc.scene,
          line: a.index,
          match: `${a.text} ${b.text}`.slice(0, 36),
          quote: `${a.text} / ${b.text}`.slice(0, 56),
          msg: `S${sc.scene} 第 ${a.index}–${b.index} 句跨行形成双重否定（「${a.text}」+「${b.text}」），字面意思与原意说反，请合并并去掉多余否定词`,
        });
      }
      if (i + 2 < sc.lines.length) {
        const c = sc.lines[i + 2];
        const isCrossTri =
          (/^从[^。！？]{1,18}[。，]?$/.test(a.text) && /^到[^。！？]{1,18}[。，]?$/.test(b.text) && /^再到/.test(c.text)) ||
          (/^不仅[^。！？]{1,18}[。，]?$/.test(a.text) && /^而且[^。！？]{1,18}[。，]?$/.test(b.text) && /^(?:更|还)/.test(c.text)) ||
          (/^既[^。！？]{1,16}[。，]?$/.test(a.text) && /^又[^。！？]{1,16}[。，]?$/.test(b.text) && /^(?:还|更)/.test(c.text));
        if (isCrossTri) {
          findings.push({
            severity: 'soft',
            kind: 'tricolon',
            scene: sc.scene,
            line: a.index,
            match: `${a.text} / ${b.text} / ${c.text}`.slice(0, 36),
            quote: `${a.text} / ${b.text} / ${c.text}`.slice(0, 56),
            msg: `S${sc.scene} 第 ${a.index}–${c.index} 句跨行组成三连排比（${a.text.slice(0, 10)}…），可合并或精简为 1–2 个具体点避免朗诵腔`,
          });
        }
      }
      const isFragSplit =
        (FRAG_COND_HEAD_RE.test(a.text) && /^(?:就|才|但|但是|却|也|还|仍|而|每一|所以|我|这|一段|根本)/.test(b.text)) ||
        (FRAG_INTRO_HEAD_RE.test(a.text) && !/^(?:这|那|但|不过|所以|因此)/.test(b.text)) ||
        (/[。]$/.test(a.text) && FRAG_BARE_PRED_RE.test(b.text));
      if (isFragSplit) {
        fragSplitHits.push({ scene: sc.scene, line: a.index, nextLine: b.index, sample: `S${sc.scene}#${a.index}-${b.index}「${a.text.slice(-10)} / ${b.text.slice(0, 10)}」` });
      }
    }

    if (scenePassiveCount >= 3) {
      findings.push({
        severity: 'soft',
        kind: 'passive-overuse',
        scene: sc.scene,
        line: 1,
        msg: `S${sc.scene} 同场密集出现 ${scenePassiveCount} 次被动句式（「被…」），有明显西化翻译感，建议改为主动句（直接说谁做了什么）`,
      });
    }

    /* 检查场尾最后两句是否在机械泼冷水免责（豁免明确引用作者方法学边界的科学说明） */
    const tail = sc.lines.slice(-2);
    const hitTail = tail.find(item => COLD_WATER_ENDING_RE.test(item.text) && !VALID_METHOD_BOUNDARY_RE.test(item.text));
    if (hitTail) {
      coldWaterScenes.push({ scene: sc.scene, line: hitTail.index, text: hitTail.text });
    }

    /* 6. 同场连续 4 句长度雷同（算法感呆板节奏） [Soft] */
    for (let i = 0; i + 3 < widths.length; i++) {
      const slice = widths.slice(i, i + 4);
      const minW = Math.min(...slice.map(x => x.vw));
      const maxW = Math.max(...slice.map(x => x.vw));
      if (minW >= 14 && (maxW - minW) <= 3) {
        findings.push({
          severity: 'soft',
          kind: 'monotone-rhythm',
          scene: sc.scene,
          line: slice[0].index,
          msg: `S${sc.scene} 第 ${slice[0].index}–${slice[3].index} 句连续 4 句字数几乎一致（${minW}–${maxW} 字宽），节奏偏机械，建议穿插一句极短转折句（5–10 字）`,
        });
        break;
      }
    }
  }

  /* 否定平行句超过 1 次时记为 Hard */
  if (negParallelHits.length >= 2) {
    findings.push({
      severity: 'hard',
      kind: 'negative-parallel',
      scene: negParallelHits[0].scene,
      line: negParallelHits[0].line,
      quote: negParallelHits.slice(0, 3).map(h => `S${h.scene}#${h.line}「${h.match.slice(0, 22)}」`).join(' / '),
      msg: `全片出现 ${negParallelHits.length} 次否定平行模板（「不是…而是… / 不只是…更是…」），这是最显眼的 AI 味套路，请改掉大部分，直接陈述事实`,
    });
  }

  /* 宽泛容器动词聚簇：≥3 次记 Hard，1–2 次记 Soft */
  if (containerHits.length >= 3) {
    const sample = containerHits.slice(0, 5).map(h => `S${h.scene}#${h.line}「${h.match}」`).join('、');
    findings.push({
      severity: 'hard',
      kind: 'container-verb',
      scene: containerHits[0].scene,
      line: containerHits[0].line,
      quote: sample,
      msg: `全片高频堆砌 ${containerHits.length} 处空泛容器动词（${sample}），AI 腔极重且遮蔽具体含义；请全部替换为真实具体的行业动作与后果`,
    });
  } else if (containerHits.length > 0) {
    const sample = containerHits.map(h => `S${h.scene}#${h.line}「${h.match}」`).join('、');
    findings.push({
      severity: 'soft',
      kind: 'container-verb',
      scene: containerHits[0].scene,
      line: containerHits[0].line,
      quote: sample,
      msg: `检出空泛口播容器词（${sample}），建议换成具体动作描述，避免「接住/带走/挪位置」式 AI 口头禅`,
    });
  }

  /* 模糊归属与匿名打哑谜：≥3 次记 Hard，1–2 次记 Soft */
  if (vagueAttrHits.length >= 3) {
    const sample = vagueAttrHits.slice(0, 5).map(h => `S${h.scene}#${h.line}「${h.match}」`).join('、');
    findings.push({
      severity: 'hard',
      kind: 'vague-attribution',
      scene: vagueAttrHits[0].scene,
      line: vagueAttrHits[0].line,
      quote: sample,
      msg: `全片出现 ${vagueAttrHits.length} 处匿名模糊指代（${sample}），让观众像猜哑谜；请按具名原则写出具体人物/机构真名与一句身份说明`,
    });
  } else if (vagueAttrHits.length > 0) {
    const sample = vagueAttrHits.map(h => `S${h.scene}#${h.line}「${h.match}」`).join('、');
    findings.push({
      severity: 'soft',
      kind: 'vague-attribution',
      scene: vagueAttrHits[0].scene,
      line: vagueAttrHits[0].line,
      quote: sample,
      msg: `检出模糊归属表述（${sample}），若有明确信源建议直接具名（「一句身份 + 真名」）`,
    });
  }

  /* 多场末尾重复泼冷水免责瘫痪：≥3 场记 Hard */
  if (coldWaterScenes.length >= 3) {
    const sample = coldWaterScenes.slice(0, 4).map(c => `S${c.scene}#${c.line}「${c.text.slice(0, 18)}」`).join('、');
    findings.push({
      severity: 'hard',
      kind: 'hedging-paralysis',
      scene: coldWaterScenes[0].scene,
      line: coldWaterScenes[0].line,
      quote: sample,
      msg: `全片有 ${coldWaterScenes.length} 个场景在结尾重复泼冷水免责（${sample}），导致观点互相抵消、看完不知所云；请将样本局限合并到最关键的一处自然带过，让每场推进明确判断`,
    });
  }

  /* 句号硬切残句聚簇：≥3 处记 Soft，提醒不要在主谓/条件从句中间强打句号导致 TTS 结巴 */
  if (fragSplitHits.length >= 3) {
    const sample = fragSplitHits.slice(0, 4).map(h => h.sample).join('、');
    findings.push({
      severity: 'soft',
      kind: 'fragment-split',
      scene: fragSplitHits[0].scene,
      line: fragSplitHits[0].line,
      quote: sample,
      msg: `全片有 ${fragSplitHits.length} 处把单个完整句在主谓或条件从句中间用句号硬切开（${sample}），TTS 配音会硬插停顿显得像电报结巴；建议合并成自然短句（≤26 字）或按完整意群断句`,
    });
  }

  /* 现代软 AI 口头禅高频复读聚簇（如「值得关注」全片刷 5 次） */
  const repeatedTics = [...softTicCounts.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]);
  if (repeatedTics.length || softTicHits.length >= 5) {
    const summary = repeatedTics.length
      ? repeatedTics.slice(0, 4).map(([k, n]) => `「${k}」×${n}`).join('、')
      : softTicHits.slice(0, 5).map(h => `S${h.scene}#${h.line}「${h.match}」`).join('、');
    findings.push({
      severity: 'hard',
      kind: 'ai-filler-saturation',
      scene: softTicHits[0].scene,
      line: softTicHits[0].line,
      quote: summary,
      msg: `全片高频复读软 AI 腔套话（${summary}，共 ${softTicHits.length} 处），听感模板化且稀释信息密度；请删掉评价壳词，直接说具体变化与后果`,
    });
  } else if (softTicHits.length >= 3) {
    const sample = softTicHits.slice(0, 4).map(h => `S${h.scene}#${h.line}「${h.match}」`).join('、');
    findings.push({
      severity: 'soft',
      kind: 'ai-filler-saturation',
      scene: softTicHits[0].scene,
      line: softTicHits[0].line,
      quote: sample,
      msg: `全片出现 ${softTicHits.length} 处软 AI 腔评价词（${sample}），建议删去大部分，直接用事实带出重要性`,
    });
  }

  /* 标点卫生：≥2 处混用半角标点或叠标点记 Soft */
  if (punctHits.length >= 2) {
    const sample = punctHits.slice(0, 4).map(h => `S${h.scene}#${h.line}「${h.match}」`).join('、');
    findings.push({
      severity: 'soft',
      kind: 'punctuation-hygiene',
      scene: punctHits[0].scene,
      line: punctHits[0].line,
      quote: sample,
      msg: `检出 ${punctHits.length} 处中文标点瑕疵（${sample}，半角标点夹在汉字间或叠打标点），会影响字幕排版与配音停顿，建议统一为规范全角标点`,
    });
  }

  const hardCount = findings.filter(f => f.severity === 'hard').length;
  const softCount = findings.filter(f => f.severity === 'soft').length;
  return {
    ok: hardCount === 0,
    hardCount,
    softCount,
    findings,
    summary: `去 AI 味与短句字幕体检：Hard ${hardCount} 条 · Soft ${softCount} 条`,
  };
}

export function analyzeHumanize(project, options = {}) {
  if (typeof options.scriptText === 'string') {
    if (!options.scriptText) return { ok: true, hardCount: 0, softCount: 0, findings: [], summary: '找不到 脚本.md' };
    return analyzeHumanizeText(options.scriptText, options);
  }
  const scriptPath = path.join(project, '脚本.md');
  if (!fs.existsSync(scriptPath)) {
    return { ok: true, hardCount: 0, softCount: 0, findings: [], summary: '找不到 脚本.md' };
  }
  return analyzeHumanizeText(fs.readFileSync(scriptPath, 'utf8'), options);
}

export function report(res) {
  const lines = [res.summary || '去 AI 味与短句字幕体检', ''];
  if (!res.findings?.length) {
    lines.push('✓ 未检出明显 AI 官腔、容器动词、匿名哑谜、翻译腔或超长多行字幕风险');
    return lines.join('\n');
  }
  for (const f of res.findings) {
    const tag = f.severity === 'hard' ? '✗ [Hard]' : '⚠ [Soft]';
    lines.push(`${tag} ${f.msg}`);
  }
  return lines.join('\n');
}
