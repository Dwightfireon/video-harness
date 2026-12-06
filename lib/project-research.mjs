/* lib/project-research.mjs —— 上游调研一手原文 → 项目内可读资料的确定性桥接
 *
 * 解决的系统级根因：
 *   1. 选题调查阶段已把 100KB–200KB 一手权威正文落盘在 `out/topic-research/<id>.json`；
 *   2. 制作阶段 `vh-builder` 受沙盒权限限制（external_directory: deny）无法越出项目目录读取它，
 *      且 `script-review` 只扫描项目内的 `materials/` 与 `research/`；
 *   3. 结果写稿阶段要么对着二手摘要脑补（事实漂移、机制空心化），要么重复联网抓取同一批 URL（浪费耗时与 Token）。
 *
 * 职责边界：
 *   - 纯确定性、零 LLM 调用、零网络请求；
 *   - 复用既有保真提取器 `researchPack` 逐字切片，落盘到项目内 `research/sources-pack.md`；
 *   - 失败或无有效正文时安全降级（返回 written: false），绝不伪造材料或阻断项目创建。
 */
import fs from 'node:fs';
import path from 'node:path';
import { researchPack, formatResearchPack, DEFAULT_PACK_CHARS } from './research-pack.mjs';

export const PROJECT_RESEARCH_PACK_REL = 'research/sources-pack.md';

export function materializeProjectResearch(root, projectDir, item, { maxChars = DEFAULT_PACK_CHARS } = {}) {
  const recordPath = item?.research?.recordPath;
  if (!root || !projectDir || !recordPath) {
    return { written: false, relPath: null, pages: 0, items: 0, chars: 0, reason: '选题未附带本地调研正文记录' };
  }
  const pack = researchPack(root, recordPath, { maxChars });
  if (!pack.available || !pack.items.length) {
    return { written: false, relPath: null, pages: pack.pages || 0, items: 0, chars: 0, reason: pack.reason || '无可用原文摘录' };
  }
  const caveats = Array.isArray(item.research?.caveats) ? item.research.caveats : [];
  const formatted = formatResearchPack(pack, { caveats });
  if (!formatted) {
    return { written: false, relPath: null, pages: pack.pages, items: 0, chars: 0, reason: '格式化摘录为空' };
  }
  const target = path.join(projectDir, PROJECT_RESEARCH_PACK_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const header = [
    '# 上游调研一手原文逐字摘录（自动落地，免重复抓取）',
    '',
    `- 选题：${item.topic || '未命名'}`,
    `- 原记录：${recordPath}`,
    `- 覆盖正文：${pack.pages} 篇 · ${pack.items.length} 段关键机制/条件/数字/边界切片（${pack.chars} 字符）`,
    '- 说明：以下均为上游调研工具实抓原文的逐字切片，请直接据此核对机制、分母、范围与限定；已收录 URL 无需重复 webfetch。',
    '',
    '---',
    '',
  ].join('\n');
  fs.writeFileSync(target, header + formatted + '\n', 'utf8');
  return {
    written: true,
    relPath: PROJECT_RESEARCH_PACK_REL,
    pages: pack.pages,
    items: pack.items.length,
    chars: pack.chars,
    dropped: pack.dropped || 0,
  };
}
