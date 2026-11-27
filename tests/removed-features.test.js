const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

// 只读当前仓库的真实文件并保留缺失错误；输入相对路径，输出UTF-8内容，以下移除回归共用。
function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

// 用户移除Profiler后不得再次声明命令或专用直接依赖；npm test发现执行，结构缺失不能当作空列表通过。
test('removed Profiler has no manifest command or dedicated direct dependencies', () => {
  const manifest = JSON.parse(read('package.json'));
  assert.ok(Array.isArray(manifest.contributes.commands));
  assert.ok(manifest.contributes.commands.length > 0);
  assert.equal(manifest.contributes.commands.some(command => /profiler/i.test(command.command)), false);
  assert.ok(manifest.dependencies && typeof manifest.dependencies === 'object');
  for (const name of ['csv-parse', 'protobufjs']) {
    assert.equal(Object.hasOwn(manifest.dependencies, name), false, name + ' remains a direct dependency');
  }
});

// 核对宿主导入/路由与界面绑定均无旧入口，仍保留Logcat；node --test tests/removed-features.test.js可在纯Git基线运行。
test('removed Profiler has no extension or Device Tools entry wiring', () => {
  for (const relative of ['src/extension.ts', 'src/runningDevices.ts', 'media/build-panel.js']) {
    const source = read(relative);
    assert.doesNotMatch(source, /android-profiler|openProfiler|build-profiler/i, relative);
    assert.doesNotMatch(source, /case\s+['"]profiler['"]|type\s*:\s*['"]profiler['"]/i, relative);
  }
  assert.match(read('src/extension.ts'), /showLogcat/);
  assert.match(read('package.json'), /android-ide\.showLogcat/);
});

// 专用源/资源/测试/旧文档必须缺失；不检查或删除用户采集和历史.test-artifacts数据，文件系统错误直接失败。
test('removed Profiler source resources and dedicated tests stay absent', () => {
  for (const relative of ['src/android-profiler', 'media/android-profiler', 'docs/PROFILER-VALIDATION.md']) {
    assert.throws(() => fs.lstatSync(path.join(root, relative)), error => error.code === 'ENOENT', relative + ' must be absent');
  }
  const dedicated = fs.readdirSync(path.join(root, 'tests')).filter(name => /^profiler(?:[.-]).*\.test\.js$|^profiler\.test\.js$/i.test(name));
  assert.deepEqual(dedicated, []);
});

// 功能点：Device Tools 标题栏动作与构建选择卡片布局。
// 受影响对象：package.json 标题栏命令、RunningDeviceView 构建模板、Project/Variant 两个原生选择器及项目清理入口。
// 复现路径：读取当前清单和生产模板，核对标题栏顺序及构建卡片边界。
// 测试范围：Wi-Fi/Logcat/Refresh/More、页面内不重复标题栏动作、Project 位于 Variant 上方、Clean Project 位于 Project 行右侧且同属 build-surface。
// 执行入口：node --test tests/removed-features.test.js。
// 预期结果：页面不再保留 Build/Install/Refresh/Logcat/Output，两个选择器顺序和父容器唯一，Project 行只新增 Clean Project，运行按钮不重复。
// 判据：命令顺序、按钮集合和模板边界全部精确相等。
test('Device Tools title menu places Logcat between Wi-Fi and refresh', () => {
  const manifest = JSON.parse(read('package.json'));
  const menus = manifest.contributes.menus['view/title'];
  assert.deepEqual(menus.filter(menu => menu.command || menu.submenu).map(menu => [menu.command || menu.submenu, menu.group]), [
    ['android-ide.createAvd', 'navigation@1'],
    ['android-ide.pairDevice', 'navigation@2'],
    ['android-ide.showLogcat', 'navigation@3'],
    ['android-ide.refresh', 'navigation@4'],
    ['android-ide.more', 'navigation@5'],
  ]);
  const source = read('src/runningDevices.ts');
  const deviceStart = source.indexOf('<div class="build-device-row">');
  const deviceEnd = source.indexOf('<div class="build-status"', deviceStart);
  assert.ok(deviceStart >= 0 && deviceEnd > deviceStart, 'device row and status boundaries must exist');
  assert.doesNotMatch(source.slice(deviceStart, deviceEnd), /build-(?:build|install|refresh|logcat|output)/);
  assert.deepEqual([...source.slice(deviceStart, deviceEnd).matchAll(/<button id="([^"]+)"/g)].map(match => match[1]), ['build-mirror', 'build-explorer', 'build-processes']);
  const surfaceStart = source.indexOf('<div class="build-surface">');
  const projectLineStart = source.indexOf('<div class="build-project-line">', surfaceStart);
  const projectStart = source.indexOf('<div class="build-project-row">', projectLineStart);
  const targetStart = source.indexOf('<div class="build-target-row">', projectLineStart);
  const controlsStart = source.indexOf('<div class="build-debug-controls"', targetStart);
  const targetEnd = source.indexOf('<div class="build-device-row">', controlsStart);
  const statusStart = source.indexOf('<div class="build-status">', targetEnd);
  assert.ok(surfaceStart >= 0 && surfaceStart < projectLineStart && projectLineStart < projectStart && projectStart < targetStart && targetStart < controlsStart && controlsStart < targetEnd && targetEnd < statusStart, 'Project、Variant与执行按钮、设备选择、状态信息必须依次位于 build-surface');
  const projectButtons = [...source.slice(projectLineStart, targetStart).matchAll(/<button id="([^"]+)"/g)].map(match => match[1]);
  assert.equal(source.slice(projectStart, targetStart).includes('id="build-project"'), true);
  assert.deepEqual(projectButtons, ['build-clean-project']);
  assert.match(source.slice(projectLineStart, targetStart), /<div class="build-project-row">[\s\S]*?<\/div><button id="build-clean-project"/);
  assert.match(source.slice(projectLineStart, targetStart), /codicon-trashcan/);
  assert.doesNotMatch(source.slice(targetStart, controlsStart), /id="build-(debug-mode|target-build|run)"/);
  assert.ok(source.slice(targetStart, targetEnd).indexOf('id="build-target"') < source.slice(targetStart, targetEnd).indexOf('id="build-run"'));
  assert.deepEqual([...source.slice(controlsStart, targetEnd).matchAll(/<button id="([^"]+)"/g)].map(match => match[1]), ['build-run', 'build-debug-launch', 'build-debug-attach', 'build-stop']);
  const panel = read('media/build-panel.js');
  assert.doesNotMatch(panel, /get\(['"]build-(?:logcat|output)['"]\)/);
  assert.match(read('media/build-panel.css'), /grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
});
