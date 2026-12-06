import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { settleTimes, runVisualFastGuard, hardVisualFindings, report } from '../lib/visual-fast-guard.mjs';
import { LAYOUT_RUNTIME } from '../lib/layout-runtime.mjs';

test('settleTimes：每场只取 1 个停稳点，长场取 end-0.8s，短场取中点', () => {
  const times = settleTimes([[0, 10], [10, 11], [11, 20.5]]);
  assert.equal(times.length, 3);
  assert.deepEqual(times[0], { scene: 1, t: 9.2 });
  assert.deepEqual(times[1], { scene: 2, t: 10.5 });
  assert.deepEqual(times[2], { scene: 3, t: 19.7 });
});

test('runVisualFastGuard：缺 scene.html 时安全返回失败而不抛异常', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-fast-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const res = await runVisualFastGuard(dir);
  assert.equal(res.ok, false);
  assert.equal(res.sampled, 0);
  assert.match(report(res), /scene\.html/);
});

test('hardVisualFindings：仅保留几何硬伤，过滤纯空场占位', () => {
  const list = hardVisualFindings({
    findings: [
      { kind: 'empty-scene', scene: 1, msg: '空场' },
      { kind: 'text-overlap', scene: 2, msg: '文字重叠' },
      { kind: 'out-of-canvas', scene: 3, msg: '越界' },
    ],
  });
  assert.deepEqual(list.map(f => f.kind), ['text-overlap', 'out-of-canvas']);
});

test('content-first 默认链路：文字折行盖住下方正文时 build 告警、render 阻断，改用 VH_LAYOUT.flow 后通过', { timeout: 60000 }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-fast-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.resolve('vh.mjs');
  const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const makeHtml = bodyCode => `<!doctype html><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#16211A;color:#fff;font-family:"PingFang SC",sans-serif}
    .scene{position:absolute;inset:0;display:none}
    .t-display{font-family:"Songti SC","STSong",serif;font-size:112px;line-height:1.1}
    .t-body{font-size:26px;line-height:1.55}
    #subbox{position:absolute;left:200px;top:920px;width:1520px;font:36px sans-serif;color:#fff}
  </style><div class="scene" id="s1"></div><div id="subbox"></div><script>
    window.W=1920;window.H=1080;const ORIENT='landscape';const DURATION=4;
    const SUBS=${JSON.stringify([{ s: .2, e: 3.8, t: '服务提供能力，资源是被访问的内容。' }])};
    ${LAYOUT_RUNTIME}
    const scenes=[];
    function addScene(a,b,fn){const el=document.getElementById('s1');el.style.display='block';const api=fn(el);scenes.push({a,b,el,api});}
    addScene(0, 4, ${bodyCode});
    window.renderAt=t=>{scenes.forEach(s=>{s.el.style.display=(t>=s.a&&t<s.b)?'block':'none';s.api?.render?.(t-s.a);});document.getElementById('subbox').textContent=t>=.2&&t<3.8?SUBS[0].t:'';};
    window.renderAt(0);
  </script>`;
  const overlappingBody = `root => {
    const t = document.createElement('div'); t.className = 't-display'; t.textContent = '信息→数据→链路→节点→网络';
    t.style.cssText = 'position:absolute;left:307px;top:389px;width:1306px;height:140px;text-align:center';
    const sub = document.createElement('div'); sub.className = 't-body'; sub.textContent = '服务提供能力，资源是被访问的内容。';
    sub.style.cssText = 'position:absolute;left:403px;top:605px;width:1114px;height:86px;text-align:center';
    root.append(t, sub);
    return { render(){} };
  }`;
  const fixedFlowBody = `root => {
    const flow = VH_LAYOUT.flow(root, { x: 307, y: 340, w: 1306, bottom: 860, gap: 36, id: 's1-stack' });
    const t = document.createElement('div'); t.className = 't-display'; t.textContent = '信息→数据→链路→节点→网络';
    t.style.textAlign = 'center';
    const sub = document.createElement('div'); sub.className = 't-body'; sub.textContent = '服务提供能力，资源是被访问的内容。';
    sub.style.textAlign = 'center';
    flow.add(t, { id: 'title' }); flow.add(sub, { id: 'sub' });
    return { render(){} };
  }`;
  const timing = {
    schemaVersion: 1,
    textHash: digest(['服务提供能力，资源是被访问的内容。']),
    groupsHash: digest([['服务提供能力，资源是被访问的内容。']]),
    measurement: { voice: 'test', speed: 1 },
    scenes: [[0, 4]], dur: 4,
    subs: [{ s: .2, e: 3.8, t: '服务提供能力，资源是被访问的内容。' }],
  };
  const writeProject = bodyCode => {
    fs.writeFileSync(path.join(dir, 'PROJECT.json'), '{}');
    fs.writeFileSync(path.join(dir, '脚本.md'), '主体：网络\n\n## S1 · 串起来\n1. 服务提供能力，资源是被访问的内容。\n');
    fs.writeFileSync(path.join(dir, 'scenes.src.js'), bodyCode);
    fs.writeFileSync(path.join(dir, 'engine.tpl.html'), "const ORIENT = 'landscape';");
    fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify(timing));
    fs.writeFileSync(path.join(dir, 'timeline.mjs'), 'export const scriptGroups=()=>[["服务提供能力，资源是被访问的内容。"]];export const validateTiming=data=>({subs:data.subs,total:data.dur});');
    fs.writeFileSync(path.join(dir, 'gen.mjs'), `import fs from 'node:fs';fs.writeFileSync('scene.html',${JSON.stringify(makeHtml(bodyCode))});`);
    fs.writeFileSync(path.join(dir, 'render.mjs'), 'import fs from "node:fs";fs.writeFileSync("renderer-started","yes");process.exit(23);');
  };

  // 1) 修复前（固定 y 碰撞）：build 告警，render 直接在启动渲染器前阻断
  writeProject(overlappingBody);
  const badBuild = spawnSync(process.execPath, [cli, 'build', '--dir', dir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(badBuild.status, 0, badBuild.stdout + badBuild.stderr);
  assert.match(badBuild.stdout, /停稳帧硬伤快检发现 1 处/);
  assert.match(badBuild.stdout, /信息→数据→链路→节点→网络.*服务提供能力/);

  const badRender = spawnSync(process.execPath, [cli, 'render', '--dir', dir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(badRender.status, 1, badRender.stdout + badRender.stderr);
  assert.match(badRender.stdout + badRender.stderr, /停稳帧硬伤快检未通过，已阻止渲染/);
  assert.equal(fs.existsSync(path.join(dir, 'renderer-started')), false, '重叠未修时不得启动 render.mjs');

  // 显式豁免 --allow-layout-issues 仍可按需放行
  const waived = spawnSync(process.execPath, [cli, 'render', '--dir', dir, '--allow-layout-issues'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(waived.status, 23, waived.stdout + waived.stderr);
  assert.match(waived.stdout, /已按 --allow-layout-issues 放行 1 处停稳帧版式硬伤/);
  fs.unlinkSync(path.join(dir, 'renderer-started'));

  // 2) 修复后（改用 VH_LAYOUT.flow，同一大标题仍折 2 行）：build 无告警、render 正常放行
  writeProject(fixedFlowBody);
  const okBuild = spawnSync(process.execPath, [cli, 'build', '--dir', dir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(okBuild.status, 0, okBuild.stdout + okBuild.stderr);
  assert.doesNotMatch(okBuild.stdout, /停稳帧硬伤快检发现/);

  const okRender = spawnSync(process.execPath, [cli, 'render', '--dir', dir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(okRender.status, 23, okRender.stdout + okRender.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'renderer-started')), true);
});
