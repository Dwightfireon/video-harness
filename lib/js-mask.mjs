/* 静态启发式检查用：保留位置/换行，屏蔽注释、字符串和正则字面量。
 * 不是 JS 语义解析器；模板字符串连同插值保守屏蔽，不把示例文本计为执行代码。 */
function isWordCode(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}
function isRegexPrefixPunct(c) {
  // =( :, ! & | ? ; { } [
  return c === 61 || c === 40 || c === 58 || c === 44 || c === 33 || c === 38
    || c === 124 || c === 63 || c === 59 || c === 123 || c === 125 || c === 91;
}
function isRegexKeyword(source, start, end) {
  const len = end - start;
  if (len === 4) return source.startsWith('case', start);
  if (len === 5) return source.startsWith('throw', start) || source.startsWith('yield', start);
  if (len === 6) return source.startsWith('return', start);
  return false;
}
function blankSpan(source, start, end) {
  const stop = end > source.length ? source.length : end;
  const span = source.slice(start, stop);
  if (!span.includes('\n') && !span.includes('\r')) return ' '.repeat(span.length);
  return span.replace(/[^\r\n]+/g, run => ' '.repeat(run.length));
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
        i++;
        let bracket = false, hasLineBreak = false;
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
          else if (ch === 91) bracket = true;
          else if (ch === 93) bracket = false;
          i++;
          if (ch === 47 && !bracket) break;
        }
        while (i < len) {
          const fl = source.charCodeAt(i);
          if ((fl >= 97 && fl <= 122) || (fl >= 65 && fl <= 90)) i++;
          else break;
        }
        canStartRegex = false;
        const stop = i > len ? len : i;
        chunks.push(source.slice(copied, start), hasLineBreak ? blankSpan(source, start, stop) : ' '.repeat(stop - start));
        copied = i;
        continue;
      }
      i++;
      canStartRegex = false;
      continue;
    }
    if (c === 34 || c === 39 || c === 96) { // '"', "'", '`'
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
