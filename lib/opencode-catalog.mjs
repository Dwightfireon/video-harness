import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const CATALOGS = Object.freeze({
  'opencode-go': 'https://opencode.ai/inference/go/v1/models',
  opencode: 'https://opencode.ai/inference/v1/models',
});
const ttl = 12 * 60 * 60 * 1000;
const inFlight = new Map();
const fileFor = (home, provider) => path.join(home, '.config', 'video-harness', `${provider}-models-v2.json`);

/* 需要凭证的目录渠道。OpenDesign 的清单按账号返回，端点跟随用户在设置里填的地址，
 * 所以不能像 OpenCode 那样写死 URL，也不该在没配密钥时去请求。 */
export function catalogProviders() {
  return [...Object.keys(CATALOGS), 'opendesign'];
}

export function isCatalogProvider(provider) {
  return Object.hasOwn(CATALOGS, provider) || provider === 'opendesign';
}

/* 解析"该向哪里要目录"。返回 null 表示这不是目录渠道。
 * OpenDesign 缺地址时 url 为 null，由调用方给出明确原因，不猜端点。 */
export function catalogTarget(provider, { base = null } = {}) {
  if (provider === 'opendesign') {
    const root = typeof base === 'string' ? base.trim().replace(/\/+$/, '') : '';
    return { provider, url: root ? root + '/models' : null, needsKey: true };
  }
  const url = CATALOGS[provider];
  return url ? { provider, url, needsKey: false } : null;
}

export function readCatalog(home, provider) {
  try {
    const { at, models, keyFingerprint } = JSON.parse(fs.readFileSync(fileFor(home, provider), 'utf8'));
    if (Number.isFinite(at) && Array.isArray(models) && models.length) {
      return { at, models, stale: Date.now() - at >= ttl, keyFingerprint: typeof keyFingerprint === 'string' ? keyFingerprint : null };
    }
  } catch {}
  return { at: null, models: [], stale: false, keyFingerprint: null };
}

export function parseCatalog(doc) {
  const models = new Map();
  for (const m of Array.isArray(doc?.data) ? doc.data : []) {
    if (typeof m?.id !== 'string' || !/^[\w.][\w./-]{0,199}$/.test(m.id)) continue;
    // OpenCode 目录用 type 区分聊天与向量模型；OpenDesign 不返回 type，按聊天模型处理。
    if (typeof m.type === 'string' && m.type !== 'chat') continue;
    // OpenDesign 用 enabled 标记套餐/地区不可用的模型，列出来只会让人白选一次。
    if (m.enabled === false) continue;
    const cost = m.cost && typeof m.cost === 'object' ? m.cost.text : null;
    models.set(m.id, { id: m.id, free: cost?.input?.price === 0 && cost?.output?.price === 0 });
  }
  if (!models.size) throw new Error('官方目录没有返回可识别的聊天模型');
  return [...models.values()];
}

/* 刷新目录。成功返回 null；失败返回一句可直接展示的原因（不含响应正文，避免回显凭证）。
 * 失败不覆盖旧缓存：接口抖一下不该把现有模型清单清空。 */
export async function refreshCatalog(home, provider, { force = false, fetchImpl = globalThis.fetch, base = null, key = null, keyFingerprint = null } = {}) {
  const target = catalogTarget(provider, { base });
  if (!target) return '未知的模型目录渠道';
  if (!target.url) return '缺少接口地址，无法刷新模型';
  if (target.needsKey && !key) return '尚未配置该渠道的密钥，无法刷新模型';
  const cached = readCatalog(home, provider);
  // 目录跟着账号走：换了密钥就必须重取，否则会把上一把钥匙能用的模型摆给现在这个人。
  const sameKey = !target.needsKey || !cached.keyFingerprint || cached.keyFingerprint === keyFingerprint;
  if (!force && cached.at && !cached.stale && sameKey) return null;
  const file = fileFor(home, provider);
  if (!inFlight.has(file)) {
    const job = (async () => {
      try {
        const response = await fetchImpl(target.url, {
          signal: AbortSignal.timeout(6500), redirect: 'error',
          ...(target.needsKey ? { headers: { authorization: 'Bearer ' + key } } : {}),
        });
        if (!response.ok) {
          if ([401, 403].includes(response.status)) return `密钥无效或已撤销，无法读取模型目录（HTTP ${response.status}）`;
          return `官方目录 HTTP ${response.status}`;
        }
        const models = parseCatalog(await response.json());
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const temp = `${file}.${randomUUID()}.tmp`;
        try {
          fs.writeFileSync(temp, JSON.stringify({ at: Date.now(), models, keyFingerprint: target.needsKey ? keyFingerprint : null }), { flag: 'wx', mode: 0o600 });
          fs.renameSync(temp, file);
        } finally { try { fs.unlinkSync(temp); } catch {} }
        return null;
      } catch { return '无法更新官方模型目录'; }
    })().finally(() => inFlight.delete(file));
    inFlight.set(file, job);
  }
  return inFlight.get(file);
}
