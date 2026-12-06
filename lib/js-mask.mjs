/* 静态启发式检查用：保留位置/换行，屏蔽注释、字符串和正则字面量。
 * 不是 JS 语义解析器；模板字符串连同插值保守屏蔽，不把示例文本计为执行代码。 */
function isWordCode(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}
function isRegexPrefixPunct(c) {
  // =( :, ! & | ? ; { } [ + - * / % ^ ~ (exclude '<' and '>' so HTML '</tag>' never opens a regex)
  return c === 61 || c === 40 || c === 58 || c === 44 || c === 33 || c === 38
    || c === 124 || c === 63 || c === 59 || c === 123 || c === 125 || c === 91
    || c === 43 || c === 45 || c === 42 || c === 47 || c === 37
    || c === 94 || c === 126;
}
const REGEX_KEYWORDS = new Set(['case', 'throw', 'yield', 'return', 'typeof', 'in', 'instanceof', 'delete', 'void', 'await', 'of', 'else', 'do']);
function isRegexKeyword(source, start, end) {
  const len = end - start;
  if (len < 2 || len > 10) return false;
  return REGEX_KEYWORDS.has(source.slice(start, end));
}
function blankSpan(source, start, end) {
  const stop = end > source.length ? source.length : end;
  const span = source.slice(start, stop);
  if (!span.includes('\n') && !span.includes('\r')) return ' '.repeat(span.length);
  return span.replace(/[^\r\n]+/g, run => ' '.repeat(run.length));
}

function scanTemplateLiteral(source, start) {
  const len = source.length;
  let i = start + 1, hasLineBreak = false;
  while (i < len) {
    const ch = source.charCodeAt(i);
    if (ch === 92) { // '\\'
      if (i + 1 < len) {
        const esc = source.charCodeAt(i + 1);
        if (esc === 10 || esc === 13) hasLineBreak = true;
      }
      i += 2;
      continue;
    }
    if (ch === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) { // '${'
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        const ic = source.charCodeAt(i);
        if (ic === 10 || ic === 13) hasLineBreak = true;
        if (ic === 34 || ic === 39) { // nested '...' or "..."
          i++;
          while (i < len) {
            const sc = source.charCodeAt(i);
            if (sc === 92) { i += 2; continue; }
            if (sc === 10 || sc === 13) hasLineBreak = true;
            i++;
            if (sc === ic) break;
          }
          continue;
        }
        if (ic === 96) { // nested template literal
          const nested = scanTemplateLiteral(source, i);
          if (nested.hasLineBreak) hasLineBreak = true;
          i = nested.end;
          continue;
        }
        if (ic === 123) depth++;
        else if (ic === 125) depth--;
        i++;
      }
      continue;
    }
    if (ch === 10 || ch === 13) hasLineBreak = true;
    i++;
    if (ch === 96) break;
  }
  return { end: i > len ? len : i, hasLineBreak };
}

export function maskJS(source) {
  const len = source.length;
  const chunks = [];
  let i = 0, copied = 0, canStartRegex = true;
  while (i < len) {
    const start = i, c = source.charCodeAt(i);
    if (c === 47) { // '/'
      const next = i + 1 < len ? source.charCodeAt(i + 1) : -1;
      if (next === 47) { // '//'
        const nl = source.indexOf('\n', i + 2);
        i = nl < 0 ? len : nl;
        chunks.push(source.slice(copied, start), i > start && source.charCodeAt(i - 1) === 13
          ? ' '.repeat(i - start - 1) + '\r'
          : ' '.repeat(i - start));
        copied = i;
        continue;
      }
      if (next === 42) { // '/*'
        const end = source.indexOf('*/', i + 2);
        i = end < 0 ? len : end + 2;
        chunks.push(source.slice(copied, start), blankSpan(source, start, i));
        copied = i;
        continue;
      }
      if (canStartRegex) {
        let j = i + 1, bracket = false, closed = false;
        while (j < len) {
          const ch = source.charCodeAt(j);
          if (ch === 10 || ch === 13) break; // JS regex literals cannot span unescaped newlines
          if (ch === 92) { j += 2; continue; }
          if (ch === 91) bracket = true;
          else if (ch === 93) bracket = false;
          j++;
          if (ch === 47 && !bracket) { closed = true; break; }
        }
        if (closed) {
          i = j;
          while (i < len) {
            const fl = source.charCodeAt(i);
            if ((fl >= 97 && fl <= 122) || (fl >= 65 && fl <= 90)) i++;
            else break;
          }
          canStartRegex = false;
          chunks.push(source.slice(copied, start), ' '.repeat(i - start));
          copied = i;
          continue;
        }
      }
      i++;
      canStartRegex = false;
      continue;
    }
    if (c === 96) { // '`' template literal with balanced ${...}
      const res = scanTemplateLiteral(source, start);
      i = res.end;
      canStartRegex = false;
      chunks.push(source.slice(copied, start), res.hasLineBreak ? blankSpan(source, start, i) : ' '.repeat(i - start));
      copied = i;
      continue;
    }
    if (c === 34 || c === 39) { // '"', "'"
      i++;
      let hasLineBreak = false;
      while (i < len) {
        const ch = source.charCodeAt(i);
        if (ch === 92) {
          if (i + 1 < len) {
            const esc = source.charCodeAt(i + 1);
            if (esc === 10 || esc === 13) hasLineBreak = true;
          }
          i += 2;
          continue;
        }
        if (ch === 10 || ch === 13) hasLineBreak = true;
        i++;
        if (ch === c) break;
      }
      canStartRegex = false;
      const stop = i > len ? len : i;
      chunks.push(source.slice(copied, start), hasLineBreak ? blankSpan(source, start, stop) : ' '.repeat(stop - start));
      copied = i;
      continue;
    }
    if (isWordCode(c)) {
      i++;
      while (i < len && isWordCode(source.charCodeAt(i))) i++;
      canStartRegex = isRegexKeyword(source, start, i);
      continue;
    }
    i++;
    if (c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 11) continue;
    if (c >= 160 && /\s/.test(source[start])) continue;
    canStartRegex = isRegexPrefixPunct(c);
  }
  if (!chunks.length) return source;
  chunks.push(source.slice(copied));
  return chunks.join('');
}
