import { createHash } from 'node:crypto';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const safeJSON = value => JSON.stringify(value, null, 2)
  .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function scriptGroups(md) {
  return md.split(/^##\s+(?=S\d+)/m).slice(1).map(b => ({
    title: b.split('\n')[0].trim(),
    lines: b.split('\n').filter(l => /^\s*\d+\.\s+/.test(l)).map(l => l.replace(/^\s*\d+\.\s+/, '').trim()),
  }));
}

export function subsBlock(source) {
  const match = /\bconst\s+SUBS\s*=\s*\[/.exec(source);
  if (!match) throw new Error('没有 const SUBS 数组');
  const start = source.indexOf('[', match.index);
  let depth = 0, quote = null;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '[') depth++;
    if (c === ']' && --depth === 0) return { start, end: i + 1, text: source.slice(start, i + 1) };
  }
  throw new Error('SUBS 数组未闭合');
}

function stringValue(literal) {
  if (literal[0] === '"') return JSON.parse(literal);
  // Legacy single-quoted data only; never evaluate executable JavaScript.
  const body = literal.slice(1, -1);
  return body.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|['"\\/bfnrt])/g, (_, e) => {
    if (e[0] === 'u' || e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
    return ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' })[e] ?? e;
  });
}

export function parseSubs(source) {
  const { text } = subsBlock(source);
  let data;
  try { data = JSON.parse(text); } catch {
    const re = /\{\s*s\s*:\s*(\d+(?:\.\d+)?)\s*,\s*e\s*:\s*(\d+(?:\.\d+)?)\s*,\s*t\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\}/g;
    data = [...text.matchAll(re)].map(m => ({ s: +m[1], e: +m[2], t: stringValue(m[3]) }));
    if (text.slice(1, -1).replace(re, '').replace(/[\s,]/g, '')) throw new Error('SUBS 必须是 JSON 或旧版纯数据对象；不执行表达式');
  }
  if (!Array.isArray(data) || !data.length) throw new Error('SUBS 为空');
  data.forEach((x, i) => {
    if (typeof x.t !== 'string' || !Number.isFinite(x.s) || !Number.isFinite(x.e) || x.s < 0 || x.e <= x.s || (i && x.s < data[i - 1].e)) {
      throw new Error(`SUBS #${i + 1} 文案或时间无效`);
    }
  });
  return data;
}

export function validateTiming(data, groups, requested = {}) {
  const lines = groups.flatMap(g => g.lines);
  if (data.schemaVersion !== 1 || data.textHash !== digest(lines) || data.groupsHash !== digest(groups.map(g => g.lines))) {
    throw new Error('timing.json 已过期或为旧格式：先用 --estimate 生成当前稿，再 --measure --apply；不回写缓存文案');
  }
  if (!data.measurement?.voice || !Number.isFinite(data.measurement.speed) || data.measurement.speed <= 0) throw new Error('时间轴缺少有效测量参数');
  for (const key of ['voice', 'speed']) if (requested[key] != null && requested[key] !== data.measurement[key]) throw new Error(`时间轴 ${key} 与请求不符，请重新测量`);
  if (data.subs?.length !== lines.length || data.scenes?.length !== groups.length) throw new Error('时间轴句数/场数不符');
  const subs = parseSubs(`const SUBS = ${JSON.stringify(data.subs)};`);
  if (subs.some((s, i) => s.t !== lines[i])) throw new Error('时间轴缓存文案不符');
  let index = 0;
  data.scenes.forEach(([a, b], i) => {
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a || (i && a < data.scenes[i - 1][1])) throw new Error('场景区间无效');
    for (const _ of groups[i].lines) {
      const sub = subs[index++];
      if (sub.s < a - 1e-6 || sub.e > b + 1e-6) throw new Error('字幕超出所属场景');
    }
  });
  if (!Number.isFinite(data.dur) || data.dur < data.scenes.at(-1)[1]) throw new Error('总时长无效');
  return { subs: subs.map((x, i) => ({ s: x.s, e: x.e, t: lines[i] })), scenes: data.scenes, total: data.dur };
}
