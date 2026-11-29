/* lib/humanize-check.mjs —— 中文口播「去 AI 味 + 去翻译腔 + 短句字幕」确定性体检
 *
 * 职责边界：
 * - 纯函数、零外部依赖、零模型调用；不依赖 HTTP、UI 或 OpenCode。
 * - 规则提炼自 OpenCode `humanize` 与 `dewesternise` 技能，并针对中文视频口播与烧录字幕做了适配：
 *   1. Hard：否定平行句泛滥（不是…而是… / 不只是…更是…）、AI 官腔与空洞总结词、单条字幕超长遮画面（>38 视觉字宽）
 *   2. Soft：三连排比、欧化翻译腔（进行+动词 / 具有…能力 / 4层以上「的」字长定语）、连续均长句节奏呆板、单条字幕偏长（29-38 字宽）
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

const NEGATIVE_PARALLEL_RE = /(?:这?不(?:仅仅)?是.{1,22}[，,、；;]\s*而是|并非.{1,22}[，,、；;]\s*而是|重点不在于.{1,20}[，,、；;]\s*而在于|不(?:仅|只)是.{1,20}[，,、；;]\s*更是)/;

const TRICOLON_RE = /(?:不仅.{1,18}[，,、]\s*而且.{1,18}[，,、]\s*更|从.{1,12}到.{1,12}再到.{1,12}|既.{1,14}[，,、]\s*又.{1,14}[，,、]\s*还)/;

const EUROPEANIZED_PATTERNS = [
  { re: /进行了?(?:深入|全面|详细|系统|充分|进一步|有效)?(?:分析|讨论|研究|评估|测试|比较|处理|优化|探索|改进|验证|计算|部署|排查)/g, why: '欧化「进行+动词」，直接用单动词（如「分析/测试/对比」）' },
  { re: /(?:具有.{1,10}的能力|为了实现这一目标|由于.{1,14}的事实|在这个时间点上)/g, why: '翻译腔冗余词组，可简化为「能 / 为此 / 因为 / 现在」' },
  { re: /(?:在某种程度上|从某种意义上(?:来说|来看)?|从某个角度来看|相对而言)/g, why: '过度避险填充词，要么删掉，要么说出具体边界' },
];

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

  for (const sc of scenes) {
    const widths = [];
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
          msg: `S${sc.scene} 第 ${index} 句视觉宽度 ${vw}（>${hardSubtitleWidth}），烧录字幕会折成多行遮挡画面；必须按自然停顿拆成 2–3 条短编号旁白`,
        });
      } else if (vw > softSubtitleWidth) {
        findings.push({
          severity: 'soft',
          kind: 'subtitle-long',
          scene: sc.scene,
          line: index,
          quote: text.slice(0, 48) + (text.length > 48 ? '…' : ''),
          msg: `S${sc.scene} 第 ${index} 句视觉宽度 ${vw}（>${softSubtitleWidth}），建议拆短到 12–26 字以保持单行/紧凑字幕与口语呼吸感`,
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

      /* 3. 否定平行句计数（全片偶尔 1 次可接受，≥2 次属于明显 AI 模板） */
      const np = NEGATIVE_PARALLEL_RE.exec(text);
      if (np) {
        negParallelHits.push({ scene: sc.scene, line: index, match: np[0], text });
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
            match: m[0],
            quote: text.slice(0, 48),
            msg: `S${sc.scene} 第 ${index} 句含翻译腔「${m[0]}」：${why}`,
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
  const scriptPath = path.join(project, '脚本.md');
  if (!fs.existsSync(scriptPath)) {
    return { ok: true, hardCount: 0, softCount: 0, findings: [], summary: '找不到 脚本.md' };
  }
  return analyzeHumanizeText(fs.readFileSync(scriptPath, 'utf8'), options);
}

export function report(res) {
  const lines = [res.summary || '去 AI 味与短句字幕体检', ''];
  if (!res.findings?.length) {
    lines.push('✓ 未检出明显 AI 官腔、高频否定排比、翻译腔或超长多行字幕风险');
    return lines.join('\n');
  }
  for (const f of res.findings) {
    const tag = f.severity === 'hard' ? '✗ [Hard]' : '⚠ [Soft]';
    lines.push(`${tag} ${f.msg}`);
  }
  return lines.join('\n');
}
