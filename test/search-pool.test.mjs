import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  searchWithQuota,
  getSearchPoolStatus,
  providersConfigPath,
  quotaLedgerPath,
} from '../lib/search-pool.mjs';

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-search-pool-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeProviders(home, providers) {
  const file = providersConfigPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, providers }, null, 2), { mode: 0o600 });
}

test('未配置任何搜索源时静默降级返回空列表，不抛错', async t => {
  const home = tmpHome(t);
  const res = await searchWithQuota('AI agent news', { home, env: {} });
  assert.equal(res.ok, false);
  assert.equal(res.exhausted, true);
  assert.deepEqual(res.results, []);
});

test('Tavily 正常扣减本地月度配额，达到上限后自动平滑轮替到第二家', async t => {
  const home = tmpHome(t);
  const now = Date.parse('2026-11-28T10:00:00Z');
  writeProviders(home, [
    { id: 'tavily-1', type: 'tavily', apiKey: 'tvly-test', monthlyLimit: 1, priority: 1, enabled: true },
    { id: 'brave-1', type: 'brave', apiKey: 'brave-test', monthlyLimit: 5, priority: 2, enabled: true },
  ]);

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    if (String(url).includes('tavily.com')) {
      const body = JSON.parse(init.body);
      assert.equal(body.search_depth, 'basic');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [{ title: 'Tavily Hit', url: 'https://example.com/t1?utm_source=x', content: 'Summary 1', published_date: '2026-11-28' }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        web: { results: [{ title: 'Brave Hit', url: 'https://example.com/b1', description: 'Summary 2', page_age: '2026-11-27T08:00:00Z' }] },
      }),
    };
  };

  // 第 1 次走 tavily-1（上限 1 用完）
  const r1 = await searchWithQuota('AI release', { home, env: {}, fetchImpl, now });
  assert.equal(r1.ok, true);
  assert.equal(r1.provider, 'tavily-1');
  assert.equal(r1.results[0].url, 'https://example.com/t1');

  // 第 2 次自动跳过已满额的 tavily-1，无缝切到 brave-1
  const r2 = await searchWithQuota('AI release', { home, env: {}, fetchImpl, now: now + 1000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.provider, 'brave-1');
  assert.equal(r2.results[0].title, 'Brave Hit');
  assert.equal(r2.tried[0].reason, 'quota-exhausted');

  // 账本权限为 0600，且跨月自动清零重新启用 tavily-1
  const mode = fs.statSync(quotaLedgerPath(home)).mode & 0o777;
  assert.equal(mode, 0o600);
  const nextMonth = Date.parse('2026-12-01T00:05:00Z');
  const statusNextMonth = getSearchPoolStatus({ home, env: {}, now: nextMonth });
  assert.equal(statusNextMonth.providers[0].available, true);
  assert.equal(statusNextMonth.providers[0].remaining, 1);
});

test('上游返回 402/432 耗尽或 429 限流时，同一次调用内无缝轮替到下一家', async t => {
  const home = tmpHome(t);
  const now = Date.parse('2026-11-28T10:00:00Z');
  writeProviders(home, [
    { id: 'p-402', type: 'tavily', apiKey: 'k1', monthlyLimit: 1000, priority: 1 },
    { id: 'p-429', type: 'brave', apiKey: 'k2', monthlyLimit: 1000, priority: 2 },
    { id: 'p-ok', type: 'serper', apiKey: 'k3', monthlyLimit: 1000, priority: 3 },
  ]);

  const fetchImpl = async url => {
    if (String(url).includes('tavily.com')) return { ok: false, status: 432, text: async () => 'Monthly credit limit exceeded' };
    if (String(url).includes('brave.com')) return { ok: false, status: 429, text: async () => 'Too many requests' };
    return {
      ok: true,
      status: 200,
      json: async () => ({ news: [{ title: 'Serper Fallback', link: 'https://example.com/s1', snippet: 'Works', date: '2026-11-28', source: 'Reuters' }] }),
    };
  };

  // 单次调用内连跨 432 + 429，丝滑拿到第 3 家结果
  const res = await searchWithQuota('OpenCode release', { home, env: {}, fetchImpl, now });
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'p-ok');
  assert.equal(res.results[0].title, 'Serper Fallback');

  // 检查状态：p-402 本月已熔断，p-429 仅进入短暂冷却（15 分钟后恢复）
  const st1 = getSearchPoolStatus({ home, env: {}, now: now + 1000 });
  assert.equal(st1.providers[0].exhausted, true);
  assert.equal(st1.providers[1].exhausted, false);
  assert.equal(st1.providers[1].available, false);
  assert.ok(st1.providers[1].cooldownUntil > now);

  const st2 = getSearchPoolStatus({ home, env: {}, now: now + 20 * 60 * 1000 });
  assert.equal(st2.providers[0].exhausted, true);
  assert.equal(st2.providers[1].available, true);
});
