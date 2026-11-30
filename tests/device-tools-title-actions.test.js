/**
 * 功能点：Device Tools 顶部标题栏动作和页面内重复按钮移除。
 * 受影响对象：package.json 的命令图标和标题栏、Profiler/Logcat 深浅主题 SVG、RunningDeviceView 模板、build-panel.js 和 build-panel.css。
 * 复现路径：Node>=22，读取扩展清单和生产资源，按命令解析浅色和深色图标文件。
 * 测试范围：原生标题栏顺序、主题图标路径/尺寸/颜色及 Profiler 无背景、页面内旧动作和绑定样式。
 * 执行入口：node --test tests/device-tools-title-actions.test.js。
 * 预期结果：Profiler 位于 Logcat 左侧，两者均为 22px 单色透明 SVG，同一主题下颜色相同，旧动作仍只由标题栏承担。
 * 判据：菜单顺序、两套主题路径、SVG 尺寸、固定色、Profiler 两主题的路径一致性及旧入口检查全部通过。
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
  assert.deepEqual(profiler.icon, { light: 'media/profiler/profiler-light.svg', dark: 'media/profiler/profiler-dark.svg' });
  const logcat = manifest.contributes.commands.find(item => item.command === 'android-ide.showLogcat');
  assert.deepEqual(logcat.icon, { light: 'media/icons/logcat-light.svg', dark: 'media/icons/logcat-dark.svg' });
  const themeColors = { light: '#424242', dark: '#C5C5C5' };
  for (const [theme, color] of Object.entries(themeColors)) {
    const svg = read(logcat.icon[theme]);
    assert.match(svg, /<svg width="22" height="22" viewBox="0 0 22 22"/);
    assert.ok(svg.includes(color));
    assert.doesNotMatch(svg, /currentColor|transform=|scale\(/);
    const gauge = read(profiler.icon[theme]);
    assert.match(gauge, /<svg width="22" height="22" viewBox="0 0 22 22"/);
    assert.deepEqual([...gauge.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map(match => match[1]), [color]);
    assert.doesNotMatch(gauge, /<(?:rect|image)\b|#3871E1/i);
    assert.equal([...gauge.matchAll(/<path\b/g)].length, 2);
  }
  assert.equal(read(profiler.icon.light).split('<svg')[1].replace(themeColors.light, themeColors.dark), read(profiler.icon.dark).split('<svg')[1]);
  const panelIcon = read(manifest.contributes.viewsContainers.panel.find(item => item.id === 'androidLogcat').icon);
  assert.match(panelIcon, /<svg width="22" height="22" viewBox="0 0 22 22"/);
  assert.match(panelIcon, /currentColor/);
  assert.doesNotMatch(panelIcon, /transform=|scale\(/);

  const template = read('src/runningDevices.ts');
  for (const id of ['build-build', 'build-install', 'build-refresh', 'build-logcat', 'build-output']) {
    assert.equal(template.includes(`id="${id}"`), false, id);
  }
  const panel = read('media/build-panel.js');
  assert.doesNotMatch(panel, /get\(['"]build-(?:build|install|refresh|logcat|output)['"]\)/);
  const css = read('media/build-panel.css');
  assert.doesNotMatch(css, /\.build-actions|\.build-device-actions|#build-logcat/);
});
