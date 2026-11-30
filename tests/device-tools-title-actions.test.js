/**
 * 功能点：Device Tools 顶部标题栏动作和页面内重复按钮移除。
 * 受影响对象：package.json 的命令图标和标题栏、Profiler/Logcat 深浅主题 SVG、RunningDeviceView 模板、build-panel.js 和 build-panel.css。
 * 复现路径：Node>=22，读取扩展清单和生产资源，按命令解析浅色和深色图标文件。
 * 测试范围：原生标题栏顺序、主题图标路径与颜色、Logcat 正方形画布与 1px 描边、Profiler 正方形画布与左右贴边、页面内旧动作和绑定样式。
 * 执行入口：node --test tests/device-tools-title-actions.test.js。
 * 预期结果：Profiler 位于 Logcat 左侧，两者同一主题颜色相同；Profiler 为 22px 正方形、左右贴边、无缩放变换；旧动作只由标题栏承担。
 * 判据：菜单顺序、主题路径、Profiler 仪表外轮廓触及 x=0/22、两主题几何一致、Logcat 画布及描边、旧入口检查均通过。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('Device Tools keeps Profiler, Logcat and refresh in the native title bar only', () => {
  const manifest = JSON.parse(read('package.json'));
  const title = manifest.contributes.menus['view/title'];
  assert.deepEqual(title.map(item => [item.command || item.submenu, item.group]), [
    ['android-ide.createAvd', 'navigation@1'],
    ['android-ide.pairDevice', 'navigation@2'],
    ['android-ide.showProfiler', 'navigation@3'],
    ['android-ide.showLogcat', 'navigation@4'],
    ['android-ide.refresh', 'navigation@5'],
    ['android-ide.more', 'navigation@6'],
  ]);
  const profiler = manifest.contributes.commands.find(item => item.command === 'android-ide.showProfiler');
  assert.deepEqual(profiler.icon, { light: 'media/icons/profiler-light.svg', dark: 'media/icons/profiler-dark.svg' });
  const logcat = manifest.contributes.commands.find(item => item.command === 'android-ide.showLogcat');
  assert.deepEqual(logcat.icon, { light: 'media/icons/logcat-light.svg', dark: 'media/icons/logcat-dark.svg' });
  const themeColors = { light: '#424242', dark: '#C5C5C5' };
  for (const [theme, color] of Object.entries(themeColors)) {
    const svg = read(logcat.icon[theme]);
    assert.match(svg, /<svg width="22" height="22" viewBox="1\.5625 1\.5625 18\.875 18\.875"/);
    assert.deepEqual([...svg.matchAll(/stroke-width="([^"]+)"/g)].map(match => match[1]), ['1', '1']);
    assert.ok(svg.includes(color));
    assert.doesNotMatch(svg, /currentColor|preserveAspectRatio=|transform=|scale\(/);
    const gauge = read(profiler.icon[theme]);
    assert.match(gauge, /<svg width="22" height="22" viewBox="0 0 22 22"/);
    assert.deepEqual([...gauge.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map(match => match[1]), [color]);
    assert.doesNotMatch(gauge, /transform=|preserveAspectRatio=|scale\(|<(?:rect|image)\b|#3871E1/i);
    const paths = [...gauge.matchAll(/<path d="([^"]+)"/g)].map(match => match[1]);
    assert.equal(paths.length, 2);
    assert.match(paths[1], /ZM0 ([\d.]+)C[^A-Z]+C[^A-Z]+ 22 \1C/);
  }
  assert.equal(read(profiler.icon.light).split('<svg')[1].replace(themeColors.light, themeColors.dark), read(profiler.icon.dark).split('<svg')[1]);
  assert.equal(manifest.contributes.viewsContainers.panel.find(item => item.id === 'androidLogcat').icon, logcat.icon.light);

  const template = read('src/runningDevices.ts');
  for (const id of ['build-build', 'build-install', 'build-refresh', 'build-logcat', 'build-output']) {
    assert.equal(template.includes(`id="${id}"`), false, id);
  }
  const panel = read('media/build-panel.js');
  assert.doesNotMatch(panel, /get\(['"]build-(?:build|install|refresh|logcat|output)['"]\)/);
  const css = read('media/build-panel.css');
  assert.doesNotMatch(css, /\.build-actions|\.build-device-actions|#build-logcat/);
});
