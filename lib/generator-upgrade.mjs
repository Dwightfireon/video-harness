/* lib/generator-upgrade.mjs —— 已知脚手架 timeline.mjs（及后续 gen.mjs）的安全增量升级
 *
 * 遵循与 lib/voice-upgrade.mjs / lib/renderer-upgrade.mjs 相同的安全边界：
 *   1. 全字节 SHA-256 精确识别已知模板，未知或用户自定义脚本一律不碰；
 *   2. 修改前原子备份到 out/.vh-generator-backups/；
 *   3. 拒绝符号链接，不修改全局 ~/.config/opencode/skills/article-video。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const KNOWN_TIMELINE_SHA256 = '59a8c2a7086e9a111dab4632dbbeb3f1de23e522ccf979bf1f986fabc2ac8d9d';

const sha = source => createHash('sha256').update(source).digest('hex');

const OLD_SCRIPT_GROUPS = `export function scriptGroups(md) {
  return md.split(/^##\\s+(?=S\\d+)/m).slice(1).map(b => ({
    title: b.split('\\n')[0].trim(),
    lines: b.split('\\n').filter(l => /^\\s*\\d+\\.\\s+/.test(l)).map(l => l.replace(/^\\s*\\d+\\.\\s+/, '').trim()),
  }));
}`;

const NEW_SCRIPT_GROUPS = `/* vh:timeline-v2 —— 非场景 ## 标题（如 ## 数字与来源 / ## 附录）不再串入最后一场 */
export function scriptGroups(md) {
  const groups = [];
  let cur = null;
  for (const raw of String(md || '').split(/\\r?\\n/)) {
    const h = raw.match(/^##\\s+(.*)$/);
    if (h) {
      const title = h[1].trim();
      if (/^S\\d+\\b/.test(title)) {
        cur = { title, lines: [] };
        groups.push(cur);
      } else {
        cur = null;
      }
      continue;
    }
    if (!cur) continue;
    const m = raw.match(/^\\s*\\d+(?:\\.\\s+|、\\s*|\\)\\s*)(.+)$/);
    if (m) cur.lines.push(m[1].trim());
  }
  return groups;
}`;

function plainDirectory(directory) {
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
  const st = fs.lstatSync(directory);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`目录不是普通目录：${directory}`);
  }
}

export function timelineTemplateKind(source) {
  if (sha(source) === KNOWN_TIMELINE_SHA256) return 'original';
  if (source.split(NEW_SCRIPT_GROUPS).length === 2) {
    const restored = source.replace(NEW_SCRIPT_GROUPS, OLD_SCRIPT_GROUPS);
    if (sha(restored) === KNOWN_TIMELINE_SHA256) return 'timeline-v2';
  }
  return 'unknown';
}

export function upgradeTimeline(project) {
  const file = path.join(project, 'timeline.mjs');
  if (!fs.existsSync(file)) return { changed: false, reason: 'missing' };
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) return { changed: false, reason: 'unsafe-file' };
  const before = fs.readFileSync(file, 'utf8');
  const kind = timelineTemplateKind(before);
  if (kind === 'timeline-v2') return { changed: false, reason: 'already-upgraded', kind };
  if (kind !== 'original') return { changed: false, reason: 'unknown-template', kind };
  if (before.split(OLD_SCRIPT_GROUPS).length !== 2) return { changed: false, reason: 'anchor-mismatch', kind };

  const next = before.replace(OLD_SCRIPT_GROUPS, NEW_SCRIPT_GROUPS);
  const outDir = path.join(project, 'out');
  const backupDir = path.join(outDir, '.vh-generator-backups');
  plainDirectory(outDir);
  plainDirectory(backupDir);
  const backup = path.join(backupDir, `timeline-${Date.now()}-${randomUUID()}.mjs`);
  fs.writeFileSync(backup, before, { flag: 'wx', mode: 0o600 });

  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  try {
    const current = fs.fstatSync(fd);
    if (current.ino !== stat.ino || current.dev !== stat.dev || fs.readFileSync(fd, 'utf8') !== before) {
      throw new Error('timeline.mjs 在升级期间改变，未覆盖');
    }
    const bytes = Buffer.from(next);
    let written = 0;
    while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written, written);
    fs.ftruncateSync(fd, bytes.length);
  } finally {
    fs.closeSync(fd);
  }
  return { changed: true, backup, from: 'original', to: 'timeline-v2' };
}
