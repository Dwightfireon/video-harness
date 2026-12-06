/* lib/tts-text.mjs —— TTS 口播读法预处理与可读性体检（与 voice-edge-tts-patch.py 同源）
 *
 * 定位：仅用于预览、测试与口播体检，不改写字幕与原稿显示文本。
 * 解决的关键质量痛点：
 *   1. 保留英文短语词间空格（如 "Black Forest Labs" / "RTX 5070 Ti"），避免被拼成一个错词；
 *   2. 消除中文之间与中英之间多余空白，保持缓存去重一致；
 *   3. 将货币、范围破折号、数学比较符、常见单位、画幅比与误入 Markdown 确定性转为自然中文读法。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LEXICON_PATH = path.resolve(HERE, '..', 'assets', 'tts-lexicon.json');

let cachedDefaultLexicon = null;

export function loadTtsLexicon(lexiconPath = DEFAULT_LEXICON_PATH) {
  if (lexiconPath === DEFAULT_LEXICON_PATH && cachedDefaultLexicon !== null) {
    return cachedDefaultLexicon;
  }
  try {
    const data = JSON.parse(fs.readFileSync(lexiconPath, 'utf8'));
    const reps = data?.replacements && typeof data.replacements === 'object' ? data.replacements : {};
    const out = Object.fromEntries(Object.entries(reps).filter(([k, v]) => k && v).map(([k, v]) => [String(k), String(v)]));
    if (lexiconPath === DEFAULT_LEXICON_PATH) cachedDefaultLexicon = out;
    return out;
  } catch {
    return {};
  }
}

const SYMBOLS = [
  ['≥', '大于等于'],
  ['≤', '小于等于'],
  ['≈', '约等于'],
  ['≠', '不等于'],
  ['±', '正负'],
  ['℃', '摄氏度'],
  ['℉', '华氏度'],
  ['‰', '千分之'],
];

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function normalizeTtsText(raw, lexicon = loadTtsLexicon()) {
  let text = String(raw || '');
  text = text.replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/g, '$1');
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
  text = text.replace(/`([^`\n]+?)`/g, '$1');
  text = text.replaceAll('·', '，');
  text = text.replace(/([A-Za-z0-9]+)\s*\^\s*([A-Za-z0-9]+)/g, '$1的$2次方');
  text = text.replace(/(\d+(?:\.\d+)?)\s*×/g, '$1倍');
  text = text.replace(/(\d+(?:\.\d+)?%?)\s*[–—~]\s*(\d+(?:\.\d+)?%?)/g, '$1到$2');
  text = text.replace(/(\d+(?:\.\d+)?%)\s*-\s*(\d+(?:\.\d+)?%)/g, '$1到$2');
  text = text.replace(/\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g, '$1美元');
  text = text.replace(/[¥￥]\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g, '$1元');
  text = text.replace(/€\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g, '$1欧元');
  text = text.replace(/£\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g, '$1英镑');
  text = text.replace(/(?<!\d)(16|9|4|3|21|1):(9|16|3|4|1)(?!\d)/g, '$1比$2');
  text = text.replace(/(元|美元|欧元|英镑|次|帧|条|个|人)\/(月|年|天|小时|分钟|秒|百万)/g, '$1每$2');
  text = text.replace(/(\d+(?:\.\d+)?)\s*ms(?![A-Za-z0-9_])/g, '$1毫秒');
  text = text.replace(/(\d+(?:\.\d+)?)\s*nm(?![A-Za-z0-9_])/g, '$1纳米');
  text = text.replace(/(\d+(?:\.\d+)?)\s*μm(?![A-Za-z0-9_])/g, '$1微米');
  text = text.replace(/(\d+(?:\.\d+)?)\s*kWh(?![A-Za-z0-9_])/g, '$1千瓦时');
  text = text.replace(/(\d+(?:\.\d+)?)\s*mAh(?![A-Za-z0-9_])/g, '$1毫安时');
  text = text.replace(/(\d+(?:\.\d+)?)\s*fps(?![A-Za-z0-9_])/gi, '$1帧每秒');
  for (const [sym, spoken] of SYMBOLS) {
    if (text.includes(sym)) text = text.replaceAll(sym, spoken);
  }
  text = text.replace(/\s*→\s*/g, '到');
  if (lexicon && typeof lexicon === 'object') {
    for (const srcTok of Object.keys(lexicon).sort((a, b) => b.length - a.length)) {
      if (!srcTok || !lexicon[srcTok]) continue;
      text = text.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRe(srcTok)}(?![A-Za-z0-9_])`, 'g'), lexicon[srcTok]);
    }
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.replace(/(?<![A-Za-z0-9])\s+|\s+(?![A-Za-z0-9])/g, '');
}
