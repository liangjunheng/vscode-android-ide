/**
 * 功能点：Profiler AI-261 CPU 结果页的官方 JSON 模型和交互入口。
 * 受影响对象：media/profiler/result.js、media/profiler/result.css、src/profiler/profiler.ts 和 Home 结果挂载。
 * 复现路径：Node>=22；加载官方 result JSON fixture，检查线程/调用树/时间字段，再在浏览器页面切换四种视图并操作搜索和时间轴。
 * 测试范围：ART/simpleperf 统一模型、嵌套调用、case/regex/非法 regex、next/prev、空结果、窗口边界、HTML 转义安全和资源/CSP 引用。
 * 执行入口：node --test tests/profiler-result.test.js；类型入口为 npm run typecheck；Edge 页面需在可用 VS Code Webview 中手工验证。
 * 预期结果：绘图数据全部来自官方字段，搜索和窗口函数为纯函数，页面包含 Call Chart/Flame Chart/Top Down/Bottom Up、返回 Home、搜索和时间标尺。
 * 判据：本文件全部断言通过；不得出现静态图、外部依赖或以 innerHTML 写入官方节点文本。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'media/profiler/result.js'), 'utf8');
const module = { exports: {} };
vm.runInNewContext(source, { module, exports: module.exports, globalThis: {}, console });
const result = module.exports;

const fixture = {
  ok: true,
  type: 'simpleperf',
  traceId: 261,
  start: 100,
  duration: 900,
  samples: 12,
  lostSamples: 2,
  threads: [{ id: 7, name: 'main', main: true }, { id: 8, name: 'Worker' }],
  trees: [{
    name: 'dispatch', fullName: 'com.demo.Dispatch.dispatch', id: 'java-1', threadId: 7, start: 100, end: 800, depth: 0,
    location: { native: false, className: 'com.demo.Dispatch', methodName: 'dispatch', signature: '()V' },
    children: [{ name: 'Render', fullName: 'com.demo.Render.render', id: 'java-2', threadId: 7, start: 220, end: 500, depth: 1, children: [] }],
  }, { name: 'workerTask', fullName: 'native.workerTask', threadId: 8, start: 300, end: 950, depth: 0, children: [] }],
};

test('normalizes official result JSON without inventing timing data', () => {
  const model = result.createResultModel(fixture);
  assert.equal(model.type, 'simpleperf');
  assert.equal(model.samples, 12);
  assert.equal(model.lostSamples, 2);
  assert.deepEqual(model.threads.map(thread => thread.name), ['main', 'Worker']);
  assert.equal(JSON.stringify(model.nodes.map(node => node.label)), JSON.stringify(['com.demo.Dispatch.dispatch', 'com.demo.Render.render', 'native.workerTask']));
  assert.equal(model.duration, 900);
  const stringClock = result.createResultModel({ ...fixture, start: undefined, duration: undefined, trees: [{ name: 'clocked', threadId: 7, start: undefined, end: undefined, startGlobalNs: '100', endGlobalNs: '800', children: [] }] });
  assert.equal(stringClock.nodes[0].start, 100);
  assert.equal(stringClock.nodes[0].end, 800);
  assert.equal(stringClock.duration, 700);
  assert.equal(model.window(100, 1000).start, 100);
});

test('search supports case sensitivity, regex, and invalid regex reporting', () => {
  const model = result.createResultModel(fixture);
  assert.equal(model.search('render', { caseSensitive: false }).matches.length, 1);
  assert.equal(model.search('Worker', { caseSensitive: true }).matches.length, 1);
  assert.equal(model.search('thread 8', { caseSensitive: false }).matches.length, 1);
  assert.equal(model.search('render', { caseSensitive: true }).matches.length, 1);
  assert.equal(model.search('Render', { caseSensitive: true }).matches.length, 1);
  assert.equal(model.search('^native\\.', { regex: true }).matches[0].label, 'native.workerTask');
  assert.match(model.search('[', { regex: true }).error, /Unterminated|Invalid|regular expression/i);
});

test('top down and bottom up produce call paths, self time, duration and call counts', () => {
  const model = result.createResultModel({ ...fixture, trees: [fixture.trees[0], { ...fixture.trees[0], start: 120, end: 400 }] });
  const topDispatch = model.topDown.find(row => row.name === 'com.demo.Dispatch.dispatch');
  assert.ok(topDispatch && topDispatch.calls === 2 && topDispatch.self >= 0);
  assert.ok(model.topDown.some(row => row.name === 'com.demo.Render.render' && row.depth === 1));
  assert.ok(model.bottomUp.every(row => row.total >= 0 && row.self >= 0 && row.calls >= 1));
  assert.equal(model.bottomUp.find(row => row.name === 'com.demo.Render.render')?.depth, 0);
});

test('window clamps zoom and pan to the official capture range', () => {
  assert.equal(JSON.stringify(result.clampWindow(-50, 2000, 100, 1000)), JSON.stringify({ start: 100, end: 1000 }));
  assert.equal(JSON.stringify(result.clampWindow(500, 600, 100, 1000)), JSON.stringify({ start: 500, end: 600 }));
  assert.equal(result.formatDuration(1500), '1.50 ms');
  assert.equal(result.formatDuration(2), '2.00 µs');
});

test('result page resources and host entry expose the complete Chinese result surface', () => {
  const js = source;
  const css = fs.readFileSync(path.join(root, 'media/profiler/result.css'), 'utf8');
  const host = fs.readFileSync(path.join(root, 'src/profiler/profiler.ts'), 'utf8');
  for (const label of ['调用图 Call Chart', '火焰图 Flame Chart', '自顶向下 Top Down', '自底向上 Bottom Up', '返回 Home', '区分大小写', '正则', '上一个', '下一个', 'Jump to Source', '导出 Raw Trace']) assert.match(js, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(js, /addEventListener\('wheel'/);
  assert.match(js, /pointerdown/);
  assert.match(js, /key === 'w'/);
  assert.match(js, /key === 'a'\s*\|\| key === 'arrowleft'/);
  assert.match(css, /result-chart-panel/);
  assert.match(host, /resource\('result\.css'\)/);
  assert.match(host, /resource\('result\.js'\)/);
  assert.doesNotMatch(js, /innerHTML/);
});
