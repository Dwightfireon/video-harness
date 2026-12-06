import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { launchBrowser } from '../lib/browser.mjs';
import { startServer } from '../lib/server.mjs';
import { CATALOGS } from '../lib/opencode-catalog.mjs';

const home = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-od-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/* OpenDesign 的目录按账号返回，接口形状也和 OpenCode 不同：没有 type，多了 enabled。
 * 这里锁住三件事：要带上当前密钥、要认得这种形状、认证失败不能把旧清单清空。 */
test('OpenDesign 带密钥刷新模型目录，认得无 type 的条目，401/403 不覆盖缓存', async t => {
  const h = home(t);
  fs.mkdirSync(path.join(h, '.config', 'video-harness'), { recursive: true });
  fs.writeFileSync(path.join(h, '.config', 'video-harness', 'providers.json'), JSON.stringify({
    preferredProvider: 'opendesign', models: { opendesign: 'deepseek-v4.1-flash' },
    keys: { opendesign: 'sk-od-fixture' }, keyHints: {},
  }));

  const calls = [];
  let status = 200;
  const server = startServer(null, 0, { root: h, home: h, publish: {}, modelCatalogFetch: async (url, options) => {
    calls.push({ url, auth: options?.headers?.authorization });
    if (status !== 200) return new Response('{"error":{"code":"forbidden_api_key"}}', { status });
    const model = (id, extra = {}) => ({ id, object: 'model', enabled: true, ...extra });
    return Response.json({ data: [
      model('deepseek-v4.1-flash'),
      model('glm-5.3-flash'),
      model('retired-model', { enabled: false }),
      model('embed-only', { type: 'embedding' }),
    ] });
  } });
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async suffix => (await fetch(`${base}/_api/providers${suffix}`)).json();

  // OpenDesign 没刷新过也要能看到按钮：catalog 为 null 时页面不渲染它。
  const page = await (await launchBrowser(chromium)).newPage();
  t.after(() => page.context().browser()?.close());
  await page.goto(`${base}/settings`);
  await page.locator('[data-model="opendesign"] option[value="deepseek-v4.1-flash"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('[data-refresh-models]').count() >= 1, true, '刷新按钮应出现在 OpenDesign 卡片上');

  const refreshed = await api('?models=refresh');
  assert.equal(refreshed.catalogErrors.opendesign, null);
  const odCalls = calls.filter(c => c.url.endsWith('/models') && c.auth);
  assert.ok(odCalls.length >= 1, 'OpenDesign 目录请求要带 authorization');
  assert.deepEqual([...new Set(odCalls.map(c => c.auth))], ['Bearer sk-od-fixture'], '每次目录请求都用当前生效的密钥');
  assert.ok(calls.some(c => Object.values(CATALOGS).includes(c.url)), 'OpenCode 两家仍走无凭证的官方地址');

  const od = refreshed.providers.find(p => p.name === 'opendesign');
  assert.ok(od.catalog?.at, '应写入目录缓存');
  assert.deepEqual(od.models.sort(), ['deepseek-v4.1-flash', 'glm-5.3-flash'], '禁用的和向量模型不列出');
  await page.locator('[data-refresh-models]').first().click();
  assert.match(await page.locator('[data-model="opendesign"]').textContent(), /deepseek-v4\.1-flash/);

  status = 403;
  const failed = await api('?models=refresh');
  assert.match(failed.catalogErrors.opendesign, /密钥无效或已撤销/);
  assert.deepEqual(failed.providers.find(p => p.name === 'opendesign').models.sort(),
    ['deepseek-v4.1-flash', 'glm-5.3-flash'], '刷新失败要保留上一份可用清单');
});

test('OpenDesign 没配密钥时不请求目录，也不显示成"刷新失败"', async t => {
  const h = home(t);
  const calls = [];
  const server = startServer(null, 0, { root: h, home: h, publish: {}, modelCatalogFetch: async url => {
    calls.push(url); return Response.json({ data: [{ id: 'x' }] });
  } });
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const list = await (await fetch(`${base}/_api/providers?models=refresh`)).json();
  assert.match(list.catalogErrors.opendesign, /尚未配置该渠道的密钥/);
  assert.equal(calls.some(u => u.includes('open-design')), false);
});

test('换了密钥后旧目录被标成不属于当前账号，当前模型不再算作"仍在目录里"', async t => {
  const h = home(t);
  fs.mkdirSync(path.join(h, '.config', 'video-harness'), { recursive: true });
  const models = [{ id: 'a-model', free: false }, { id: 'b-model', free: false }];
  fs.writeFileSync(path.join(h, '.config', 'video-harness', 'opendesign-models-v2.json'),
    JSON.stringify({ at: Date.now(), models, keyFingerprint: 'deadbeef' }));
  fs.writeFileSync(path.join(h, '.config', 'video-harness', 'providers.json'), JSON.stringify({
    preferredProvider: 'opendesign', models: { opendesign: 'a-model' }, keys: { opendesign: 'sk-new-key' },
  }));
  const { listProviders } = await import('../lib/provider-settings.mjs');
  const od = listProviders(h).find(p => p.name === 'opendesign');
  assert.equal(od.catalog.reason, 'key-changed');
  assert.equal(od.catalog.stale, true);
  assert.equal(od.catalog.currentMissing, false, '换了钥匙时先提示刷新，不要把人引去改模型');
});
