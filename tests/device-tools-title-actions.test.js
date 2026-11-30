/**
 * 功能点：Device Tools 顶部标题栏动作和页面内重复按钮移除。
 * 受影响对象：package.json view/title、RunningDeviceView 模板、build-panel.js 和 build-panel.css。
 * 复现路径：Node>=22，读取扩展清单与生产源码，不启动 VS Code 或设备。
 * 测试范围：Create/Wi-Fi/Profiler/Logcat/Refresh/More 顺序、Profiler 入口图标、Logcat 22px 深浅主题图标、页面内 Build/Install/Refresh/Logcat/Output 缺失及无残留绑定样式。
 * 执行入口：node --test tests/device-tools-title-actions.test.js。
 * 预期结果：顶部原生标题栏按 Profiler/Logcat/Refresh 顺序工作，Profiler 命令加载官方图标，设备选择框下方不再产生五个旧按钮。
 * 判据：菜单顺序精确相等，两套图标路径、22px 实际坐标、尺寸及固定色满足约束，生产模板、脚本和 CSS 均不包含旧入口。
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
  const logcat = manifest.contributes.commands.find(item => item.command === 'android-ide.showLogcat');
  assert.deepEqual(logcat.icon, { light: 'media/icons/logcat-light.svg', dark: 'media/icons/logcat-dark.svg' });
  const themeColors = { light: '#424242', dark: '#C5C5C5' };
  for (const theme of ['light', 'dark']) {
    const svg = read(logcat.icon[theme]);
    assert.match(svg, /<svg width="22" height="22" viewBox="0 0 22 22"/);
    assert.ok(svg.includes(themeColors[theme]));
    assert.doesNotMatch(svg, /currentColor|transform=|scale\(/);
  }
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
