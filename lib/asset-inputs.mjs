/* Read-only asset fingerprints. No author-code execution, network, dependencies,
 * timestamp cache, or writes. Every call costs O(all assets bytes + source bytes);
 * large media are hashed synchronously in bounded chunks, not decoded as UTF-8.
 *
 * Coverage note: all regular files beneath assets/ (including unused/hidden files)
 * plus common, whitespace-free resource literals in the three root sources below.
 * Literals in comments or ordinary strings can conservatively be false positives.
 * This is NOT a JS/CSS/HTML interpreter: dynamically constructed/escaped paths,
 * whitespace-containing paths, srcset, external stylesheets and transitive resource
 * dependencies outside assets/ are not proven covered. Keep such inputs in assets/.
 * Source files themselves belong to the caller's separate source fingerprint.
 * As with other filesystem observations this is not an atomic snapshot against
 * concurrent directory replacement; stable symlinks at any project-local component
 * are rejected and file opens also use O_NOFOLLOW. Never read symlink targets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

const SOURCES = ['engine.tpl.html', 'scenes.src.js', 'scene.html'];
const RESOURCE = /\.(?:svg|png|jpe?g|webp|gif|mp4|webm|mov|mp3|m4a|wav|woff2?|ttf|otf)$/i;
const CHUNK_SIZE = 64 * 1024;
const MAX_LITERAL = 8192;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const slash = value => value.split(path.sep).join('/');
const outside = value => value === '..' || value.startsWith('../') || path.isAbsolute(value);
const failure = (kind, file, code) => `${kind}: ${file}${code ? ` (${code})` : ''}`;

const QUOTED_LITERAL_RE = /(["'`])((?:\\\/|[^\s"'`<>{}()[\]\\\x00-\x1f]){1,8192})(?:\\)?\1/g;
const URL_LITERAL_RE = /\burl\(\s*(?:"([^"\r\n]{1,8192})"|'([^'\r\n]{1,8192})'|([^\s)'"\r\n]{1,8192}))\s*\)/gi;
const ATTR_LITERAL_RE = /\b(?:src|poster|href)\s*=\s*([^\s"'`=<>]{1,8192})/gi;

function blankText(s) {
  return !s.includes('\n') && !s.includes('\r') ? ' '.repeat(s.length) : s.replace(/[^\r\n]+/g, run => ' '.repeat(run.length));
}

function stripJsComments(s) {
  const len = s.length, chunks = [];
  let i = 0, copied = 0;
  while (i < len) {
    const c = s.charCodeAt(i);
    if (c === 47) { // '/'
      const next = i + 1 < len ? s.charCodeAt(i + 1) : -1;
      if (next === 47) {
        const nl = s.indexOf('\n', i + 2);
        const stop = nl < 0 ? len : nl;
        chunks.push(s.slice(copied, i), ' '.repeat(stop - i));
        copied = i = stop;
        continue;
      }
      if (next === 42) {
        const end = s.indexOf('*/', i + 2);
        const stop = end < 0 ? len : end + 2;
        chunks.push(s.slice(copied, i), blankText(s.slice(i, stop)));
        copied = i = stop;
        continue;
      }
    } else if (c === 34 || c === 39 || c === 96) {
      i++;
      while (i < len) {
        const ch = s.charCodeAt(i);
        if (ch === 92) { i += 2; continue; }
        i++;
        if (ch === c) break;
      }
      continue;
    }
    i++;
  }
  if (!chunks.length) return s;
  chunks.push(s.slice(copied));
  return chunks.join('');
}

/* Comments may contain usage examples such as `videoEl(root,'assets/demo.mp4')`.
 * They are documentation, not loaded resources. Blank them while preserving
 * offsets/newlines. This is region-aware rather than a JS parser: running a JS
 * quote state machine over HTML prose would swallow real attributes after an
 * apostrophe (and silently stop detecting missing assets). */
function withoutComments(file, text) {
  if (file === 'scenes.src.js') return stripJsComments(text);
  if (file === 'engine.tpl.html') return stripJsComments(text.includes('<!--') ? text.replace(/<!--[\s\S]*?-->/g, blankText) : text);
  if (file !== 'scene.html') return text;
  let out = text.includes('<!--') ? text.replace(/<!--[\s\S]*?-->/g, blankText) : text;
  if (/<script/i.test(out)) {
    out = out.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi, (_m, open, body, close) => open + stripJsComments(body) + close);
  }
  if (/<style/i.test(out)) {
    out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_m, open, body, close) =>
      open + (body.includes('/*') ? body.replace(/\/\*[\s\S]*?\*\//g, blankText) : body) + close);
  }
  return out;
}

// Search only bounded path-shaped literals, rather than pairing every quote in
// this JS/HTML/CSS mixture. An apostrophe in prose must not hide the next literal.
function scanSourceText(text, accept) {
  let match;
  QUOTED_LITERAL_RE.lastIndex = 0;
  while ((match = QUOTED_LITERAL_RE.exec(text)) !== null) {
    // Simple escaped slashes/HTML quotes are supported, never JS evaluation.
    const raw = match[2];
    if (raw.includes('.')) accept(raw.includes('\\/') ? raw.replace(/\\\//g, '/') : raw);
  }
  if (/url\(/i.test(text)) {
    URL_LITERAL_RE.lastIndex = 0;
    while ((match = URL_LITERAL_RE.exec(text)) !== null) {
      accept(match[1] ?? match[2] ?? match[3]);
    }
  }
  if (text.includes('=')) {
    ATTR_LITERAL_RE.lastIndex = 0;
    while ((match = ATTR_LITERAL_RE.exec(text)) !== null) accept(match[1]);
  }
}

/**
 * Deterministic asset identity: { signature, files: [{ file, sha256, size }], issues }.
 * Paths and issue statuses, never mtime/absolute project location, define identity.
 * Missing assets/ and absent optional source files are normal empty inputs; missing
 * referenced files, unreadable paths, non-files and symlinks are explicit issues.
 * See the coverage note above: a signature cannot prove dynamic-path coverage.
 */
export function assetInputs(project) {
  const files = [], issues = new Set(), references = new Set();
  const result = () => {
    files.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    const sortedIssues = [...issues].sort();
    return { signature: sha256(JSON.stringify({ version: 1, files, issues: sortedIssues })), files, issues: sortedIssues };
  };
  let root;
  try {
    const info = fs.lstatSync(path.resolve(project));
    if (info.isSymbolicLink()) { issues.add(failure('symlink', '.')); return result(); }
    if (!info.isDirectory()) { issues.add(failure('not-directory', '.')); return result(); }
    // Resolve the explicitly supplied root once (e.g. macOS /var -> /private/var).
    root = fs.realpathSync(project);
  } catch (error) { issues.add(failure('unreadable', '.', error.code || 'UNKNOWN')); return result(); }

  function inspect(file, optional = false) {
    if (outside(file)) { issues.add(failure('outside-project', file)); return null; }
    let info;
    const parts = file.split('/');
    for (let i = 0; i < parts.length; i++) {
      const component = parts.slice(0, i + 1).join('/');
      try { info = fs.lstatSync(path.join(root, component)); }
      catch (error) {
        if (!(optional && error.code === 'ENOENT')) issues.add(failure(error.code === 'ENOENT' ? 'missing' : 'unreadable', file, error.code));
        return null;
      }
      if (info.isSymbolicLink()) { issues.add(failure('symlink', component)); return null; }
      if (i < parts.length - 1 && !info.isDirectory()) { issues.add(failure('not-directory', component)); return null; }
    }
    return info;
  }

  function readChunks(file, info, consume) {
    let fd;
    try {
      fd = fs.openSync(path.join(root, file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
        issues.add(failure('changed-or-not-file', file)); return null;
      }
      // Source callers only scan the decoded text; their own source
      // fingerprint is separate. Hash every byte of actual assets here.
      const hash = consume ? null : createHash('sha256'), buffer = Buffer.allocUnsafe(CHUNK_SIZE);
      let size = 0, n;
      while ((n = fs.readSync(fd, buffer, 0, buffer.length, null))) {
        const bytes = buffer.subarray(0, n);
        hash?.update(bytes); size += n;
        consume?.(bytes);
      }
      const after = fs.fstatSync(fd);
      // Timestamps only detect a concurrent edit, never stand in for byte identity.
      if (after.size !== size || opened.size !== size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
        issues.add(failure('changed-during-read', file)); return null;
      }
      return hash && { file, sha256: hash.digest('hex'), size };
    } catch (error) { issues.add(failure(error.code === 'ELOOP' ? 'symlink' : 'unreadable', file, error.code || 'UNKNOWN')); return null; }
    finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); }
        catch (error) { issues.add(failure('unreadable', file, error.code || 'UNKNOWN')); }
      }
    }
  }

  function accept(raw) {
    let value = raw.trim();
    // Do not fetch, inspect, or even stat network URLs, embedded bytes or anchors.
    if (!value || value.startsWith('#') || value.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(value)) return;
    value = value.split(/[?#]/, 1)[0];
    if (!RESOURCE.test(value) || /[\s<>"'`{}()[\]\\\x00-\x1f]/.test(value)) return;
    if (!path.posix.basename(value).replace(RESOURCE, '')) return;
    try { value = decodeURIComponent(value); }
    catch { issues.add(failure('invalid-path', value)); return; }
    if (/[\x00-\x1f\\]/.test(value)) { issues.add(failure('invalid-path', value.replace(/[\x00-\x1f]/g, '?'))); return; }
    // Normalizing before touching the filesystem catches ../ and encoded escapes.
    const file = slash(path.relative(root, path.resolve(root, value)));
    if (outside(file)) { issues.add(failure('outside-project', file)); return; }
    if (file) references.add(file);
  }

  for (const source of SOURCES) {
    const info = inspect(source, true);
    if (!info) continue;
    if (!info.isFile()) { issues.add(failure('not-file', source)); continue; }
    const decoder = new StringDecoder('utf8'), parts = [];
    readChunks(source, info, bytes => parts.push(decoder.write(bytes)));
    parts.push(decoder.end());
    // Mask comments only after a bounded chunked read; offsets/newlines stay intact.
    const text = withoutComments(source, parts.join(''));
    scanSourceText(text, accept);
  }

  const pending = ['assets'], visited = new Set();
  while (pending.length) {
    const file = pending.pop();
    const info = inspect(file, file === 'assets');
    if (!info) continue;
    if (info.isDirectory()) {
      try {
        for (const name of fs.readdirSync(path.join(root, file)).sort()) pending.push(`${file}/${name}`);
      } catch (error) { issues.add(failure('unreadable', file, error.code || 'UNKNOWN')); }
    } else if (info.isFile()) {
      visited.add(file);
      const fingerprint = readChunks(file, info);
      if (fingerprint) files.push(fingerprint);
    } else issues.add(failure('not-file', file));
  }
  for (const file of [...references].sort()) {
    if (visited.has(file)) continue;
    const info = inspect(file);
    if (!info) continue;
    if (!info.isFile()) { issues.add(failure('not-file', file)); continue; }
    const fingerprint = readChunks(file, info);
    if (fingerprint) files.push(fingerprint);
  }
  return result();
}
