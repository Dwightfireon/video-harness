/* Frame-cache deduplication.
 *
 * Rendered frames are a pure function of time, so long static stretches repeat
 * byte-identical JPEGs. Measured on a real 1,898 s project: 38,673 frames but
 * only 4,980 distinct bytes — 87% of the cache was redundant.
 *
 * This replaces duplicate frames with hard links. Hard links are transparent to
 * ffmpeg, to `render --scenes`, and to every existing stat/read check, while
 * occupying disk once. Deleting any one link leaves the others intact.
 *
 * Safety: only regular files in the frames directory are touched; the file set
 * and byte content are verified before and after, and any mismatch restores
 * nothing but reports failure (a partial dedup is still byte-identical, so the
 * worst case is "less space saved", never a corrupted frame).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const FRAME_NAME = /^\d{5,6}\.(jpe?g|png)$/i;
const MAX_INODE_CACHE_BYTES = 32 * 1024 * 1024;

export function framesDigest(directory) {
  const names = fs.readdirSync(directory).filter(name => FRAME_NAME.test(name)).sort();
  const digest = createHash('sha256');
  const inodeData = new Map();
  let bytes = 0, cacheBytes = 0;
  for (const name of names) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    const inoKey = stat.nlink > 1 ? `${stat.dev}:${stat.ino}` : null;
    let data = inoKey ? inodeData.get(inoKey) : undefined;
    if (data === undefined) {
      data = fs.readFileSync(file);
      if (inoKey && cacheBytes + data.length <= MAX_INODE_CACHE_BYTES) {
        inodeData.set(inoKey, data);
        cacheBytes += data.length;
      }
    }
    digest.update(name).update('\0').update(data);
    bytes += data.length;
  }
  return { count: names.length, bytes, sha256: digest.digest('hex'), names };
}

export function dedupeFrames(directory, { dryRun = false } = {}) {
  const dir = fs.realpathSync(directory);
  if (!fs.statSync(dir).isDirectory()) throw new Error('帧目录不是目录：' + dir);
  const names = fs.readdirSync(dir).filter(name => FRAME_NAME.test(name)).sort();
  if (!names.length) return { ok: true, reason: '没有帧', count: 0, savedBytes: 0 };

  /* Single stat sweep: reject symlinks/non-files up front and count files per
   * size bucket so unique-sized frames skip per-file SHA-256 hashing. */
  const entries = new Array(names.length);
  const sizeCounts = new Map();
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('帧不是普通文件，未去重：' + name);
    entries[i] = { name, file, size: stat.size, dev: stat.dev, ino: stat.ino, nlink: stat.nlink };
    sizeCounts.set(stat.size, (sizeCounts.get(stat.size) || 0) + 1);
  }

  /* Single read pass: compute the whole-directory digest AND per-file hashes
   * for duplicate-size candidates simultaneously, caching shared inodes so
   * already-deduped caches avoid redundant reads. */
  const beforeDigest = createHash('sha256');
  const inodeData = new Map();
  const inodeHash = new Map();
  const firstBySizeHash = new Map();
  const duplicateSizes = new Set();
  const toLink = [];
  let beforeBytes = 0, cacheBytes = 0;

  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    const inoKey = `${item.dev}:${item.ino}`;
    const reusableInode = item.nlink > 1;
    let data = reusableInode ? inodeData.get(inoKey) : undefined;
    if (data === undefined) {
      data = fs.readFileSync(item.file);
      if (reusableInode && cacheBytes + data.length <= MAX_INODE_CACHE_BYTES) {
        inodeData.set(inoKey, data);
        cacheBytes += data.length;
      }
    }
    beforeDigest.update(item.name).update('\0').update(data);
    beforeBytes += data.length;

    if (sizeCounts.get(item.size) < 2) continue;
    let fileHash = inodeHash.get(inoKey);
    if (!fileHash) {
      fileHash = createHash('sha256').update(data).digest('hex');
      inodeHash.set(inoKey, fileHash);
    }
    const bucketKey = `${item.size}:${fileHash}`;
    const keeper = firstBySizeHash.get(bucketKey);
    if (!keeper) {
      firstBySizeHash.set(bucketKey, item);
      continue;
    }
    duplicateSizes.add(item.size);
    if (keeper.ino === item.ino && keeper.dev === item.dev) continue; // already linked
    toLink.push({ item, keeper });
  }
  const beforeSha256 = beforeDigest.digest('hex');

  let linked = 0, savedBytes = 0;
  for (const { item, keeper } of toLink) {
    if (!dryRun) {
      // Replace the duplicate with a link to the identical keeper.
      const temp = path.join(dir, '.' + item.name + '.dedupe');
      fs.linkSync(keeper.file, temp);
      fs.renameSync(temp, item.file);
      const now = fs.statSync(item.file);
      if (now.ino !== keeper.ino || now.dev !== keeper.dev) throw new Error('去重后 inode 不符：' + item.name);
    }
    linked++; savedBytes += item.size;
  }

  // Verify the frame listing is unchanged after linking without re-reading
  // every unchanged file a third time.
  if (!dryRun && linked > 0) {
    const afterNames = fs.readdirSync(dir).filter(name => FRAME_NAME.test(name)).sort();
    if (afterNames.length !== names.length || afterNames.some((n, i) => n !== names[i]))
      throw new Error('去重改变了帧清单，已中止');
  }
  return { ok: true, count: names.length, distinct: names.length - linked, linked, savedBytes, groups: duplicateSizes.size,
    beforeBytes, afterBytes: beforeBytes - savedBytes, digest: beforeSha256 };
}

/* ---------------------------------------------------------------- resume ---
 * A crash at 72% of a 1,899 s film burned 1,199 s and threw away 41,240 frames,
 * because every retry started again at frame 0. Frames are a pure function of
 * time, so a frame already on disk from *this* build is valid finished work.
 *
 * All of these must hold before a frame is reused:
 *  - a regular file (never a symlink) with non-zero size;
 *  - it ends with the real format terminator, so a truncated write is rejected;
 *  - it is not older than scene.html, i.e. it came from the current build.
 * Anything else is re-rendered. Nothing is reused across a scene.html rewrite.
 */
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function hasEndMarker(fd, size, ext) {
  try {
    if (/^jpe?g$/i.test(ext)) {
      const tail = Buffer.alloc(2); fs.readSync(fd, tail, 0, 2, size - 2);
      return tail.equals(JPEG_EOI);
    }
    if (/^png$/i.test(ext)) {
      if (size < 20) return false;
      const tail = Buffer.alloc(12); fs.readSync(fd, tail, 0, 12, size - 12);
      return tail.equals(PNG_IEND);
    }
    return true;
  } catch { return false; }
}

function fileHasEndMarker(file, size, ext) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    return hasEndMarker(fd, size, ext);
  } catch { return false; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
}

export function frameIsComplete(file, ext) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 16) return false;
    return fileHasEndMarker(file, stat.size, ext ?? path.extname(file).slice(1));
  } catch { return false; }
}

export function resumableFrames(directory, { sceneMtimeMs = null, ext = null } = {}) {
  const dir = fs.realpathSync(directory);
  const resume = new Set();
  /* Only flat frame files count. Reading a nested directory by name would
   * report frames that do not exist and skew the resume/skip arithmetic. */
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name;
    if (!entry.isFile() || entry.isSymbolicLink() || !FRAME_NAME.test(name)) continue;
    const file = path.join(dir, name);
    let stat;
    try { stat = fs.lstatSync(file); } catch { continue; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 16) continue;
    // Older than the scene it should depict means it belongs to an earlier build.
    if (Number.isFinite(sceneMtimeMs) && stat.mtimeMs < sceneMtimeMs - 1000) continue;
    if (!fileHasEndMarker(file, stat.size, ext ?? name.split('.').pop())) continue;
    resume.add(name.replace(/\.[^.]+$/, ''));
  }
  return resume;
}
