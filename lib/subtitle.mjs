/* lib/subtitle.mjs —— 字幕断行 + 正文让位（vh subtitle）
 *
 * 两个真实问题：
 *   ① 断行位置由浏览器随手决定：中文断在"的/了/和"前面、英文断在单词中间，
 *      观众读起来会卡。字幕要按语义断（标点优先，再无标点均分）。
 *   ② 字幕一变两行就往上长，压住正文最后一行（竖屏尤其明显）。
 *      正文的安全区必须按"这一场最长的那句字幕"算，不能按固定比例。
 *
 * 这个模块提供：
 *   · breakLine(text, maxChars, maxLines)：无损语义断行（行数目标不能删字）
 *   · worseCaseSubs(project)：每场"最长字幕"是几行 → 正文该让多少
 *   · fitPlan(project)：每场安全区底边（渲染前就能算，不用截图）
 */
import fs from 'node:fs';
import path from 'node:path';

/* 只替换已知有截字缺陷的字幕块，不覆盖作者主题、场景或其他 FX 修改。 */
export function repairSubtitleTemplate(project, fxBlock) {
  const file = path.join(project, 'engine.tpl.html');
  if (!fs.existsSync(file)) return { changed: false };
  const source = fs.readFileSync(file, 'utf8');
  const first = 'function subtitleBreaker(maxW) {';
  const last = 'window.VH_UI = Object.assign(window.VH_UI || {}, { subtitleBreaker });';
  const a = source.indexOf(first), b = source.indexOf(last, a);
  if (a < 0 || b < 0) return { changed: false };
  const old = source.slice(a, b + last.length);
  if (old.includes('patched.__lossless = true;')) return { changed: false };
  if (!old.includes('if (lines.length >= 2) break;') || !old.includes('return lines.slice(0, 2);')) {
    return { changed: false, note: '自定义字幕实现，未自动覆盖' };
  }
  const x = fxBlock.indexOf(first), y = fxBlock.indexOf(last, x);
  if (x < 0 || y < 0 || !fxBlock.slice(x, y).includes('patched.__lossless = true;')) throw new Error('无损字幕补丁不完整');
  const backup = file + '.bak-subtitles-' + new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(file, source.slice(0, a) + fxBlock.slice(x, y + last.length) + source.slice(b + last.length));
  return { changed: true, backup };
}

/* 中文标点的断行优先级：句末 > 逗顿 > 语义从句边界 > 空格 > 均衡切分 */
const STRONG = /[。！？；]/;
const WEAK = /[，、：,;]/;
/* 不能出现在行首的字符（闭标点/闭括号/闭引号） */
const NO_LINE_START = /^[，。、；：！？,.;:!?）】」』"'”’》〉…]/;
/* 不能孤悬在行尾的开引号/开括号 */
const NO_LINE_END = /[（(【「『“‘《〈]$/;
/* 尽量不断在其前的虚词/助词与量词 */
const AVOID_BEFORE_PARTICLE = /^[的了着过地得吗呢吧啊呀嘛们]/;
const AVOID_AFTER_PREFIX = /^[不没最更很太每各这那第约近超非未再还也都只]$/;
const CLAUSE_STARTER_2 = /^(?:为什|为啥|但是|不过|然而|因为|所以|如果|只要|虽然|尽管|而且|并且|或者|以及|可以|能够|需要|应该|必须|就会|就能|才能|不仅|而是|还是|甚至|其实|已经|正在|直接|用来|通过|根据|按照|关于|对于|相比|如何|怎么|什么|没有|不是|不会|不能|无法|于是|从而|同时|否则|除非|哪怕|无论|不管)/;
const CLAUSE_STARTER_1 = /^[但而却就才把被在从让比给用和或与及向对为能会要将并]/;
const NUM_UNIT_NEXT = /^[个台块条家人次张份亿美元年月天秒分场层道步页行倍成款档项种位名]/;

/* 视觉宽度：中文/全角算 1，ASCII 算 0.55（比按字符数断准得多） */
export function vwidth(s) {
  let n = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    n += (c >= 0x2e80 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef) ? 1 : 0.55;
  }
  return n;
}

/* 无损语义均衡断行（DP）：
 *   1) 永远保底最少行数、永不丢字（maxLines 是排版目标，不是删字许可）；
 *   2) 英文词/数字串/破折号不拆开，闭标点不落行首，开引号/开括号不悬行尾；
 *   3) 优先在句末/逗顿标点、空格和中文自然从句边界切分，避免断在「的/了」或数字+量词中间；
 *   4) 均衡各行视觉宽度，消除「第一行塞满 18 字 + 尾行孤悬 2–4 字」的锯齿排版。 */
export function breakLine(text, maxW = 18, maxLines = 2) {
  if (!(maxW > 0) || !Number.isFinite(maxW)) throw new Error('字幕宽度必须为有限正数');
  const s = String(text).replace(/\s+/g, ' ').trim();
  if (!s) return [];
  const totalW = vwidth(s);
  if (totalW <= maxW) return [s];

  /* 切成不可分单元：货币+数字串、英文词、破折号、空白、单字；超预算超长串硬切 */
  const rawUnits = [];
  for (const m of s.matchAll(/[¥$€£]?\d[\d.,:/%\-]*[A-Za-z%℃‰]*|[A-Za-z][A-Za-z0-9._+\-/%]*|——|\s+|./gu)) {
    const u = m[0];
    if (vwidth(u) <= maxW) { rawUnits.push(u); continue; }
    const chars = [...u];
    let idx = 0;
    while (idx < chars.length) {
      let end = idx + 1;
      let accW = vwidth(chars[idx]);
      while (end < chars.length && accW + vwidth(chars[end]) <= maxW) { accW += vwidth(chars[end]); end++; }
      rawUnits.push(chars.slice(idx, end).join(''));
      idx = end;
    }
  }
  const n = rawUnits.length;
  const widths = rawUnits.map(vwidth);
  const isSpace = rawUnits.map(u => /^\s+$/.test(u));
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + widths[i];

  const estLines = Math.max(2, Math.ceil(totalW / maxW));
  const idealW = Math.min(maxW, totalW / estLines);

  const breakPenalty = (prevIdx, nextIdx) => {
    const prev = rawUnits[prevIdx], next = rawUnits[nextIdx];
    if (prev === '——') return -125;
    const lastCh = prev[prev.length - 1];
    if (STRONG.test(lastCh)) return -140;
    if (WEAK.test(lastCh)) return -110;
    if (isSpace[prevIdx] || isSpace[nextIdx]) return -35;
    let score = 0;
    const next2 = next + (nextIdx + 1 < n ? rawUnits[nextIdx + 1] : '');
    if (CLAUSE_STARTER_2.test(next2)) score -= 42;
    else if (CLAUSE_STARTER_1.test(next)) score -= 18;
    if (AVOID_BEFORE_PARTICLE.test(next)) score += 95;
    if (AVOID_AFTER_PREFIX.test(prev)) score += 45;
    if (/\d$/.test(prev) && NUM_UNIT_NEXT.test(next)) score += 65;
    return score;
  };

  /* DP 状态：dpLines[i] = 从 i 到末尾的最少行数；dpCost[i] = 同行数下最小代价 */
  const INF = 1e15;
  const dpLines = new Int32Array(n + 1).fill(1e9);
  const dpCost = new Float64Array(n + 1).fill(INF);
  const dpNext = new Int32Array(n + 1).fill(n);
  dpLines[n] = 0;
  dpCost[n] = 0;

  for (let i = n - 1; i >= 0; i--) {
    if (isSpace[i]) {
      dpLines[i] = dpLines[i + 1];
      dpCost[i] = dpCost[i + 1];
      dpNext[i] = dpNext[i + 1];
      continue;
    }
    let bestLines = 1e9, bestCost = INF, bestJ = i + 1;
    for (let j = i + 1; j <= n; j++) {
      // 跳过末尾空白计算实际显示宽度
      let endIdx = j;
      while (endIdx > i && isSpace[endIdx - 1]) endIdx--;
      const lineW = prefix[endIdx] - prefix[i];
      const trailingPunct = endIdx > i + 1 && NO_LINE_START.test(rawUnits[endIdx - 1])
        && (prefix[endIdx - 1] - prefix[i] <= maxW + 1e-6);
      const limit = trailingPunct ? maxW + 1.001 : maxW + 1e-6;
      if (lineW > limit) {
        if (j === i + 1) {
          // 单单元兜底推进，确保绝不卡死
          const nl = 1 + dpLines[j];
          bestLines = nl; bestCost = dpCost[j]; bestJ = j;
        }
        break;
      }
      // 合法断点约束：不让闭标点落下一行行首、不让开括号孤悬本行行尾
      let nextStart = j;
      while (nextStart < n && isSpace[nextStart]) nextStart++;
      if (nextStart < n) {
        if (NO_LINE_START.test(rawUnits[nextStart])) continue;
        if (NO_LINE_END.test(rawUnits[endIdx - 1])) continue;
      }
      const nextLines = dpLines[nextStart];
      if (nextLines >= 1e9) continue;
      const candLines = 1 + nextLines;
      if (candLines > bestLines) continue;

      let cost = dpCost[nextStart] + (lineW - idealW) * (lineW - idealW) * 1.2;
      if (nextStart === n) {
        const minTail = Math.min(6, idealW * 0.55);
        if (lineW < minTail) cost += (minTail - lineW) * 28;
      } else {
        const minHead = Math.min(5, maxW * 0.35);
        if (lineW < minHead) cost += (minHead - lineW) * 20;
        cost += breakPenalty(endIdx - 1, nextStart);
        if (isSpace[j - 1] || (j < n && isSpace[j])) cost -= 35;
      }
      if (candLines < bestLines || cost < bestCost) {
        bestLines = candLines; bestCost = cost; bestJ = nextStart;
      }
    }
    // 极端情形（如全是禁止断点的连续引号）：回退贪心合法切点
    if (bestLines >= 1e9) {
      let j = i + 1;
      while (j < n && prefix[j + 1] - prefix[i] <= maxW + 1e-6) j++;
      while (j < n && NO_LINE_START.test(rawUnits[j])) j++;
      bestLines = 1 + dpLines[j];
      bestCost = dpCost[j];
      bestJ = j;
    }
    dpLines[i] = bestLines;
    dpCost[i] = bestCost;
    dpNext[i] = bestJ;
  }

  const lines = [];
  let cur = 0;
  while (cur < n) {
    while (cur < n && isSpace[cur]) cur++;
    if (cur >= n) break;
    const nxt = dpNext[cur] > cur ? dpNext[cur] : cur + 1;
    const line = rawUnits.slice(cur, nxt).join('').trim();
    if (line) lines.push(line);
    cur = nxt;
  }
  // maxLines 是排版目标，不是删字许可。超目标必须完整返回，让检查器报告让位。
  return lines;
}

/* 从 scene.html 读 SUBS，算每场最长字幕是几行 */
export function sceneSubs(project, maxW = 18) {
  const html = (() => { try { return fs.readFileSync(path.join(project, 'scene.html'), 'utf8'); } catch { return ''; } })();
  const subs = [...html.matchAll(/"s":\s*([\d.]+),\s*"e":\s*([\d.]+),\s*"t":\s*"((?:[^"\\]|\\.)*)"/g)]
    .map(m => ({ s: +m[1], e: +m[2], t: JSON.parse(`"${m[3]}"`) }));
  const ranges = [...html.matchAll(/addScene\(\s*([\d.]+)\s*,\s*([\d.]+)/g)].map(m => [+m[1], +m[2]]);
  return { subs, ranges };
}

/* 每场：最长字幕的行数 + 字幕条往上顶了多少（正文要让位的像素） */
export function fitPlan(project, opt = {}) {
  const { subs, ranges } = sceneSubs(project, opt.maxW);
  const html = (() => { try { return fs.readFileSync(path.join(project, 'scene.html'), 'utf8'); } catch { return ''; } })();
  // 从引擎常量读：字幕字号/最大宽/底部间距
  /* 字幕参数也要按 ORIENT 取：PRESET 里两套（横屏 subFont 40 / 竖屏 34）
     ⚠ 只抓第一个匹配会永远取到横屏那套（真实事故：竖屏 perLine 算成 37） */
  const orient = (html.match(/const ORIENT = ['"](landscape|portrait)['"]/) || [])[1] || 'landscape';
  const presetBlock = html.slice(html.indexOf('const PRESET = {'));
  const seg = presetBlock.slice(presetBlock.indexOf('\n  ' + orient + ':'), presetBlock.indexOf('\n  }', presetBlock.indexOf('\n  ' + orient + ':')));
  const subFont = +(seg.match(/subFont:\s*(\d+)/) || [])[1] || 40;
  const subMaxW = +(seg.match(/subMaxW:\s*(\d+)/) || [])[1] || 1560;
  const subBottom = +(seg.match(/subBottom:\s*(\d+)/) || [])[1] || 52;
  const W = +(seg.match(/W:\s*(\d+)/) || [])[1] || 1920;
  const H2 = +(seg.match(/H:\s*(\d+)/) || [])[1] || 1080;

  // 每行能放多少视觉宽度：subMaxW / subFont（扣掉 padding 40*2）
  const perLine = Math.max(1, Math.floor((subMaxW - 82) / subFont) - 1);

  const out = [];
  for (let i = 0; i < ranges.length; i++) {
    const [a, b] = ranges[i];
    const inScene = subs.filter(s => s.s >= a - 0.3 && s.s < b + 0.3);
    let worst = 1, worstText = '';
    for (const s of inScene) {
      const lines = breakLine(s.t, perLine, 3);
      if (lines.length > worst) { worst = lines.length; worstText = s.t; }
    }
    const lineH = Math.round(subFont * 1.35);
    const boxH = worst * lineH + 40;                    // padding 20*2
    const boxTop = H2 - subBottom - boxH;
    out.push({
      n: i + 1, start: a, end: b,
      subs: inScene.length,
      lines: worst, worstText,
      subTop: Math.round(boxTop),
      safeBottom: Math.round(boxTop - 16),               // 正文底边要在这之上
      lineH, perLine,
    });
  }
  return { scenes: out, perLine, subFont, subMaxW, subBottom, W, H: H2 };
}

export function report(plan) {
  const lines = ['字幕断行与正文让位（按每场最长的字幕算，不按固定比例）', ''];
  lines.push(`每行可放 ${plan.perLine} 个中文字（字幕最大宽 ${plan.subMaxW} − 内边距，字号 ${plan.subFont}）`);
  lines.push('');
  lines.push('  场次  字幕条数  最多行数  字幕顶边  正文底边应 ≤');
  for (const s of plan.scenes) {
    lines.push(`  S${String(s.n).padStart(2)}   ${String(s.subs).padStart(6)}  ${String(s.lines).padStart(7)}  ${String(s.subTop).padStart(7)}px  ${String(s.safeBottom).padStart(9)}px`);
  }
  const worst = plan.scenes.reduce((a, b) => (a.safeBottom <= b.safeBottom ? a : b), plan.scenes[0] || { safeBottom: 0 });
  if (plan.scenes.length) {
    lines.push('');
    lines.push(`全片最紧的一场是 S${worst.n}（正文底边不能超过 ${worst.safeBottom}px）`);
    if (worst.lines >= 3) lines.push(`⚠ S${worst.n} 的字幕到 ${worst.lines} 行 —— 「${String(worst.worstText).slice(0, 30)}…」；` +
      `   要么把这句话拆短，要么把这一场正文再上移。`);
  }
  lines.push('');
  lines.push('用法：场景里用 VH_UI.safeArea() 拿安全区（它已扣掉字幕区），别写死比例。');
  return lines.join('\n');
}
