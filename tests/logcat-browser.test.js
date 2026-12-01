const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const root = path.join(__dirname, '..');
const enabled = !!process.env.LOGCAT_BROWSER;
const executable = process.env.LOGCAT_BROWSER_PATH || (/^(1|true)$/i.test(process.env.LOGCAT_BROWSER || '')
  ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : process.env.LOGCAT_BROWSER);

// 所有异步 CDP 操作共用运行截止时间；挂起抛错而非轮询或扩大超时。
function bounded(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// 连接浏览器发布的内置 WebSocket；输入 endpoint，按 id 输出 CDP 响应并传播协议/连接错误。
async function connect(url, signal) {
  const socket = new WebSocket(url), pending = new Map();
  let sequence = 0;
  const fail = error => { for (const request of pending.values()) request.reject(error); pending.clear(); };
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data), request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  });
  socket.addEventListener('close', () => fail(new Error('CDP closed')));
  socket.addEventListener('error', () => fail(new Error('CDP WebSocket error')));
  try {
    await bounded(new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    }), signal);
  } catch (error) { socket.close(); throw error; }
  return {
    // 输入协议方法、参数和 target session，输出协议结果；真实浏览器调用均受截止时间保护。
    call(method, params = {}, sessionId) {
      return bounded(new Promise((resolve, reject) => {
        const id = ++sequence; pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      }), signal);
    },
    // 回收测试连接并拒绝所有未完成命令，避免失败路径遗留句柄。
    close() { fail(new Error('CDP disposed')); socket.close(); }
  };
}

// 功能：读取 Logcat 生产模板、脚本、CSS 和图标，替换宿主资源链接供 Edge 运行。
// 验证：本文件 Logcat format toolbar、dropdown 与真实浏览器回归；夹具不加载 Device Tools 构建脚本。
async function fixture() {
  const source = await fs.readFile(path.join(root, 'src/logcat.ts'), 'utf8');
  const start = source.indexOf('w.html = `'), end = source.indexOf('`;', start);
  assert.ok(start >= 0 && end > start, 'real w.html template found');
  const icons = {};
  for (const name of await fs.readdir(path.join(root, 'media/icons'))) {
    if (name.endsWith('.svg')) icons[name.slice(0, -4)] = await fs.readFile(path.join(root, 'media/icons', name), 'utf8');
  }
  const html = source.slice(start + 'w.html = `'.length, end)
    .replace('${deviceSelector}', await deviceSelectorMarkup(icons))
    .replace(/<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*>/gi, '')
    .replace(/<link\b[^>]*>/gi, '').replace(/<script\b[^>]*src=[^>]*><\/script>/gi, '');
  assert.ok(!html.includes('${'), 'dynamic resources removed');
  const css = await fs.readFile(path.join(root, 'media/logcat/main.css'), 'utf8') + await fs.readFile(path.join(root, 'media/dropdowns.css'), 'utf8')
    + (await fs.readFile(path.join(root, 'media/codicons/codicon.css'), 'utf8')).replace(/url\([^)]*\)/g, 'url(data:font/ttf;base64,' + (await fs.readFile(path.join(root, 'media/codicons/codicon.ttf'))).toString('base64') + ')');
  const scripts = [await fs.readFile(path.join(root, 'media/device-selector.js'), 'utf8'), ...await Promise.all(['filter.js', 'buffer.js', 'main.js'].map(name => fs.readFile(path.join(root, 'media/logcat', name), 'utf8')))];
  return { html, icons, css, scripts };
}

// 功能：按生产模板填入共享选择器及其 SVG，供两套页面的浏览器验证使用。
// 输入：已读取的真实 SVG；输出：可嵌入两套页面的公共标记。
// 验证：LOGCAT_BROWSER=1 node --test tests/logcat-browser.test.js。
async function deviceSelectorMarkup(icons) {
  const template = await fs.readFile(path.join(root, 'media/device-selector.html'), 'utf8');
  return template.replace(/\{\{([\w-]+)\}\}/g, (_, key) => { assert.ok(Object.hasOwn(icons, key), key); return icons[key]; });
}

// 功能：在浏览器启动前生成 Device Tools 的完整静态 DOM；输入生产 runningDevices 模板、CSS 及图标文件；输出不执行宿主内联脚本、仅初始化一次 build panel 的页面。
// 验证：run mode 用例断言 #tabs、Explorer、投屏主体和状态栏的真实父子边界，以及单次 sync、选择消息和页面零异常。
async function deviceToolsFixture() {
  const source = await fs.readFile(path.join(root, 'src/runningDevices.ts'), 'utf8');
  const icons = {};
  for (const dir of ['media/icons', 'media/scrcpy']) {
    for (const name of await fs.readdir(path.join(root, dir))) {
      if (name.endsWith('.svg')) icons[name.slice(0, -4)] = await fs.readFile(path.join(root, dir, name), 'utf8');
    }
  }
  const start = source.indexOf('<div id="tabs"'), end = source.indexOf('<script src=', start);
  assert.ok(start >= 0 && end > start, '找到生产 Device Tools 完整静态模板');
  const markup = source.slice(start, end).replace(/\$\{icons\['([^']+)'\]\}/g, (_, key) => { assert.ok(Object.hasOwn(icons, key), key); return icons[key]; })
    .replace(/\$\{art\.(?:dark|light)\}/g, '').replace('${art.deviceSelector}', await deviceSelectorMarkup(icons));
  assert.ok(!markup.includes('${'), '生产模板图标全部解析');
  const iconsCSS = (await fs.readFile(path.join(root, 'media/codicons/codicon.css'), 'utf8')).replace(/url\([^)]*\)/g,
    'url(data:font/ttf;base64,' + (await fs.readFile(path.join(root, 'media/codicons/codicon.ttf'))).toString('base64') + ')');
  const css = iconsCSS + source.slice(source.indexOf('<style>') + 7, source.indexOf('</style>')) + await fs.readFile(path.join(root, 'media/scrcpy/main.css'), 'utf8')
    + await fs.readFile(path.join(root, 'media/build-panel.css'), 'utf8') + await fs.readFile(path.join(root, 'media/dropdowns.css'), 'utf8');
  const panel = await fs.readFile(path.join(root, 'media/build-panel.js'), 'utf8');
  const selector = await fs.readFile(path.join(root, 'media/device-selector.js'), 'utf8');
  return {
    html: '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' + markup + '</body></html>',
    css, scripts: [selector + ';window.deviceSelector=initDeviceSelector(document.getElementById("tab"),message=>window.__hostMessages.push(message));', panel + ';initBuildPanel(message=>window.__hostMessages.push(message));'],
  };
}

// 仅杀掉本测试启动的独立 Edge 进程树；退出后移除临时 profile，不触碰用户浏览器。
async function dispose(child, profile) {
  try {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        const [code] = await once(killer, 'exit');
        assert.equal(code, 0, 'owned browser tree killed');
      } else child.kill('SIGKILL');
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    }
  } finally { await fs.rm(profile, { recursive: true, force: true }); }
}

// 功能：从stderr事件创建独立CDP页面并加载指定资源一次；输入测试上下文、预先生成的模板/样式/脚本和截止信号；输出页面交互API，不执行任何Logcat握手；验证：本文件Logcat回归与run mode真实浏览器入口。
async function browserBase(t, data, signal) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'logcat-edge-profile-'));
  let child, cdp;
  // 浏览器先按协议关闭并等待自有进程退出，再断开CDP和移除profile；dropdown/Logcat真实浏览器回归同时覆盖清理，避免taskkill与自然退出竞争。
  t.after(async () => {
    try {
      if (cdp && child.exitCode === null && child.signalCode === null) {
        await cdp.call('Browser.close');
        if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
      }
    } finally { cdp?.close(); await dispose(child, profile); }
  });
  const endpoint = new Promise((resolve, reject) => {
    // Edge 的兼容层重启会脱离 child 及 stderr；禁止该重启以保留进程所有权和 CDP endpoint 事件。
    child = spawn(executable, ['--edge-skip-compat-layer-relaunch', '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-16384);
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) resolve(match[1]);
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error('Edge exited before CDP: ' + code + '\n' + stderr)));
  });
  cdp = await connect(await bounded(endpoint, signal), signal);
  // 创建独立 target 并附加，所有 Page/Runtime/Input 命令仅发送给该真实页面。
  const { targetId } = await cdp.call('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params) => cdp.call(method, params, sessionId);
  await call('Page.enable'); await call('Runtime.enable');
  const { frameTree } = await call('Page.getFrameTree');
  await call('Page.setDocumentContent', { frameId: frameTree.frame.id, html: data.html });
  // 输入 JS 表达式并等待 Promise；浏览器异常直接失败，不访问或导出生产闭包函数。
  async function evaluate(expression) {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  await evaluate(`(() => {
    const style=document.createElement('style');style.textContent=${JSON.stringify(data.css)};document.head.append(style);
    document.body.classList.add('vscode-dark');
    document.body.style.cssText='--vscode-font-family:Arial;--vscode-font-size:13px;--vscode-editor-font-family:Consolas;--vscode-editor-font-size:14px;--vscode-editor-font-weight:400;--vscode-editor-background:#1e1e1e;--vscode-foreground:#ddd;--vscode-input-foreground:#ddd;--vscode-input-background:#333;--vscode-toolbar-activeBackground:#555;--vscode-icon-foreground:#ddd';
    let state;window.__hostMessages=[];window.__pageErrors=[];
    window.addEventListener('error',event=>window.__pageErrors.push(event.error?.stack || event.message));
    window.addEventListener('unhandledrejection',event=>window.__pageErrors.push(String(event.reason)));
    window.navigator.clipboard={writeText:async value=>{window.__copiedError=value}};window.acquireVsCodeApi=()=>({getState:()=>state,setState:value=>{state=structuredClone(value)},postMessage:message=>window.__hostMessages.push(message)});
  })()`);
  for (const script of data.scripts) await evaluate(script);
  // 两个动画帧边界分别提交生产 render 和读取布局，禁止 setTimeout 睡眠轮询。
  async function frames() { await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))'); }
  // 用公开 window.postMessage 投递真实后端协议，等待消息分发和布局完成。
  async function post(message) {
    await evaluate(`new Promise(resolve=>{const message=${JSON.stringify(message)};window.addEventListener('message',function received(event){if(event.data.type!==message.type)return;window.removeEventListener('message',received);resolve()});window.postMessage(message,'*')})`);
    await frames();
  }
  // 通过真实CDP文本/输入法入口输入，不调用生产闭包；返回前提交原生输入事件与布局。
  async function type(text) { await call('Input.insertText', { text }); await frames(); }
  async function ime(text) { await call('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }); await frames(); }
  // CDP 设置宽窄屏 viewport，返回前等待页面布局。
  async function viewport(width, deviceScaleFactor = 1, height = 720) { await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false }); await frames(); }
  // 只点击公开 DOM 控件，输出为提交后的真实页面状态。
  async function click(id) { await evaluate(`document.getElementById(${JSON.stringify(id)}).click()`); await frames(); }
  // 功能：发送原生 CDP 按下与释放，文本键保留 Space 默认输入。
  // 输入：按键及修饰位，前置条件是目标元素已获得原生焦点。
  // 输出：完整 keydown/keyup 默认行为和完成后的布局。
  // 验证：Logcat、variants search 和 variant capabilities 的 Space/Enter 单次激活、Tab/Escape 与选项提交。
  async function key(key, modifiers = 0) {
    const code = { Escape:27, Enter:13, ' ':32, Backspace:8, Delete:46, Tab:9, ArrowLeft:37, ArrowRight:39, ArrowUp:38, ArrowDown:40 }[key] || key.toUpperCase().charCodeAt(0);
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers, windowsVirtualKeyCode: code, ...(key === 'Enter' ? {text:'\r'} : key === ' ' ? {text:' '} : {}) });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers, windowsVirtualKeyCode: code }); await frames();
  }
  // 发送原生鼠标事件验证真实拖选/双击，输入类型、CSS坐标和点击次数，输出协议完成。
  async function mouse(type, x, y, clickCount = 1) {
    await call('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount });
  }
  // 原生滚轮命中实际文字/空白区域，输入CSS坐标和位移；完成后等待浏览器滚动和绘制，禁止用scrollTop代替滚轮。
  async function wheel(x,y,deltaY,deltaX=0) { await call('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaY,deltaX}); await frames(); }
  // select#fmt 派发真实 change 事件，不绕过生产格式处理器。
  async function format(value) { await evaluate(`(()=>{const select=document.querySelector('select#fmt');select.value=${JSON.stringify(value)};select.dispatchEvent(new Event('change',{bubbles:true}))})()`); await frames(); }
  // 搜索用 MutationObserver 等待计数更新，保留生产防抖时序；无结果更新由运行 deadline 失败。
  async function search(text) {
    await key('f', 2);
    await evaluate(`new Promise(resolve=>{const count=document.getElementById('scount');const observer=new MutationObserver(()=>{observer.disconnect();resolve()});observer.observe(count,{childList:true,characterData:true,subtree:true});const input=document.getElementById('sq');input.value=${JSON.stringify(text)};input.dispatchEvent(new Event('input',{bubbles:true}))})`);
    await frames();
  }
  // PNG 临时证据目录独立于 profile，输出绝对路径供主代理 read_image；由证据使用者清理。
  let shots;
  async function screenshot(name) {
    shots ||= process.env.LOGCAT_BROWSER_ARTIFACT_DIR || await fs.mkdtemp(path.join(os.tmpdir(), 'logcat-browser-shots-'));
    await fs.mkdir(shots, { recursive: true });
    const output=path.resolve(shots,name+'.png');
    const { data: png }=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    await fs.writeFile(output,Buffer.from(png,'base64'));t.diagnostic('Logcat screenshot: '+output);
  }
  // 截取同一CSS坐标区域的原生PNG，供相同日志内容逐像素比较，不缩放生产页面。
  async function region(clip) { return (await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false,clip:{...clip,scale:1}})).data; }
  await viewport(1440);
  return {evaluate,frames,post,viewport,click,key,mouse,wheel,type,ime,format,search,screenshot,region};
}

/**
 * 功能点：Device Tools 在设备选择行下方的错误信息之后显示蓝色 edit config。
 * 受影响对象：真实构建模板、状态行、initBuildPanel 和宿主消息。
 * 复现路径：启用 Edge 运行真实模板，在 240px 面板宽度下投递长 JDK 错误并点击；再投递普通错误及成功。
 * 测试范围：主题蓝色、同一行与顺序、长文字省略、原生鼠标/键盘、隐藏前后布局及消息数量。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Device Tools edit config status row" tests/logcat-browser.test.js。
 * 预期结果：状态信息行紧随设备选择行且位于同一选择列内，入口紧随错误；普通错误不提供入口。
 * 判据：状态行父节点为 build-selection-column、top 不小于设备行 bottom，实际几何、CSS、命中消息及截图一致，页面无异常。
 */
test('Device Tools edit config status row keeps the blue action after the Gradle error', { skip: !enabled, timeout: 60000 }, async t => {
  const page = await browserBase(t, await deviceToolsFixture(), AbortSignal.timeout(45000));
  await page.viewport(240);
  await page.evaluate(`document.body.style.setProperty('--vscode-textLink-foreground','#3a94bc'); document.body.style.setProperty('--vscode-errorForeground','#f48771')`);
  const snapshot = { type: 'buildState', projects: [], targets: [], status: 'Failed' };
  const height = await page.evaluate(`document.getElementById('build-status').parentElement.getBoundingClientRect().height`);
  const error = 'Gradle could not use the configured JDK: ' + 'very-long-path/'.repeat(20);
  await page.post({ ...snapshot, error, canEditGradleJavaHome: true });
  const geometry = await page.evaluate(`(() => {
    const message=document.getElementById('build-status'), edit=document.getElementById('build-edit-config'),
      device=document.querySelector('.build-device-row'), m=message.getBoundingClientRect(), b=edit.getBoundingClientRect(), a=device.getBoundingClientRect();
    return { text:edit.textContent, color:getComputedStyle(edit).color, after:message.nextElementSibling===edit && b.left>=m.right,
      below:b.top>=a.bottom, inColumn:edit.parentElement.parentElement.classList.contains('build-selection-column'), sameRow:Math.abs((b.top+b.bottom)-(m.top+m.bottom))<=2, fits:b.right<=edit.parentElement.getBoundingClientRect().right,
      title:message.title, clipped:message.scrollWidth>message.clientWidth, height:edit.parentElement.getBoundingClientRect().height,
      x:(b.left+b.right)/2, y:(b.top+b.bottom)/2 };
  })()`);
  assert.equal(geometry.text, 'edit config');
  assert.equal(geometry.color, 'rgb(58, 148, 188)');
  assert.ok(geometry.after && geometry.below && geometry.inColumn && geometry.sameRow && geometry.fits && geometry.clipped, JSON.stringify(geometry));
  assert.equal(geometry.height, height);
  assert.equal(geometry.title, error);
  await page.screenshot('device-tools-edit-config-status');
  await page.mouse('mousePressed', geometry.x, geometry.y);
  await page.mouse('mouseReleased', geometry.x, geometry.y);
  await page.evaluate(`document.getElementById('build-edit-config').focus()`);
  await page.key('Enter');
  assert.deepEqual(await page.evaluate(`window.__hostMessages.filter(message=>message.type==='editGradleConfig')`), [{ type: 'editGradleConfig' }, { type: 'editGradleConfig' }]);
  await page.post({ ...snapshot, error: 'Device offline' });
  assert.equal(await page.evaluate(`getComputedStyle(document.getElementById('build-edit-config')).display`), 'none');
  await page.post({ ...snapshot, status: 'Ready' });
  assert.equal(await page.evaluate(`document.getElementById('build-status').parentElement.getBoundingClientRect().height`), height);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

// 功能：以原生 picker 的实际后代边界和计算盒模型重建外框，并校验与变体按钮父行一致。
// 输入：browserBase 页面；前置条件是 build-target 已原生展开，搜索行和至少一个 option 可见。
// 输出：实际 row、search、option 与推导 picker 外框；宽度、左边缘或盒模型不一致立即失败。
// 验证：本文件 run mode、variants search、variant capabilities 与 variant full names 浏览器入口。
async function variantPickerGeometry(page) {
  const geometry = await page.evaluate(`(() => {
    const select=document.getElementById('build-target'),row=select.closest('.build-target-row'),search=select.querySelector('[data-variant-search]');
    const option=[...select.options].find(option=>!option.hidden),picker=getComputedStyle(select,'::picker(select)'),style=getComputedStyle(search);
    const box=element=>{const r=element.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
    const searchBox=box(search),optionBox=box(option),insetLeft=parseFloat(picker.paddingLeft)+parseFloat(picker.borderLeftWidth),insetRight=parseFloat(picker.paddingRight)+parseFloat(picker.borderRightWidth);
    const outerWidth=parseFloat(picker.width)+(picker.boxSizing==='border-box'?0:insetLeft+insetRight);
    const left=searchBox.left-parseFloat(style.marginLeft)-insetLeft;
    return {viewportWidth:innerWidth,open:select.matches(':open'),row:box(row),search:searchBox,option:optionBox,
      popup:{left,right:left+outerWidth,width:outerWidth},
      searchOuterWidth:searchBox.width+parseFloat(style.marginLeft)+parseFloat(style.marginRight)+insetLeft+insetRight,
      optionPopupLeft:optionBox.left-parseFloat(getComputedStyle(option).marginLeft)-insetLeft};
  })()`);
  assert.equal(geometry.open, true);
  assert.ok(Number.isFinite(geometry.popup.width) && geometry.popup.width > 0, JSON.stringify(geometry));
  assert.ok(geometry.search.width > 0 && geometry.searchOuterWidth <= geometry.popup.width + 1, '真实搜索行连同边框内边距必须完整容纳于 picker 外框（滚动条独占剩余宽度）：' + JSON.stringify(geometry));
  assert.ok(Math.abs(geometry.search.width - geometry.option.width) <= 1, '搜索行与实际 option 使用同一内容宽度：' + JSON.stringify(geometry));
  assert.ok(Math.abs(geometry.popup.left - geometry.optionPopupLeft) <= 1, '搜索与 option 独立推导的外框左边缘必须一致：' + JSON.stringify(geometry));
  assert.ok(geometry.popup.width <= geometry.viewportWidth - 8 && geometry.popup.width > 0, 'popup 外宽必须受视口约束：' + JSON.stringify(geometry));
  if (geometry.popup.width <= geometry.row.width + 1) assert.ok(Math.abs(geometry.popup.left - geometry.row.left) <= 1, '未扩宽时左边缘等于父行：' + JSON.stringify(geometry));
  else assert.ok(geometry.popup.left >= 0 && geometry.popup.right <= geometry.viewportWidth, '扩宽弹窗必须完整位于视口：' + JSON.stringify(geometry));
  return geometry;
}

// 功能：完成Logcat专属ready/init/devices/reset握手；输入完整Logcat夹具及CDP截止信号；输出与原回归相同的已初始化页面；验证：本文件除run mode外的既有浏览器用例保持原调用入口及协议顺序。
async function browser(t, data, signal) {
  const page = await browserBase(t, data, signal);
  assert.equal(await page.evaluate('window.__hostMessages[0].type'), 'ready');
  await page.post({type:'init',icons:data.icons,mine:['com.browser.fixture'],maxBytes:1048576});
  await page.post({type:'deviceCatalog',devices:[{serial:'browser-fixture',label:'Browser fixture',state:'device',physical:true}],serial:'browser-fixture'});
  await page.post({type:'devices',serial:'browser-fixture'});
  await page.post({type:'reset'});
  return page;
}

// LOGCAT_BROWSER=1启动Edge，在240/728px验证表头下沿蓝条、滚动时错误浮层及完整文本、后台回包保留、复制不关闭和关闭消失。

test('Explorer loading browser animates below column headers without a serial row and preserves scroll', { skip: !enabled, timeout: 60000 }, async t => {
  const c = new AbortController(), deadline = setTimeout(() => c.abort(new Error('Explorer browser deadline')), 45000); t.after(() => clearTimeout(deadline));
  const page = await browser(t, await fixture(), c.signal);
  const css = await fs.readFile(path.join(root, 'media/device-explorer/main.css'), 'utf8');
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend','<section id="device-explorer" style="position:relative;width:100%;height:500px;background:#1e1e1e;z-index:100"></section>');document.head.appendChild(Object.assign(document.createElement('style'),{textContent:${JSON.stringify(css)}}));window.send=m=>window.__hostMessages.push(m)`);
  for (const file of ['media/device-processes/processes.js', 'media/device-explorer/main.js']) await page.evaluate(await fs.readFile(path.join(root, file), 'utf8'));
  await page.post({ type: 'explorerState', serial: 'phone', tab: 'files', active: true, fetching: false });
  await page.post({ type: 'explorerFiles', serial: 'phone', path: '/', entries: Array.from({ length: 80 }, (_, i) => ({ path: '/file' + i, name: 'file' + i, kind: 'file' })) });
  await page.evaluate('window.savedList=document.querySelector(".file-list");savedList.scrollTop=100');
  for (const width of [240, 728]) {
    await page.viewport(width);
    await page.evaluate('savedList.scrollTop=100');
    await page.post({ type: 'explorerLoading', serial: 'phone', fetching: true });
    const visual = await page.evaluate(`(()=>{const head=document.querySelector('.file-head'),s=getComputedStyle(head,'::after'),a=document.getAnimations().find(a=>a.animationName==='explorer-fetching');a.pause();a.currentTime=0;const start=getComputedStyle(head,'::after').backgroundPosition;a.currentTime=600;const bar=document.querySelector('.files-view .toolbar').getBoundingClientRect(),h=head.getBoundingClientRect();return {color:s.backgroundImage,height:s.height,top:parseFloat(s.top),headerHeight:head.clientHeight,headerY:h.y,toolbarBottom:bar.bottom,serialRows:document.querySelectorAll('.pathbar').length,position:s.position,start,end:getComputedStyle(head,'::after').backgroundPosition,scroll:savedList.scrollTop,same:savedList===document.querySelector('.file-list')}})()`);
    assert.ok(visual.color.includes('rgb(55, 148, 255)')); assert.equal(visual.height, '2px'); assert.equal(visual.top, visual.headerHeight); assert.equal(visual.serialRows, 0); assert.ok(Math.abs(visual.headerY - visual.toolbarBottom) < 1); assert.equal(visual.position, 'absolute'); assert.notEqual(visual.start, visual.end); assert.equal(visual.scroll, 100); assert.equal(visual.same, true);
    await page.screenshot('explorer-loading-' + width);
    await page.post({ type: 'explorerProgress', serial: 'phone', busy: false, error: 'read failed' });
    assert.equal(await page.evaluate('document.getElementById("device-explorer").getAttribute("aria-busy")'), 'true');
    await page.post({ type: 'explorerLoading', serial: 'phone', fetching: false });
    assert.equal(await page.evaluate('getComputedStyle(document.querySelector(".file-head"),"::after").content'), 'none');
    const reason = 'Permission denied: <device path>\nFailed to list directory with a long diagnostic reason';
    await page.post({ type: 'explorerProgress', serial: 'phone', busy: false, error: reason });
    await page.post({ type: 'explorerFiles', serial: 'phone', path: '/background', entries: [] });
    await page.evaluate('savedList.scrollTop=180;savedList.scrollLeft=80'); await page.frames();
    const pinned = await page.evaluate(`(()=>{const error=document.querySelector('.explorer-error-toast'),r=error.getBoundingClientRect(),root=document.getElementById('device-explorer').getBoundingClientRect(),text=error.querySelector('.explorer-error-text');return {text:text.textContent,role:error.getAttribute('role'),position:getComputedStyle(error).position,y:r.y,bottom:r.bottom,left:r.left,right:r.right,rootBottom:root.bottom,rootLeft:root.left,rootRight:root.right,height:r.height,scrollHeight:text.scrollHeight,clientHeight:text.clientHeight,html:text.querySelectorAll('*').length,buttons:[...error.querySelectorAll('button')].map(button=>button.title)}})()`);
    assert.equal(pinned.text, reason); assert.equal(pinned.role, 'alert'); assert.equal(pinned.position, 'absolute'); assert.equal(pinned.bottom, pinned.rootBottom - 5); assert.equal(pinned.left, pinned.rootLeft + 5); assert.equal(pinned.right, pinned.rootRight - 5); assert.ok(pinned.height > 18); assert.equal(pinned.scrollHeight, pinned.clientHeight); assert.equal(pinned.html, 0); assert.deepEqual(pinned.buttons, ['Copy error', 'Close error']);
    const aligned = await page.evaluate('(()=>{const head=[...document.querySelector(".file-head").children],cells=[...document.querySelector(".file-row").children];return head.every((h,i)=>{const a=h.getBoundingClientRect(),b=cells[i].getBoundingClientRect();return Math.abs(a.x-b.x)<1&&Math.abs(a.width-b.width)<1})})()');
    assert.equal(aligned, true);
    await page.screenshot('explorer-pinned-error-' + width);
    await page.evaluate("[...document.querySelectorAll('.explorer-error-actions button')].find(button=>button.title==='Copy error').click()"); await page.frames();
    assert.equal(await page.evaluate('document.querySelectorAll(".explorer-error-toast").length'), 1);
    await page.evaluate("[...document.querySelectorAll('.explorer-error-actions button')].find(button=>button.title==='Close error').click()"); await page.frames();
    assert.equal(await page.evaluate('document.querySelectorAll(".explorer-error-toast").length'), 0);
    await page.post({ type: 'explorerProgress', serial: 'phone', busy: false, error: reason });
    await page.evaluate('document.querySelector(".file-row").click()'); await page.frames();
    assert.equal(await page.evaluate('document.querySelectorAll(".explorer-error-toast").length'), 1);
    await page.post({ type: 'explorerProgress', serial: 'phone', busy: false, error: 'next failure' });
    await page.evaluate('document.querySelector(".files-view button[title=Refresh]").click()'); await page.frames();
    assert.equal(await page.evaluate('document.querySelectorAll(".explorer-error-toast").length'), 1);
    await page.post({ type: 'explorerProgress', serial: 'phone', busy: false, error: 'keyboard failure' });
    await page.key('ArrowDown');
    assert.equal(await page.evaluate('document.querySelectorAll(".explorer-error-toast").length'), 1);
    await page.evaluate('savedList.scrollLeft=0');
    await page.post({ type: 'explorerFiles', serial: 'phone', path: '/', entries: [{ path: '/dir-' + width, name: 'dir-' + width, kind: 'directory' }] });
    await page.post({ type: 'explorerProgress', busy: false, error: 'expand failed' });
    const reads = await page.evaluate('window.__hostMessages.filter(m=>m.action==="list").length');
    const point = await page.evaluate('(()=>{const r=document.querySelector(".twisty").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
    await page.mouse('mousePressed', point.x, point.y); await page.mouse('mouseReleased', point.x, point.y); await page.frames();
    assert.equal(await page.evaluate('document.querySelectorAll(".explorer-error-toast").length'), 1);
    assert.equal(await page.evaluate('window.__hostMessages.filter(m=>m.action==="list").length'), reads + 1);
    await page.post({ type: 'explorerProgress', busy: false, error: 'old error' });
    await page.evaluate('window.send=m=>{window.__hostMessages.push(m);if(m.action==="refresh")window.dispatchEvent(new MessageEvent("message",{data:{type:"explorerProgress",busy:false,error:"new synchronous failure"}}))};document.querySelector(".files-view button[title=Refresh]").click()'); await page.frames();
    assert.equal(await page.evaluate('document.querySelector(".explorer-error-text").textContent'), 'new synchronous failure');
    await page.evaluate("[...document.querySelectorAll('.explorer-error-actions button')].find(button=>button.title==='Close error').click();window.send=m=>window.__hostMessages.push(m)");
    await page.post({ type: 'explorerFiles', serial: 'phone', path: '/', entries: Array.from({ length: 80 }, (_, i) => ({ path: '/file' + i, name: 'file' + i, kind: 'file' })) });
    await page.post({ type: 'explorerLoading', serial: 'phone', fetching: true });
    await page.post({ type: 'explorerState', serial: 'phone', tab: 'files', active: false, fetching: false });
    assert.equal(await page.evaluate('document.getElementById("device-explorer").getAttribute("aria-busy")'), 'false');
    await page.post({ type: 'explorerState', serial: 'phone', tab: 'files', active: true, fetching: false });
  }
  await page.viewport(1000);
  await page.evaluate('savedList.scrollLeft=0'); await page.frames();
  for (const font of ['Arial', 'Consolas']) {
    await page.evaluate(`document.getElementById('device-explorer').style.fontFamily=${JSON.stringify(font)}`); await page.frames();
    assert.equal(await page.evaluate('(()=>{const head=[...document.querySelector(".file-head").children],cells=[...document.querySelector(".file-row").children];return head.every((h,i)=>Math.abs(h.getBoundingClientRect().width-cells[i].getBoundingClientRect().width)<1)})()'), true);
  }
  const grip = await page.evaluate('(()=>{const g=document.querySelector(".column-grip"),r=g.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,width:g.parentNode.getBoundingClientRect().width}})()');
  await page.mouse('mousePressed', grip.x, grip.y); await page.mouse('mouseMoved', grip.x + 30, grip.y); await page.mouse('mouseReleased', grip.x + 30, grip.y); await page.frames();
  assert.equal(await page.evaluate('document.querySelector(".file-head .cell").getBoundingClientRect().width'), grip.width + 30);
  assert.equal(await page.evaluate('document.querySelector(".file-row .file-name").getBoundingClientRect().width'), grip.width + 30);
  await page.post({ type: 'explorerFiles', serial: 'phone', path: '/', entries: [{ path: '/target', name: 'target', kind: 'directory' }, ...Array.from({ length: 80 }, (_, i) => ({ path: '/aaa' + i, name: 'aaa' + i, kind: 'directory' }))] });
  await page.post({ type: 'explorerFiles', serial: 'phone', path: '/target', entries: [] });
  await page.post({ type: 'explorerReveal', serial: 'phone', path: '/target' });
  assert.equal(await page.evaluate('(()=>{const row=document.querySelector(".file-row[aria-selected=true]"),list=document.querySelector(".file-list");return row.dataset.path==="/target"&&Math.abs(row.getBoundingClientRect().top-list.getBoundingClientRect().top)<1&&list.scrollTop>0})()'), true);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：Device Tools 设备选择行位于 variants 下方，并与 variants 共用选择框及弹窗风格。
 * 受影响对象：生产 runningDevices 模板、initDeviceSelector、build-panel.css、dropdowns.css、设备标签、设备与变体 picker。
 * 复现路径：启用 Edge，无需 ADB；读取生产资源，投递长设备标签、空态与模拟器，240/283/480px 深浅主题鼠标展开设备与 variants。
 * 测试范围：设备行 DOM 顺序、29px 同款外框、纯文本选项、同宽锚定弹窗、标签裁剪、物理/模拟器手机图标外层与 SVG 均为18px、构建图标保持16px、刷新及 hover/按下/展开边框。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Device Tools browser clips" tests/logcat-browser.test.js。
 * 预期结果：设备行紧随 variants 区域并位于状态行上方；深浅主题和三种宽度下设备与 variants 外框/弹窗风格一致，手机图标为18×18px且标签不覆盖箭头。
 * 判据：设备行 top 不小于 variants bottom，两个外框高度/圆角/背景/边框一致；两个 picker 外宽与各自父行及 left 误差不超过1px；设备 option 无前置图标和勾选槽；尺寸、文字与交互断言全部匹配。
 */
// 功能：验证设备长标签和原生下拉外框，不改写生产布局。
// 输入：真实模板、渲染函数及三类设备快照；前置条件是 Edge 可用。
// 输出：深浅主题宽窄屏文字、命中区、父行对齐断言和截图。
// 验证：上述 Device Tools browser clips 定向浏览器入口。
test('Device Tools browser clips long device labels', {skip:!enabled,timeout:60000}, async t=>{
  const c=new AbortController(),deadline=setTimeout(()=>c.abort(new Error('Device Tools browser deadline')),45000);t.after(()=>clearTimeout(deadline));
  const data=await fixture(),page=await browser(t,data,c.signal),source=await fs.readFile(path.join(root,'src/runningDevices.ts'),'utf8');
  const markup=source.slice(source.indexOf('<div id="tabs"'),source.indexOf('<section id="device-explorer"')).replace(/\$\{icons\['([^']+)'\]\}/g,(_,k)=>data.icons[k]).replace('${art.deviceSelector}',await deviceSelectorMarkup(data.icons));
  const css=source.slice(source.indexOf('<style>')+7,source.indexOf('</style>'))+await fs.readFile(path.join(root,'media/build-panel.css'),'utf8')+await fs.readFile(path.join(root,'media/dropdowns.css'),'utf8');
  const script=await fs.readFile(path.join(root,'media/device-selector.js'),'utf8');
  await page.evaluate('document.body.innerHTML='+JSON.stringify(markup+'<span id="msg"></span><img id="screen"><canvas id="cv"></canvas>')+';document.head.appendChild(Object.assign(document.createElement("style"),{textContent:'+JSON.stringify(css)+'}))');
  await page.evaluate(script+'\nwindow.deviceSelector=initDeviceSelector(document.getElementById("tab"),message=>window.__hostMessages.push(message));deviceSelector.setLoading(false)');
  for(const theme of ['dark','light'])for(const width of [240,283,480]){
    await page.viewport(width);await page.evaluate('document.body.className='+JSON.stringify('vscode-'+theme)+';document.body.style.setProperty("--vscode-focusBorder","#007acc");document.body.style.setProperty("--vscode-dropdown-border","#555")');
    for(const devices of [[{serial:'fixture-device-with-long-serial',label:'Android development device with a long readable name',state:'device',physical:true}],[],[{serial:'emulator-5554',label:'Android development device with a long readable name',state:'device',physical:false}]]){
      await page.evaluate('deviceSelector.render('+JSON.stringify({devices,serial:devices[0]?.serial})+')');await page.frames();
      await page.evaluate('document.activeElement?.blur()');await page.mouse('mouseMoved',width-1,700);await page.frames();
      const b=await page.evaluate('(()=>{const s=document.getElementById("dev"),l=s.querySelector("selectedcontent"),r=s.getBoundingClientRect(),t=l.getBoundingClientRect(),a=getComputedStyle(s,"::picker-icon"),c=getComputedStyle(s);return{count:s.querySelectorAll("selectedcontent").length,text:l.textContent,selected:s.selectedOptions[0].textContent,width:t.width,right:t.right,selectRight:r.right,tabRight:document.getElementById("tab").getBoundingClientRect().right,arrowLeft:r.right-parseFloat(c.paddingRight)-parseFloat(a.width),clip:getComputedStyle(l).overflow,ellipsis:getComputedStyle(l).textOverflow,scroll:l.scrollWidth,client:l.clientWidth}})()');
      assert.equal(b.count,1);assert.equal(b.text,b.selected);assert.ok(b.width>0,JSON.stringify(b));assert.ok(b.selectRight<=b.tabRight,JSON.stringify(b));assert.ok(b.right+7<=b.arrowLeft,JSON.stringify(b));assert.equal(b.clip,'hidden');assert.equal(b.ellipsis,'ellipsis');
      const rows=await page.evaluate('(()=>{const box=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return {top:r.top,bottom:r.bottom,height:r.height,left:r.left,width:r.width,borderRadius:s.borderRadius,background:s.backgroundColor,border:s.borderColor}};return {device:box(document.getElementById("tab")),variant:box(document.querySelector(".build-target-row"))}})()');
      assert.ok(rows.device.top>=rows.variant.bottom,JSON.stringify(rows));assert.equal(Math.round(rows.device.height),Math.round(rows.variant.height));assert.equal(rows.device.borderRadius,rows.variant.borderRadius);assert.equal(rows.device.background,rows.variant.background);assert.equal(rows.device.border,rows.variant.border);
      const icons=await page.evaluate('(()=>{const row=document.querySelector(".build-target-row"),tab=document.getElementById("tab"),target=row.querySelector(".codicon"),device=tab.querySelector(document.body.classList.contains("vscode-light")?"#tic-l":"#tic-d"),svg=device.querySelector("#tab.physical .physical-icon svg, #tab:not(.physical) .virtual-icon svg");return [target,device,svg].map(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return {width:r.width,height:r.height,padding:s.padding,left:r.left}}).concat([{targetInset:target.getBoundingClientRect().left-row.getBoundingClientRect().left,deviceInset:device.getBoundingClientRect().left-tab.getBoundingClientRect().left,targetGap:document.getElementById("build-target").getBoundingClientRect().left-target.getBoundingClientRect().right,deviceGap:document.querySelector("#tab selectedcontent").getBoundingClientRect().left-device.getBoundingClientRect().right}])})()');
      assert.equal(icons[0].width,16); assert.equal(icons[0].height,16); assert.equal(icons[0].padding,'0px');
      assert.equal(icons[1].width,18); assert.equal(icons[1].height,18); assert.equal(icons[1].padding,'0px');
      assert.equal(icons[2].width,18); assert.equal(icons[2].height,18); assert.equal(icons[2].padding,'0px');
      assert.equal(icons[3].deviceInset,icons[3].targetInset);assert.ok(icons[3].deviceGap>=icons[3].targetGap,JSON.stringify(icons));
      if(devices.length){assert.equal(b.text,devices[0].label+' ('+devices[0].serial+')');assert.ok(b.scroll>b.client,JSON.stringify(b));}
      assert.deepEqual(await page.evaluate('[...document.getElementById("dev").options].map(option=>option.textContent)'), devices.length ? [b.text] : ['No devices']);
    }
    await page.screenshot('device-tools-label-'+theme+'-'+width);
    for(const [id,outer] of [['dev','#tab'],['build-target','.build-target-row']]){
      const p=await page.evaluate('(()=>{const r=document.getElementById('+JSON.stringify(id)+').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()');
      const border='getComputedStyle(document.querySelector('+JSON.stringify(outer)+')).borderColor';
      await page.evaluate('document.activeElement.blur()');await page.mouse('mouseMoved',width-1,700);await page.frames();assert.equal(await page.evaluate(border),'rgb(85, 85, 85)',id+' idle');
      await page.mouse('mouseMoved',p.x,p.y);await page.frames();assert.equal(await page.evaluate(border),'rgb(0, 122, 204)',id+' hover');
      await page.mouse('mousePressed',p.x,p.y);await page.frames();assert.equal(await page.evaluate(border),'rgb(0, 122, 204)',id+' pressed');
      await page.mouse('mouseReleased',p.x,p.y);await page.frames();assert.equal(await page.evaluate('document.getElementById('+JSON.stringify(id)+').matches(":open")'),true);
      assert.equal(await page.evaluate(border),'rgb(0, 122, 204)',id+' open');await page.key('Escape');
    }
    // 原生 picker 通过展开后的后代几何定位；设备与 variants 均对齐各自完整父行。
    for(const id of ['dev','build-target']){
      const p=await page.evaluate('(()=>{const s=document.getElementById(\"'+id+'\"),r=s.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()');
      await page.mouse('mousePressed',p.x,p.y);await page.frames();await page.mouse('mouseReleased',p.x,p.y);await page.frames();
      const geometry=await page.evaluate('(()=>{const s=document.getElementById(\"'+id+'\"),o=s.options[0],sr=s.getBoundingClientRect(),or=o.getBoundingClientRect(),p=getComputedStyle(s,\"::picker(select)\");return{open:s.matches(\":open\"),selectLeft:sr.left,optionLeft:or.left,inset:parseFloat(p.borderLeftWidth)+parseFloat(p.paddingLeft)}})()');
      assert.equal(geometry.open,true,id+' picker open');
      const row=await page.evaluate('(()=>{const s=document.getElementById("'+id+'"),r=s.closest("'+(id==='build-target'?'.build-target-row':'#tab')+'").getBoundingClientRect(),p=getComputedStyle(s,"::picker(select)"),o=s.options[0];return {left:r.left,width:r.width,popupWidth:parseFloat(p.width)+(p.boxSizing==="border-box"?0:parseFloat(p.paddingLeft)+parseFloat(p.paddingRight)+parseFloat(p.borderLeftWidth)+parseFloat(p.borderRightWidth)),before:getComputedStyle(o,"::before").display,check:getComputedStyle(o,"::checkmark").display}})()');
      assert.ok(Math.abs(geometry.optionLeft-geometry.inset-row.left)<=1,JSON.stringify({row,geometry}));
      assert.ok(Math.abs(row.popupWidth-row.width)<=1,JSON.stringify(row));
      assert.equal(row.before,'none');assert.equal(row.check,'none');
      await page.key('Escape');await page.frames();
    }
    await page.evaluate('deviceSelector.render({devices:[{serial:"offline",label:"Offline phone",state:"offline"}]})');
    const offline = await page.evaluate('(()=>{const s=document.getElementById("dev"),p=document.getElementById("device-placeholder"),b=s.querySelector("button").getBoundingClientRect(),r=p.getBoundingClientRect();return {value:s.value,options:[...s.options].map(o=>[o.textContent,o.disabled]),label:p.textContent,visible:r.width>0,left:r.left-b.left,align:getComputedStyle(p).textAlign,selectedWidth:s.querySelector("selectedcontent").getBoundingClientRect().width}})()');
    assert.deepEqual({ value: offline.value, options: offline.options, label: offline.label, visible: offline.visible }, { value: '', options: [['Offline phone (offline) (offline)', true]], label: 'No available devices', visible: true });
    assert.ok(offline.left < 1 && offline.selectedWidth < 1 && ['start','left'].includes(offline.align), JSON.stringify(offline));
  }
});

/**
 * 功能点：Profiler 实际前端复用公共设备选择器。
 * 受影响对象：Profiler 页面脚本、公共设备标记、样式及宿主消息协议。
 * 复现路径：Edge 内打开生产 Profiler 模板，发送加载、物理/离线/空目录快照，鼠标和键盘展开。
 * 测试范围：深浅主题图标、原生弹窗宽度、加载、在线选择、离线禁用、空态及键鼠消息。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Profiler browser" tests/logcat-browser.test.js。
 * 预期结果：两种主题均使用 18px 物理图标，离线项禁用，键鼠走共享协议。
 * 判据：几何、目录呈现、消息内容及页面错误断言全部通过。
 */
test('Profiler browser uses the shared device selector', {skip:!enabled,timeout:60000}, async t=>{
  const data=await fixture(), source=await fs.readFile(path.join(root,'src/profiler/profiler.ts'),'utf8');
  const body=source.slice(source.indexOf('<body>'),source.indexOf('  <script src=')).replace('${deviceSelector}',await deviceSelectorMarkup(data.icons)).replace('${cards}','<button data-task="method-recording"></button>');
  const dropdowns=await fs.readFile(path.join(root,'media/dropdowns.css'),'utf8');
  const css=await fs.readFile(path.join(root,'media/profiler/main.css'),'utf8')+data.css.slice(data.css.indexOf(dropdowns));
  const scripts=await Promise.all(['device-selector.js','profiler/main.js'].map(name=>fs.readFile(path.join(root,'media',name),'utf8')));
  const page=await browserBase(t,{html:'<!doctype html>'+body+'</body>',css,scripts},AbortSignal.timeout(45000));
  await page.viewport(800);
  const snapshot={type:'devices',serial:'phone',devices:[{serial:'phone',label:'Phone',state:'device',physical:true},{serial:'offline',label:'Old Phone',state:'offline'},{serial:'emu',label:'Pixel',state:'device'}]};
  await page.post({type:'deviceLoading',loading:true});
  assert.equal(await page.evaluate('document.getElementById("build-device-loading").hidden'),false);
  await page.post(snapshot);await page.post({type:'deviceLoading',loading:false});
  assert.equal(await page.evaluate('document.getElementById("build-device-loading").hidden'),true);
  assert.deepEqual(await page.evaluate('[...document.getElementById("dev").options].map(o=>[o.textContent,o.disabled])'),[['Phone (phone)',false],['Old Phone (offline) (offline)',true],['Pixel (emu)',false]]);
  for(const theme of ['dark','light']){
    await page.evaluate('document.body.className='+JSON.stringify('vscode-'+theme));
    const icon=await page.evaluate('(()=>{const e=document.querySelector(".vscode-'+theme+' #tic-'+(theme==='dark'?'d':'l')+' .physical-icon svg"),r=e.getBoundingClientRect();return [r.width,r.height]})()');
    assert.deepEqual(icon,[18,18]);
  }
  const point=await page.evaluate('(()=>{const r=document.getElementById("dev").getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()');
  await page.mouse('mousePressed',point.x,point.y);await page.mouse('mouseReleased',point.x,point.y);await page.frames();
  assert.deepEqual(await page.evaluate('(()=>{const d=document.getElementById("dev"),tab=d.closest("#tab");return [d.matches(":open"),parseFloat(getComputedStyle(d,"::picker(select)").width),tab.getBoundingClientRect().width]})()').then(([open,popup,tab])=>[open,Math.abs(tab-popup)<1]),[true,true]);
  await page.key('Escape');await page.evaluate('document.getElementById("dev").focus()');await page.key('Enter');
  assert.equal(await page.evaluate('document.getElementById("dev").matches(":open")'),true);
  await page.key('Escape');
  assert.deepEqual(await page.evaluate('window.__hostMessages.filter(m=>m.type==="discoverDevices")'),[{type:'discoverDevices'},{type:'discoverDevices'}]);
  await page.evaluate('(()=>{const d=document.getElementById("dev");d.value="emu";d.dispatchEvent(new Event("change",{bubbles:true}))})()');
  assert.deepEqual(await page.evaluate('window.__hostMessages.at(-1)'),{type:'select',serial:'emu'});
  await page.post({type:'devices',devices:[]});
  assert.deepEqual(await page.evaluate('[...document.getElementById("dev").options].map(o=>o.textContent)'),['No devices']);
  assert.deepEqual(await page.evaluate('window.__pageErrors'),[]);
});

/**
 * 功能点：真实构建栏变体、调试能力与单次初始化的控件交互。
 * 受影响对象：browserBase、deviceToolsFixture、initBuildPanel、variants、targetDebuggable、三个启动按钮、Stop及Attach图标。
 * 复现路径：Node>=22并启用Edge；启动前读取生产Device Tools模板/CSS/icons，加载公共选择器和 build-panel.js，各初始化一次；投递标准/多维风味Debug和Release快照，鼠标展开变体后搜索获得焦点，首次下键进入 Debug，再下键移动到 Release 并 Enter 提交。
 * 测试范围：单次sync及选择消息、Variants右侧独立启动/Stop按钮、设备选择框右侧三个设备视图按钮、三行剩余宽度自适应及最右边界对齐、变体独立无勾选槽而其他下拉保留、变体 popup 外宽/left 对齐父行且设备对齐选择器外框、能力字段独立于名称、普通Run与调试启动边界、busy/running/stopping、深浅主题/窄屏、PNG像素与页面异常。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="run mode" tests/logcat-browser.test.js；npm test按环境决定是否启用浏览器。
 * 预期结果：调试由targetDebuggable决定，安装/普通Run由targetInstallable决定，Debug Launch同时要求两者；Run/Debug/Stop位于Variants右侧，三个设备视图按钮位于设备选择框右侧，三行选择框按剩余宽度伸缩且最右边界对齐；活动任务可停止。
 * 判据：项目、variants、设备行最右边界误差不超过1px，单次选择只发送一条精确消息，sync仅一次、__pageErrors为空、disabled符合能力、像素误差不超过3且截图核对通过；不替代真机验收。
 */
// 功能：通过真实浏览器验证构建栏单次初始化及能力驱动交互；输入生产模板和宿主快照；输出消息、禁用态、布局和像素断言；验证：上述run mode定向命令。
test('Device Tools run mode browser matches device picker and icon-only actions', {skip:!enabled,timeout:60000}, async t => {
  const controller=new AbortController(),deadline=setTimeout(()=>controller.abort(new Error('Run mode browser deadline')),45000);t.after(()=>clearTimeout(deadline));
  const data = await deviceToolsFixture();
  const page = await browserBase(t, data, controller.signal);
  assert.equal(await page.evaluate('window.__hostMessages.filter(message=>message.type==="buildPanel"&&message.action==="sync").length'), 1);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
  const pngBytes = await fs.readFile(path.join(root,'media/icons/debug-attach.png'));
  const pngChunks = [pngBytes.subarray(0,8)];
  for(let offset=8;offset<pngBytes.length;){const end=offset+12+pngBytes.readUInt32BE(offset);if(pngBytes.toString('ascii',offset+4,offset+8)!=='iCCP')pngChunks.push(pngBytes.subarray(offset,end));offset=end;}
  const referencePng = Buffer.concat(pngChunks).toString('base64');
  const referenceSvg = (await fs.readFile(path.join(root,'media/icons/debug-attach.svg'),'utf8')).replace('width="16" height="16" viewBox="4 3 32 32"','width="40" height="37" viewBox="0 0 40 37"').replace('fill="currentColor"','fill="rgb(200,202,208)"');
  const pixelComparison = await page.evaluate('(async()=>{const load=src=>new Promise((resolve,reject)=>{const img=new Image();img.onload=()=>resolve(img);img.onerror=reject;img.src=src});const png=await load('+JSON.stringify('data:image/png;base64,'+referencePng)+'),svg=await load('+JSON.stringify('data:image/svg+xml;base64,'+Buffer.from(referenceSvg).toString('base64'))+');const canvas=document.createElement("canvas");canvas.width=40;canvas.height=37;const ctx=canvas.getContext("2d");ctx.drawImage(png,0,0);const expected=ctx.getImageData(0,0,40,37).data;ctx.fillStyle="rgb(38,40,42)";ctx.fillRect(0,0,40,37);ctx.drawImage(svg,0,0);const actual=ctx.getImageData(0,0,40,37).data;let maxError=0,maxIndex=0;for(let i=0;i<actual.length;i++){const e=Math.abs(actual[i]-expected[i]);if(e>maxError){maxError=e;maxIndex=i}}const diagnostic={expected:[...expected.slice(maxIndex-maxIndex%4,maxIndex-maxIndex%4+4)],actual:[...actual.slice(maxIndex-maxIndex%4,maxIndex-maxIndex%4+4)],background:[...expected.slice(0,4)]};ctx.clearRect(0,0,40,37);ctx.drawImage(svg,0,0);return{maxError,maxIndex,diagnostic,cornerAlpha:ctx.getImageData(0,0,1,1).data[3]}})()');
  assert.ok(pixelComparison.maxError<=3,JSON.stringify(pixelComparison));
  assert.equal(pixelComparison.cornerAlpha,0);
  const state={type:'buildState',projects:[{id:'root',label:'Project'}],project:'root',targets:[{id:':app:Debug',label:'DebugApp',kind:'application',buildable:true,debuggable:true,installable:true}],target:':app:Debug',targetVariant:'Debug',targetBuildable:true,targetDebuggable:true,targetInstallable:true,runMode:'run',runModes:[{id:'run',label:'app',action:'run'},...Array.from({length:6},(_,index)=>({id:'debug-'+index,label:'Android debug configuration '+index,action:'debug'}))],busy:false,running:false,status:'Ready'};
  assert.deepEqual(await page.evaluate('(()=>{const body=document.body,tabs=document.getElementById("tabs");return {tabs:tabs.parentElement===body,explorer:document.getElementById("device-explorer").parentElement===body,wrap:document.getElementById("wrap").parentElement===body,status:document.getElementById("status").parentElement===body}})()'),{tabs:true,explorer:true,wrap:true,status:true});
  await page.post(state);await page.post({type:'devices',serial:'phone'});
  await page.evaluate('deviceSelector.render({devices:[{serial:"phone",label:"Android device",state:"device",physical:true}],serial:"phone"});deviceSelector.setLoading(false)');
  for(const theme of ['dark','light'])for(const width of [240,360,480]){
    await page.viewport(width);
    await page.evaluate('document.body.className='+JSON.stringify('vscode-'+theme)+';document.body.style.setProperty("--vscode-menu-background",'+JSON.stringify(theme==='light'?'#fff':'#252526')+');document.body.style.setProperty("--vscode-menu-foreground",'+JSON.stringify(theme==='light'?'#202020':'#ccc')+');document.body.style.setProperty("--vscode-dropdown-background",'+JSON.stringify(theme==='light'?'#fff':'#333')+');document.querySelectorAll("select").forEach(select=>select.blur());document.activeElement?.blur()');
    await page.mouse('mouseMoved',0,0);await page.frames();
    const sizes=await page.evaluate('(()=>{const box=e=>{const r=e.getBoundingClientRect();const c=getComputedStyle(e);return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,cssWidth:c.width,minWidth:c.minWidth,maxWidth:c.maxWidth,flex:c.flex,display:c.display,borderRadius:c.borderRadius,backgroundColor:c.backgroundColor,borderColor:c.borderColor}};const toolbar=document.querySelector(".build-target-toolbar"),column=document.querySelector(".build-selection-column"),project=document.getElementById("build-project"),projectRow=project.closest(".build-project-row"),target=document.getElementById("build-target"),targetRow=target.closest(".build-target-row"),run=document.getElementById("build-run"),controls=document.querySelector(".build-debug-controls");return{toolbar:box(toolbar),column:box(column),project:box(project),projectRow:box(projectRow),target:box(target),targetRow:box(targetRow),run:box(run),controls:box(controls)}})()');
    assert.equal(Math.round(sizes.run.width),26);assert.ok(sizes.toolbar.width>0);
    const lines=await page.evaluate('(()=>{const rect=selector=>document.querySelector(selector).getBoundingClientRect().toJSON();return {project:rect(".build-project-line"),target:rect(".build-target-line"),device:rect(".build-device-row"),views:rect(".build-view-modes")}})()');
    assert.ok(Math.abs(lines.project.right-lines.target.right)<=1&&Math.abs(lines.device.right-lines.target.right)<=1,JSON.stringify({width,sizes,lines}));
    assert.ok(Math.abs(lines.views.right-lines.device.right)<=1&&Math.abs(sizes.controls.right-lines.target.right)<=1,JSON.stringify({width,sizes,lines}));
    assert.ok(sizes.projectRow.bottom<=sizes.targetRow.top,JSON.stringify({width,sizes}));
    assert.ok(Math.abs(sizes.projectRow.left-sizes.targetRow.left)<=1,JSON.stringify({width,sizes}));
    assert.equal(Math.round(sizes.projectRow.height),Math.round(sizes.targetRow.height));
    assert.ok(sizes.projectRow.width>0&&sizes.targetRow.width>0,JSON.stringify({width,sizes}));
    assert.ok(Math.abs(sizes.column.width-lines.project.width)<=1,JSON.stringify({width,sizes,lines}));
    assert.equal(sizes.projectRow.borderRadius,sizes.targetRow.borderRadius);
    assert.equal(sizes.projectRow.backgroundColor,sizes.targetRow.backgroundColor);
    assert.equal(sizes.projectRow.borderColor,sizes.targetRow.borderColor);
    await page.evaluate('document.body.style.setProperty("--vscode-icon-foreground",'+JSON.stringify(theme==='light'?'#333333':'#dddddd')+')');
    const attachGeometry=await page.evaluate('(()=>{const e=document.querySelector("#build-debug-attach-image svg"),r=e.getBoundingClientRect(),c=getComputedStyle(e);return{width:r.width,height:r.height,fill:c.fill,background:c.backgroundColor}})()');
    assert.equal(attachGeometry.width,18);assert.equal(attachGeometry.height,18);
    assert.equal(attachGeometry.fill,'rgb(115, 201, 145)');
    assert.equal(attachGeometry.background,'rgba(0, 0, 0, 0)');
    const properties=['backgroundColor','color','borderRadius','padding','borderWidth','boxShadow','maxHeight','overflowY','fontSize'];
    const styles=[];
    for(const id of ['dev','build-project','build-target']){
      const point=await page.evaluate('(()=>{const r=document.getElementById('+JSON.stringify(id)+').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()');
      await page.mouse('mousePressed',point.x,point.y);await page.mouse('mouseReleased',point.x,point.y);await page.frames();
      const actual=await page.evaluate('(()=>{const s=document.getElementById('+JSON.stringify(id)+'),p=getComputedStyle(s,"::picker(select)"),o=getComputedStyle(s.selectedOptions[0]),r=(s.id==="dev"?s.closest("#tab"):s).getBoundingClientRect(),first=s.options[0].getBoundingClientRect();return{open:s.matches(":open"),appearance:getComputedStyle(s).appearance,popup:Object.fromEntries('+JSON.stringify(properties)+'.map(k=>[k,p[k]])),option:{height:o.minHeight,padding:o.padding,radius:o.borderRadius,background:o.backgroundColor,check:getComputedStyle(s.selectedOptions[0],"::checkmark").content},left:r.left,firstLeft:first.left,firstRight:first.right,inset:parseFloat(p.paddingLeft)+parseFloat(p.borderLeftWidth)}})()');
      assert.equal(actual.open,true,id);assert.equal(actual.appearance,'base-select',id);if(id==='dev')assert.ok(Math.abs(actual.firstLeft-actual.inset-actual.left)<1,JSON.stringify(actual));
      if(id==='build-target')await variantPickerGeometry(page);
      assert.ok(actual.firstLeft>=0&&actual.firstRight<=width,JSON.stringify({width,id,actual}));styles.push(actual);await page.key('Escape');
    }
    assert.deepEqual(styles[0].popup,styles[1].popup);assert.deepEqual(styles[1].popup,styles[2].popup);
    const {check:deviceCheck,background:deviceBackground,...deviceOption}=styles[0].option,{check:projectCheck,background:projectBackground,...projectOption}=styles[1].option,{check:targetCheck,background:targetBackground,...targetOption}=styles[2].option;
    assert.deepEqual(deviceOption,projectOption);assert.deepEqual(targetOption,{...projectOption,padding:'6px 4px'});
    assert.equal(deviceBackground,styles[0].popup.backgroundColor);assert.equal(projectBackground,targetBackground);
    assert.equal(projectCheck,'none');assert.equal(targetCheck,'none');assert.equal(deviceCheck,'none');
    assert.ok(sizes.target.width>0,JSON.stringify({width,sizes}));
    assert.ok(sizes.controls.left >= sizes.target.right && Math.abs(sizes.controls.top - sizes.target.top) < 4,JSON.stringify({width,sizes}));
    for(const box of [sizes.toolbar,sizes.target,sizes.run,sizes.controls])assert.ok(box.left>=0&&box.right<=width&&box.bottom<=720,JSON.stringify({width,box}));
    if(width===360)await page.screenshot('run-mode-'+theme);
  }
  for (const [button, activeAction, action] of [['build-run','run','runApp'], ['build-debug-launch','debugLaunch','debugLaunch'], ['build-debug-attach','debugAttach','debugAttach']]) {
    await page.post({...state,running:true,activeAction,toolbarAction:action});
    assert.deepEqual(await page.evaluate('[...document.querySelectorAll(".build-debug-controls > button.active")].map(e=>e.id)'),[button,'build-stop']);
    await page.click(button); assert.equal(await page.evaluate('window.__hostMessages.at(-1).action'),action);
    await page.click('build-stop'); assert.equal(await page.evaluate('window.__hostMessages.at(-1).action'),'stop');
  }
  // 能力由宿主明确提供，故意与名称后缀相反，防止前端重新依赖targetVariant猜测。
  await page.post({ ...state, targetVariant: 'Release', targetDebuggable: true });
  assert.deepEqual(await page.evaluate('["build-debug-launch","build-debug-attach"].map(id=>document.getElementById(id).disabled)'), [false,false]);
  await page.post({ ...state, targetVariant: 'Debug', targetDebuggable: false });
  assert.deepEqual(await page.evaluate('["build-debug-launch","build-debug-attach"].map(id=>document.getElementById(id).disabled)'), [true,true]);
  await page.viewport(480);
  const variants = { ...state, targets: [
    { id: ':app:CnPhoneDebug', label: 'CnPhoneDebugApp', kind: 'application', buildable: true, debuggable: true, installable: true },
    { id: ':app:CnPhoneRelease', label: 'CnPhoneReleaseApp', kind: 'application', buildable: true, debuggable: false, installable: false }
  ], target: ':app:CnPhoneDebug', targetVariant: 'CnPhoneDebug', targetBuildable: true, targetDebuggable: true, targetInstallable: true };
  await page.post(variants);
  const targetPoint = await page.evaluate('(()=>{const r=document.getElementById("build-target").getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()');
  await page.mouse('mousePressed', targetPoint.x, targetPoint.y); await page.mouse('mouseReleased', targetPoint.x, targetPoint.y); await page.frames();
  assert.equal(await page.evaluate('document.getElementById("build-target").matches(":open")'), true);
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#build-target option")].map(o=>o.textContent)'), ['CnPhoneDebugApp', 'CnPhoneReleaseApp']);
  await page.screenshot('variants-debug-release-open');
  const beforeTargetSelection = await page.evaluate('window.__hostMessages.length');
  assert.equal(await page.evaluate('document.activeElement.id'), 'build-target-search');
  // 搜索接管初始焦点，首次下键进入首项，再下移到 Release；保持原有精确单消息断言。
  await page.key('ArrowDown');
  assert.equal(await page.evaluate('document.activeElement.value'), ':app:CnPhoneDebug');
  await page.key('ArrowDown'); await page.key('Enter');
  assert.deepEqual(await page.evaluate('window.__hostMessages.slice(' + beforeTargetSelection + ')'), [{ type: 'buildPanel', action: 'target', value: ':app:CnPhoneRelease' }]);
  await page.post({ ...variants, target: ':app:CnPhoneRelease', targetVariant: 'CnPhoneRelease', targetDebuggable: false, targetInstallable: false });
  assert.deepEqual(await page.evaluate('["build-debug-launch","build-debug-attach","build-run","build-target"].map(id=>document.getElementById(id).disabled)'), [true,true,true,false]);
  await page.screenshot('variants-release-controls');
  await page.post({ ...variants, targetInstallable: false });
  assert.deepEqual(await page.evaluate('["build-debug-launch","build-debug-attach","build-run"].map(id=>document.getElementById(id).disabled)'), [true,false,true]);
  await page.post(variants);
  await page.post({...variants,stopping:true,activeAction:'debugLaunch'});
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll(".build-debug-controls > button")].map(e=>e.disabled)'),[true,true,true,false]);
  await page.post(state);assert.equal(await page.evaluate('document.getElementById("build-run-icon").className'),'codicon codicon-play');
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：工具栏颜色、右下Loading、右下蓝点及真实浏览器点击。
 * 受影响对象：Device Tools 生产模板、build-panel.js/css、三个启动按钮和 Stop。
 * 复现路径：Node>=22 与 Edge，240/480px、深浅主题下投递加载/运行/停止/失败快照，点击每个可用动作。
 * 测试范围：无Gradle项目或无变体时四按钮全禁用，Stop启用红色/禁用主题灰色及禁用不发送动作，Run/Launch/Attach颜色、Run启用时悬停与按下反馈及禁用时保持背景、8px Loading右下各内缩2px及90%不透明度、5px蓝点右下各内缩5px及主图标中心可见、真实坐标命中区、状态矩阵、布局不跳动、禁用和零页面异常。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="toolbar activity" tests/logcat-browser.test.js。
 * 预期结果：绿色启动、可用Stop红色且禁用Stop灰色、Loading转蓝点，按钮矩阵与点击消息一致，停止保留角标后清除。
 * 判据：真实计算样式、矩形及宿主消息全部满足断言；不替代真机调试连接验证。
 */
// 功能：在实际浏览器中验证独立状态角标及运行矩阵。
// 输入：生产页面及宿主快照，前置条件是 Edge 可启动。
// 输出：几何、颜色、动画、点击消息断言及深浅主题截图。
// 验证：上述 toolbar activity 浏览器入口。
test('Device Tools browser toolbar activity colors and mode matrix', { skip: !enabled, timeout: 60000 }, async t => {
  const c = new AbortController(), deadline = setTimeout(() => c.abort(new Error('工具栏浏览器验证超时')), 45000);
  t.after(() => clearTimeout(deadline));
  const page = await browserBase(t, await deviceToolsFixture(), c.signal);
  const ids = ['build-run', 'build-debug-launch', 'build-debug-attach'];
  const state = { type: 'buildState', project: 'root', projects: [{ id: 'root', label: 'Project' }],
    targets: [{ id: ':app:assembleDebug', label: 'Debug', kind: 'application', debuggable: true, installable: true, buildable: true }],
    target: ':app:assembleDebug', targetBuildable: true, targetDebuggable: true, targetInstallable: true, busy: false, running: false };
  await page.post({ type: 'devices', serial: 'phone' });
  for (const theme of ['dark', 'light']) for (const width of [240, 480]) {
    await page.viewport(width);
    await page.evaluate('document.body.className=' + JSON.stringify('vscode-' + theme) + ';document.body.style.setProperty("--vscode-disabledForeground",' + JSON.stringify(theme === 'dark' ? '#808080' : '#707070') + ')');
    await page.post(state);
    const disabledStop = await page.evaluate('(()=>{const e=document.getElementById("build-stop"),r=e.getBoundingClientRect();return {disabled:e.disabled,color:getComputedStyle(e).color,opacity:getComputedStyle(e).opacity,x:r.x+r.width/2,y:r.y+r.height/2}})()');
    assert.equal(disabledStop.disabled, true);
    assert.equal(disabledStop.color, theme === 'dark' ? 'rgb(128, 128, 128)' : 'rgb(112, 112, 112)');
    assert.equal(disabledStop.opacity, '0.4');
    const beforeStopClick = await page.evaluate('window.__hostMessages.length');
    await page.mouse('mouseMoved', disabledStop.x, disabledStop.y); await page.mouse('mousePressed', disabledStop.x, disabledStop.y); await page.mouse('mouseReleased', disabledStop.x, disabledStop.y); await page.mouse('mouseMoved', 0, 0); await page.frames();
    assert.equal(await page.evaluate('window.__hostMessages.length'), beforeStopClick);
    assert.equal(await page.evaluate('getComputedStyle(document.getElementById("build-stop")).color'), disabledStop.color);
    const baseline = await page.evaluate('Array.from(document.querySelectorAll(".build-debug-controls>button"),e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})');
    await page.evaluate('document.body.style.setProperty("--vscode-button-secondaryBackground","rgb(18, 52, 86)");document.body.style.setProperty("--vscode-toolbar-hoverBackground","rgb(171, 205, 239)")');
    for (const id of ids) {
      const point = await page.evaluate('(()=>{const r=document.getElementById(' + JSON.stringify(id) + ').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
      assert.equal(await page.evaluate('getComputedStyle(document.getElementById(' + JSON.stringify(id) + ')).backgroundColor'), id === 'build-run' ? 'rgb(18, 52, 86)' : 'rgba(0, 0, 0, 0)');
      await page.mouse('mouseMoved', point.x, point.y); await page.frames();
      assert.equal(await page.evaluate('getComputedStyle(document.getElementById(' + JSON.stringify(id) + ')).backgroundColor'), 'rgb(171, 205, 239)', id + ' hover');
      await page.mouse('mousePressed', point.x, point.y); await page.frames();
      assert.equal(await page.evaluate('getComputedStyle(document.getElementById(' + JSON.stringify(id) + ')).backgroundColor'), 'rgb(171, 205, 239)', id + ' press');
      await page.mouse('mouseReleased', point.x, point.y); await page.mouse('mouseMoved', 0, 0); await page.frames();
    }
    await page.post({ ...state, targetInstallable: false });
    const disabledPoint = await page.evaluate('(()=>{const r=document.getElementById("build-run").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
    const messagesBeforeDisabled = await page.evaluate('window.__hostMessages.length');
    await page.mouse('mouseMoved', disabledPoint.x, disabledPoint.y); await page.frames();
    assert.equal(await page.evaluate('getComputedStyle(document.getElementById("build-run")).backgroundColor'), 'rgb(18, 52, 86)', '禁用Run不显示悬停背景');
    await page.mouse('mousePressed', disabledPoint.x, disabledPoint.y); await page.frames();
    assert.equal(await page.evaluate('getComputedStyle(document.getElementById("build-run")).backgroundColor'), 'rgb(18, 52, 86)', '禁用Run不显示按下背景');
    await page.mouse('mouseReleased', disabledPoint.x, disabledPoint.y); await page.mouse('mouseMoved', 0, 0); await page.frames();
    assert.equal(await page.evaluate('window.__hostMessages.length'), messagesBeforeDisabled);
    await page.post(state);
    for (const [index, action] of ['runApp', 'debugLaunch', 'debugAttach'].entries()) {
      await page.post({ ...state, toolbarAction: action, operationAction: action, busy: true });
      const loading = await page.evaluate('(()=>{const e=document.getElementById(' + JSON.stringify(ids[index]) + '),s=getComputedStyle(e,"::after");return {activity:e.dataset.activity,animation:s.animationName,width:s.width,height:s.height,right:s.right,bottom:s.bottom,opacity:s.opacity,pointer:s.pointerEvents,color:getComputedStyle(e).color}})()');
      assert.deepEqual(loading, { activity: 'loading', animation: 'build-action-spin', width: '8px', height: '8px', right: '2px', bottom: '2px', opacity: '0.9', pointer: 'none', color: 'rgb(115, 201, 145)' });
      await page.post({ ...state, toolbarAction: action, running: true });
      assert.deepEqual(await page.evaluate('Array.from(document.querySelectorAll(".build-debug-controls>button"),e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})'), baseline);
      assert.deepEqual(await page.evaluate('Array.from(document.querySelectorAll(".build-debug-controls>button"),e=>e.disabled)'), [false, false, action === 'debugLaunch', false]);
      assert.deepEqual(await page.evaluate('(()=>{const s=getComputedStyle(document.getElementById(' + JSON.stringify(ids[index]) + '),"::after");return [s.width,s.height,s.right,s.bottom,s.backgroundColor]})()'), ['5px', '5px', '5px', '5px', 'rgb(55, 148, 255)']);
      assert.equal(await page.evaluate('getComputedStyle(document.getElementById("build-stop")).color'), 'rgb(241, 76, 76)');
      const geometry = await page.evaluate('(()=>{const e=document.getElementById(' + JSON.stringify(ids[index]) + '),r=e.getBoundingClientRect(),i=e.firstElementChild.getBoundingClientRect(),s=getComputedStyle(e,"::after"),w=parseFloat(s.width),h=parseFloat(s.height),x=r.right-parseFloat(s.right)-w,y=r.bottom-parseFloat(s.bottom)-h;return {distance:Math.hypot(i.x+i.width/2-x-w/2,i.y+i.height/2-y-h/2),radius:w/2,right:x+w,bottom:y+h,viewport:innerWidth}})()');
      assert.ok(geometry.distance > geometry.radius, JSON.stringify(geometry));
      assert.ok(geometry.right <= geometry.viewport, JSON.stringify(geometry));
      for (const [i, next] of ['runApp', 'debugLaunch', 'debugAttach'].entries()) {
        const point = await page.evaluate('(()=>{const r=document.getElementById(' + JSON.stringify(ids[i]) + ').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
        const before = await page.evaluate('window.__hostMessages.length');
        await page.mouse('mousePressed', point.x, point.y); await page.mouse('mouseReleased', point.x, point.y); await page.frames();
        if (action === 'debugLaunch' && next === 'debugAttach') assert.equal(await page.evaluate('window.__hostMessages.length'), before);
        else assert.equal(await page.evaluate('window.__hostMessages.at(-1).action'), next);
      }
      await page.post({ ...state, toolbarAction: action, stopping: true });
      assert.equal(await page.evaluate('document.getElementById(' + JSON.stringify(ids[index]) + ').dataset.activity'), 'running');
      await page.post({ ...state, toolbarAction: action, running: true, status: 'Failed', error: 'Start failed' });
      assert.equal(await page.evaluate('document.getElementById(' + JSON.stringify(ids[index]) + ').dataset.activity'), 'idle');
      await page.post(state);
      assert.equal(await page.evaluate('getComputedStyle(document.getElementById("build-stop")).color'), disabledStop.color, '运行结束后Stop恢复主题灰色');
    }
    await page.post({ ...state, toolbarAction: 'debugAttach', running: true });
    await page.screenshot('toolbar-activity-' + theme + '-' + width);
  }
  await page.post({ ...state, project: '', projects: [], target: '', targets: [], running: false, toolbarAction: undefined });
  assert.deepEqual(await page.evaluate('Array.from(document.querySelectorAll(".build-debug-controls>button"),e=>e.disabled)'), [true, true, true, true]);
  await page.post({ ...state, target: '', targets: [], running: false, toolbarAction: undefined });
  assert.deepEqual(await page.evaluate('Array.from(document.querySelectorAll(".build-debug-controls>button"),e=>e.disabled)'), [true, true, true, true]);
  await page.post(state);
  assert.deepEqual(await page.evaluate('Array.from(document.querySelectorAll(".build-debug-controls>button:not(#build-stop)"),e=>e.dataset.activity)'), ['idle', 'idle', 'idle']);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：variants 搜索原生 picker 的文本过滤、键盘隔离和项目生命周期。
 * 受影响对象：deviceToolsFixture、browserBase、initBuildPanel、动态 input/空提示、完整 select.options、CSS 开合通知和 target 消息。
 * 复现路径：Node>=22、支持 base-select 的 Edge，加载生产 Device Tools 模板一次；通过 CDP 鼠标打开、文本和输入法输入、原生按下/释放及宿主快照更新。
 * 测试范围：240/480px 深浅主题截图、popup 外宽/left 对齐父行和输入加三个能力按钮完整命中区，label/id 大小写/trim/中文/特殊字符、无结果/清空、当前项隐藏、Space/keyup/输入法、一次 Escape/外点重开、上下键/原生 Enter 和鼠标选择、同项目刷新及项目/忙碌/空态关闭。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="variants search" tests/logcat-browser.test.js；LOGCAT_BROWSER_ARTIFACT_DIR 可指定截图目录。
 * 预期结果：只隐藏 option，不丢失选项或改值；搜索无宿主消息；关闭清查询；同项目保留输入节点、焦点和查询；仅真实选项提交一条精确 target。
 * 判据：所有消息、焦点、结构、布局和事件断言通过，页面无异常，截图人工核验完整可读且深浅主题正确；不替代真机验收。
 */
// 功能：验证原生变体搜索、父行几何和选择生命周期，不访问生产闭包。
// 输入：生产页面、多语种显式能力快照和真实鼠标/键盘输入。
// 输出：过滤、焦点、父行外框、单消息及深浅主题宽窄截图断言。
// 验证：上述 variants search 浏览器定向入口。
test('variants search', { skip: !enabled, timeout: 60000 }, async t => {
  const controller = new AbortController(), deadline = setTimeout(() => controller.abort(new Error('变体搜索浏览器截止')), 45000);
  t.after(() => clearTimeout(deadline));
  const page = await browserBase(t, await deviceToolsFixture(), controller.signal);
  const state = { type: 'buildState', project: 'root', projects: [{ id: 'root', label: 'Project' }, { id: 'other', label: '其他工程' }],
    targets: [{ id: ':app:CnPhoneDebug', label: '应用 | 中文 Debug', kind: 'application', buildable: true, debuggable: true, installable: true }, { id: ':lib:DemoRelease', label: 'Library | release', kind: 'library', buildable: true, debuggable: false, installable: false }, { id: ':special:[x]+.*', label: '特殊 <&> [x]+.*', kind: 'application', buildable: false, debuggable: false, installable: false }],
    target: ':app:CnPhoneDebug', targetBuildable: true, targetDebuggable: true, targetInstallable: true, busy: false, status: 'Ready' };
  await page.post(state);
  await page.evaluate(`(() => {
    window.__variantInput = document.getElementById('build-target-search');
    window.__variantEvents = [];
    for (const type of ['compositionstart','compositionupdate','compositionend','keyup','change'])
      window.__variantInput.addEventListener(type, event => window.__variantEvents.push({ type, key: event.key, composing: event.isComposing }));
  })()`);
  const baseline = await page.evaluate('window.__hostMessages.length');
  // 功能：以原生 CDP 鼠标命中元素中心，不调用 DOM click()。
  // 输入：可见元素的 DOM 选择器，前置条件是生产页面已完成布局。
  // 输出：实际鼠标按下释放事件和完成后的布局。
  // 验证：本入口 picker、输入清除按钮、外点、项目和 option 点击路径。
  async function pointer(selector) {
    const point = await page.evaluate(`(() => { const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,height:r.height} })()`);
    assert.ok(point.width > 0 && point.height > 0, selector);
    await page.mouse('mousePressed', point.x, point.y); await page.mouse('mouseReleased', point.x, point.y); await page.frames();
  }
  // 功能：读取公开 DOM 的搜索、完整选项和焦点，不访问生产闭包。
  // 输入：无参数，前置条件是生产构建面板已初始化。
  // 输出：供断言的展开、文本、节点身份、焦点和可见选项快照。
  // 验证：本入口每次过滤、开合、快照刷新和提交的结构/状态断言。
  async function view() {
    return page.evaluate(`(() => {
      const s=document.getElementById('build-target'),i=document.getElementById('build-target-search'),e=document.getElementById('build-target-search-empty');
      return {open:s.matches(':open'),value:s.value,query:i.value,focus:document.activeElement.id,activeValue:document.activeElement.value,
        sameInput:i===window.__variantInput,disabled:s.disabled,empty:e.hidden,ids:[...s.options].map(o=>o.value),
        visible:[...s.options].filter(o=>!o.hidden).map(o=>o.value),hiddenLayout:[...s.options].filter(o=>o.hidden).every(o=>o.getClientRects().length===0),
        nested:i.parentNode.matches('div[data-variant-search]')&&i.parentNode.parentNode===s&&e.parentNode===s&&e.parentNode!==i.parentNode};
    })()`);
  }
  // 功能：用真实鼠标打开 picker 并检查搜索初始焦点。
  // 输入：无参数，前置条件是变体已关闭且可用。
  // 输出：展开且搜索获得焦点、清空查询的断言。
  // 验证：本入口首次打开、Escape/外点后重开和宿主状态恢复路径。
  async function open() {
    assert.equal((await view()).open, false);
    await pointer('#build-target');
    const actual = await view();
    assert.equal(actual.open, true); assert.equal(actual.focus, 'build-target-search'); assert.equal(actual.query, ''); assert.equal(actual.sameInput, true);
  }
  // 功能：使用原生 Ctrl+A/Backspace 和 CDP 文本输入替换查询。
  // 输入：查询字符串，前置条件是 picker 已展开且输入可见。
  // 输出：真实 input 事件和完成过滤后的布局，不直接设置 input.value。
  // 验证：本入口全部匹配、清空、无结果和项目刷新场景。
  async function query(text) {
    await pointer('#build-target-search');
    await page.key('a', 2); await page.key('Backspace');
    if (text) await page.type(text);
  }
  // 功能：断言指定索引后的完整宿主消息，检测额外或重复动作。
  // 输入：消息起始索引和期望数组，前置条件是真实交互已经完成。
  // 输出：精确单次提交或零消息的成功/失败断言。
  // 验证：本入口所有搜索、Enter、Escape 与原生选项提交路径。
  async function messagesSince(index, expected = []) {
    assert.deepEqual(await page.evaluate('window.__hostMessages.slice(' + index + ')'), expected);
  }
  for (const theme of ['dark', 'light']) for (const width of [240, 480]) {
    const light = theme === 'light', bg = light ? '#ffffff' : '#252526', fg = light ? '#202020' : '#cccccc';
    await page.viewport(width);
    await page.evaluate(`(() => {
      document.body.className=${JSON.stringify('vscode-' + theme)};
      const vars={'menu-background':${JSON.stringify(bg)},'menu-foreground':${JSON.stringify(fg)},'dropdown-background':${JSON.stringify(bg)},'dropdown-foreground':${JSON.stringify(fg)},'input-background':${JSON.stringify(bg)},'input-foreground':${JSON.stringify(fg)},'descriptionForeground':${JSON.stringify(fg)},'focusBorder':'#007acc','menu-border':${JSON.stringify(light ? '#b8b8b8' : '#454545')}};
      for(const [name,value] of Object.entries(vars))document.body.style.setProperty('--vscode-'+name,value);
      document.body.style.backgroundColor=${JSON.stringify(bg)};document.body.style.color=${JSON.stringify(fg)};
    })()`);
    await open(); await query('  RELEASE  ');
    await variantPickerGeometry(page);
    let actual = await view();
    assert.equal(actual.nested, true); assert.deepEqual(actual.ids, state.targets.map(item => item.id));
    assert.deepEqual(actual.visible, [state.targets[1].id]); assert.equal(actual.value, state.target); assert.equal(actual.hiddenLayout, true);
    const geometry = await page.evaluate(`(() => {const i=document.getElementById('build-target-search'),r=i.getBoundingClientRect(),o=[...document.getElementById('build-target').options].find(o=>!o.hidden).getBoundingClientRect(),s=getComputedStyle(i);return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,height:r.height,optionTop:o.top,color:s.color,background:s.backgroundColor,buttons:[...document.querySelectorAll('#build-target .variant-capability-filters>button')].map(button=>{const b=button.getBoundingClientRect();return {left:b.left,right:b.right,width:b.width,height:b.height}})}})()`);
    assert.ok(geometry.left >= 0 && geometry.right <= width && geometry.top >= 0 && geometry.bottom <= 720, JSON.stringify(geometry));
    assert.ok(geometry.height >= 28 && geometry.optionTop >= geometry.bottom, JSON.stringify(geometry));
    assert.equal(geometry.buttons.length, 3);
    let searchRight = geometry.right;
    for (const button of geometry.buttons) {
      assert.equal(button.width, 20); assert.equal(button.height, 20);
      assert.ok(button.left >= searchRight && button.right <= width, JSON.stringify(geometry)); searchRight = button.right;
    }
    assert.equal(geometry.background, light ? 'rgb(255, 255, 255)' : 'rgb(37, 37, 38)');
    assert.equal(geometry.color, light ? 'rgb(32, 32, 32)' : 'rgb(204, 204, 204)');
    await page.screenshot('variants-search-' + theme + '-' + width + '-filtered');
    await query('不存在的变体'); actual = await view();
    assert.deepEqual(actual.visible, []); assert.equal(actual.empty, false); assert.equal(actual.value, state.target);
    assert.ok(await page.evaluate('document.getElementById("build-target-search-empty").getBoundingClientRect().height>0'));
    await page.screenshot('variants-search-' + theme + '-' + width + '-empty');
    await query(''); actual = await view();
    assert.deepEqual(actual.visible, state.targets.map(item => item.id)); assert.equal(actual.empty, true);
    await page.screenshot('variants-search-' + theme + '-' + width + '-cleared');
    await page.key('Escape'); actual = await view();
    assert.equal(actual.open, false); assert.equal(actual.focus, 'build-target'); assert.equal(actual.query, '');
    await messagesSince(baseline);
  }
  await open();
  for (const [text, ids] of [['  :LIB:demorelease ', [state.targets[1].id]], ['中文', [state.targets[0].id]], ['[x]+.*', [state.targets[2].id]], ['<&>', [state.targets[2].id]], [' \t ', state.targets.map(item => item.id)]]) {
    await query(text); const actual = await view();
    assert.deepEqual(actual.visible, ids, text); assert.equal(actual.value, state.target); assert.deepEqual(actual.ids, state.targets.map(item => item.id));
  }
  await query('Debug'); await page.key(' ');
  assert.equal((await view()).query, 'Debug ');
  assert.equal((await view()).focus, 'build-target-search');
  assert.equal((await view()).open, true);
  assert.ok(await page.evaluate('window.__variantEvents.some(event=>event.type==="keyup"&&event.key===" ")'));
  await page.key('Enter'); assert.equal((await view()).open, true); await messagesSince(baseline);
  await query(''); await page.ime('中文');
  assert.equal((await view()).query, '中文'); assert.equal((await view()).focus, 'build-target-search');
  await page.type('中文');
  assert.ok(await page.evaluate('["compositionstart","compositionupdate","compositionend"].every(type=>window.__variantEvents.some(event=>event.type===type))'));
  assert.deepEqual((await view()).visible, [state.targets[0].id]);
  await page.key('Enter'); assert.equal((await view()).open, true); await messagesSince(baseline);
  // 点击原生 search 清除按钮，验证真实清除默认行为而非直接派发 input。
  await query('missing');
  const clearPoint = await page.evaluate('(()=>{const r=document.getElementById("build-target-search").getBoundingClientRect();return{x:r.right-12,y:r.y+r.height/2}})()');
  await page.mouse('mousePressed', clearPoint.x, clearPoint.y); await page.mouse('mouseReleased', clearPoint.x, clearPoint.y); await page.frames();
  assert.equal((await view()).query, ''); assert.deepEqual((await view()).visible, state.targets.map(item => item.id));
  await query('missing'); await page.key('ArrowDown'); await page.key('ArrowUp');
  assert.equal((await view()).focus, 'build-target-search'); assert.equal((await view()).value, state.target);
  await page.key('Escape'); assert.equal((await view()).open, false); assert.equal((await view()).focus, 'build-target');
  await open(); await query('release');
  await pointer('#build-root-count');
  assert.equal((await view()).open, false); assert.equal((await view()).query, '');
  assert.ok(await page.evaluate('window.__variantEvents.some(event=>event.type==="change")'), '真实失焦应产生 input change');
  await open(); assert.deepEqual((await view()).visible, state.targets.map(item => item.id)); await messagesSince(baseline);
  await query('release');
  const refreshed = { ...state, targets: [...state.targets, { id: ':new:Release', label: '新增 release', kind: 'application', buildable: true, debuggable: false, installable: true }] };
  await page.post(refreshed);
  let actual = await view();
  assert.equal(actual.sameInput, true); assert.equal(actual.focus, 'build-target-search'); assert.equal(actual.query, 'release'); assert.equal(actual.open, true);
  assert.deepEqual(actual.ids, refreshed.targets.map(item => item.id)); assert.deepEqual(actual.visible, [state.targets[1].id, ':new:Release']);
  const reduced = { ...refreshed, targets: refreshed.targets.filter(item => item.id !== ':special:[x]+.*') };
  await page.post(reduced); actual = await view();
  assert.equal(actual.sameInput, true); assert.equal(actual.focus, 'build-target-search'); assert.equal(actual.query, 'release'); assert.equal(actual.open, true);
  assert.deepEqual(actual.ids, reduced.targets.map(item => item.id)); assert.deepEqual(actual.visible, [state.targets[1].id, ':new:Release']);
  await page.type(' '); assert.equal((await view()).query, 'release ');
  await page.key('ArrowUp'); assert.equal((await view()).activeValue, ':new:Release');
  await page.key('Escape'); actual = await view();
  assert.equal(actual.open, false); assert.equal(actual.focus, 'build-target'); assert.equal(actual.value, state.target); await messagesSince(baseline);
  // 搜索 Enter 不提交；方向键进入可见 option 后，原生 Enter 必须只提交目标一次。
  await open(); await query('release'); await page.key('Enter'); await messagesSince(baseline);
  await page.key('ArrowDown'); assert.equal((await view()).activeValue, ':lib:DemoRelease');
  await page.key('Enter');
  await messagesSince(baseline, [{ type: 'buildPanel', action: 'target', value: ':lib:DemoRelease' }]);
  assert.equal((await view()).open, false); assert.equal((await view()).value, ':lib:DemoRelease');
  await page.post(state); await open(); await query('[x]+.*');
  const beforeMouse = await page.evaluate('window.__hostMessages.length');
  await pointer('#build-target option:not([hidden])');
  await messagesSince(beforeMouse, [{ type: 'buildPanel', action: 'target', value: ':special:[x]+.*' }]);
  assert.equal((await view()).open, false); assert.equal((await view()).value, ':special:[x]+.*');
  const beforeLifecycle = await page.evaluate('window.__hostMessages.length');
  for (const change of [{ project: 'other' }, { busy: true }, { stopping: true }, { targets: [], target: '' }]) {
    await page.post(state); await open(); await query('missing');
    await page.post({ ...state, ...change }); actual = await view();
    assert.equal(actual.open, false); assert.equal(actual.query, ''); assert.equal(actual.sameInput, true); assert.equal(actual.empty, true);
    assert.equal(actual.disabled, !!(change.busy || change.stopping || change.targets));
    assert.deepEqual(actual.ids, change.targets ? [''] : state.targets.map(item => item.id));
    await messagesSince(beforeLifecycle);
  }
  await page.post(state); await open(); await query('release'); await pointer('#build-root-count');
  await pointer('#build-project'); await page.key('ArrowDown'); await page.key('Enter');
  await messagesSince(beforeLifecycle, [{ type: 'buildPanel', action: 'project', value: 'other' }]);
  actual = await view(); assert.equal(actual.open, false); assert.equal(actual.query, ''); assert.equal(actual.value, state.target);
  assert.equal(await page.evaluate('window.__hostMessages.filter(message=>message.type==="buildPanel"&&message.action==="sync").length'), 1);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：变体名称在原生弹窗单行省略，保留完整文本与右侧能力列，外框对齐按钮父行。
 * 受影响对象：deviceToolsFixture、browserBase、initBuildPanel、build-target-row、原生 picker/search/filter/option/尾图标及 target 消息。
 * 复现路径：Node>=22、支持 base-select 的 Edge；加载生产页面，投递完整 install/bundle 连续长任务名加 App 后缀、中文特殊任务名加 Special 后缀的显式能力快照；240/480px 深浅主题真鼠标打开，真实输入并用方向键和 Enter 提交。
 * 测试范围：外宽和 left 与父行误差各不超过 1px、输入及三个无间距的 20×20px 正方形筛选命中区、完整 label/title/aria、典型标签无空格或竖线且后缀完整、长文字单行省略、尾图标不覆盖、install/bundle 搜索和原始 id 单消息。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="variant full names" tests/logcat-browser.test.js；LOGCAT_BROWSER_ARTIFACT_DIR 指定截图目录。
 * 预期结果：完整任务名及 Owner 后缀原样保留，不改大小写或删除词语；popup 使用父行外框，搜索和文字完整可读，只有原生 option Enter 提交一条 target。
 * 判据：真实 DOM/文本行框、计算盒模型、滚动尺寸及精确消息全部符合断言，页面零异常，四组深浅/宽窄截图需人工核验；不以 CSS 字符串或旧测试结果代替本入口。
 */
// 功能：验证完整任务名加 Owner 后缀、父行对齐和原生搜索选择构成的单一变体展示契约。
// 输入：生产 Device Tools 页面与保留原始长 id、完整任务名及 Owner 后缀 label 的明确能力状态。
// 输出：布局、文字、图标、关键词过滤、单次原始 id 消息及深浅宽窄截图。
// 验证：上述 variant full names 浏览器入口，对应 build-panel-ui.test.js 同名文本契约。
test('variant full names', { skip: !enabled, timeout: 60000 }, async t => {
  const controller = new AbortController(), deadline = setTimeout(() => controller.abort(new Error('完整变体名浏览器截止')), 45000);
  t.after(() => clearTimeout(deadline));
  const page = await browserBase(t, await deviceToolsFixture(), controller.signal);
  const targets = [
    { id: ':app:installCnPhoneInternationalEnterpriseCustomerAcceptanceContinuousIntegrationRelease', label: 'installCnPhoneInternationalEnterpriseCustomerAcceptanceContinuousIntegrationReleaseApp', kind: 'application', buildable: true, installable: true, debuggable: true },
    { id: ':app:bundleCnPhoneInternationalEnterpriseCustomerAcceptanceContinuousIntegrationRelease', label: 'bundleCnPhoneInternationalEnterpriseCustomerAcceptanceContinuousIntegrationReleaseApp', kind: 'application', buildable: true, installable: true, debuggable: false },
    { id: ':special:中文<&>[x]+.*', label: '特殊中文<&>[x]+.*DebugSpecial', kind: 'library', buildable: true, installable: false, debuggable: false },
  ];
  const state = { type: 'buildState', project: 'root', projects: [{ id: 'root', label: 'Project' }], targets,
    target: targets[2].id, targetBuildable: true, targetInstallable: false, targetDebuggable: false, busy: false, status: 'Ready' };
  await page.post(state);
  // 功能：以可见元素真实边界中心发送原生鼠标事件，不直接 click 或 showPicker。
  // 输入：生产 DOM 选择器；前置条件是元素可见且位于当前视口。
  // 输出：鼠标按下、释放与已完成的布局；空命中区或越界直接失败。
  // 验证：本入口每次打开 popup 与关键词输入的真实命中路径。
  async function pointer(selector) {
    const point = await page.evaluate(`(() => {const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,height:r.height,viewport:innerWidth}})()`);
    assert.ok(point.width > 0 && point.height > 0 && point.x >= 0 && point.x <= point.viewport && point.y >= 0 && point.y <= 720, JSON.stringify({ selector, point }));
    await page.mouse('mousePressed', point.x, point.y); await page.mouse('mouseReleased', point.x, point.y); await page.frames();
  }
  // 功能：通过原生输入替换查询并断言生产过滤结果，不改写 input.value。
  // 输入：关键词及对应记录下标；前置条件是 picker 已展开。
  // 输出：可见原始 id、完整选项保留和选值不变的断言。
  // 验证：本入口 install、bundle 和清空查询路径。
  async function query(text, indices) {
    await pointer('#build-target-search'); await page.key('a', 2); await page.key('Backspace');
    if (text) await page.type(text);
    const actual = await page.evaluate(`(() => {const s=document.getElementById('build-target');return {open:s.matches(':open'),focus:document.activeElement.id,query:document.getElementById('build-target-search').value,value:s.value,ids:[...s.options].map(o=>o.value),visible:[...s.options].filter(o=>!o.hidden).map(o=>o.value)}})()`);
    assert.equal(actual.open, true); assert.equal(actual.focus, 'build-target-search'); assert.equal(actual.query, text);
    assert.equal(actual.value, state.target); assert.deepEqual(actual.ids, targets.map(item => item.id));
    assert.deepEqual(actual.visible, indices.map(index => targets[index].id));
  }
  // 功能：读取标签真实行框和尾图标，验证长名称单行省略而不遮盖图标。
  // 输入：已展开的生产 picker；前置条件是全部选项未被过滤。
  // 输出：逐条校验完整 label/title/aria、单行行框和图标边界。
  // 验证：本入口 240/480px 深浅主题四组完整名字布局。
  async function fullLabels() {
    const options = await page.evaluate(`(() => {
      const box=element=>{const r=element.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
      return [...document.getElementById('build-target').options].map(option=>{
        const label=option.querySelector('.variant-option-label'),badges=option.querySelector('.variant-option-capabilities'),range=document.createRange(),style=getComputedStyle(label);
        range.selectNodeContents(label);
        return {id:option.value,text:option.textContent,title:option.title,aria:option.getAttribute('aria-label'),option:box(option),label:{...box(label),text:label.textContent,children:label.children.length,clientWidth:label.clientWidth,scrollWidth:label.scrollWidth,clientHeight:label.clientHeight,scrollHeight:label.scrollHeight,whiteSpace:style.whiteSpace,textOverflow:style.textOverflow},
          lines:[...range.getClientRects()].map(r=>({left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height})),badges:box(badges),
          icons:[...badges.children].map(icon=>({name:icon.className,...box(icon)}))};
      });
    })()`);
    assert.equal(options.length, targets.length);
    const expectedIcons = [['debug', 'server-environment', 'package'], ['server-environment', 'package'], ['package']];
    for (const [index, actual] of options.entries()) {
      const expected = targets[index], label = actual.label, evidence = JSON.stringify(actual);
      assert.equal(actual.id, expected.id); assert.equal(actual.text, expected.label); assert.equal(label.text, expected.label);
      assert.doesNotMatch(label.text, /[\s|]/, '完整任务名与 Owner 后缀之间不得含空格或竖线');
      assert.ok(label.text.endsWith(index < 2 ? 'App' : 'Special'), 'Owner 首字母大写后缀必须完整保留');
      assert.equal(label.children, 0, '中文特殊字符仅作为文字');
      assert.ok(actual.title.startsWith(expected.label), evidence); assert.equal(actual.aria, actual.title);
      assert.ok(label.width > 0 && label.height > 0, evidence);
      assert.ok(label.scrollHeight <= label.clientHeight + 1, evidence);
      assert.equal(label.textOverflow, 'ellipsis', evidence); assert.equal(label.whiteSpace, 'nowrap', evidence);
      if (index < 2) assert.ok(label.scrollWidth > label.clientWidth, '长名字必须触发省略：' + evidence);
      assert.equal(new Set(actual.lines.map(line => line.top)).size, 1, '选项名称只占一行：' + evidence);
      assert.equal(actual.badges.width, expectedIcons[index].length * 20, evidence);
      assert.ok(label.left >= actual.option.left && label.right <= actual.badges.left && actual.badges.right <= actual.option.right, evidence);
      assert.deepEqual(actual.icons.map(icon => icon.name), expectedIcons[index].map(name => 'codicon codicon-' + name));
      let right = actual.badges.left;
      for (const icon of actual.icons) {
        assert.equal(icon.width, 20); assert.equal(icon.height, 20);
        assert.ok(icon.left >= right && icon.top >= actual.option.top && icon.bottom <= actual.option.bottom && icon.right <= actual.badges.right, evidence);
        right = icon.right;
      }
    }
  }
  const baseline = await page.evaluate('window.__hostMessages.length');
  for (const theme of ['dark', 'light']) for (const width of [240, 480]) {
    const light = theme === 'light', bg = light ? '#ffffff' : '#252526', fg = light ? '#202020' : '#cccccc';
    await page.viewport(width);
    await page.evaluate(`(() => {document.body.className=${JSON.stringify('vscode-' + theme)};
      for(const [key,value] of Object.entries({'menu-background':${JSON.stringify(bg)},'menu-foreground':${JSON.stringify(fg)},'dropdown-background':${JSON.stringify(bg)},'dropdown-foreground':${JSON.stringify(fg)},'input-background':${JSON.stringify(bg)},'input-foreground':${JSON.stringify(fg)},'descriptionForeground':${JSON.stringify(fg)},'menu-border':${JSON.stringify(light ? '#b8b8b8' : '#454545')}}))document.body.style.setProperty('--vscode-'+key,value);
      document.body.style.backgroundColor=${JSON.stringify(bg)};document.body.style.color=${JSON.stringify(fg)};})()`);
    await pointer('#build-target');
    assert.equal(await page.evaluate('document.activeElement.id'), 'build-target-search');
    const geometry = await variantPickerGeometry(page);
    const controls = await page.evaluate(`(() => {const box=e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
      const input=document.getElementById('build-target-search');return {input:{...box(input),color:getComputedStyle(input).color,background:getComputedStyle(input).backgroundColor},buttons:[...document.querySelectorAll('#build-target .variant-capability-filters>button')].map(button=>({...box(button),icon:box(button.firstElementChild)}))}})()`);
    assert.ok(controls.input.width > 0 && controls.input.height >= 26, JSON.stringify(controls));
    assert.equal(controls.input.color, light ? 'rgb(32, 32, 32)' : 'rgb(204, 204, 204)');
    assert.equal(controls.input.background, light ? 'rgb(255, 255, 255)' : 'rgb(37, 37, 38)');
    assert.equal(controls.buttons.length, 3);
    let right = controls.input.right;
    for (const button of controls.buttons) {
      assert.equal(button.width, 20); assert.equal(button.height, 20);
      assert.ok(button.left >= right && button.left >= geometry.search.left && button.right <= geometry.search.right && button.top >= geometry.search.top && button.bottom <= geometry.search.bottom, JSON.stringify({ geometry, controls }));
      assert.equal(button.icon.width, 16); assert.equal(button.icon.height, 16);
      assert.ok(button.icon.left >= button.left && button.icon.right <= button.right && button.icon.top >= button.top && button.icon.bottom <= button.bottom, JSON.stringify(button));
      right = button.right;
    }
    assert.ok(controls.input.left >= geometry.search.left && controls.input.right <= geometry.search.right && controls.input.top >= geometry.search.top && controls.input.bottom <= geometry.search.bottom, JSON.stringify({ geometry, controls }));
    assert.ok(geometry.popup.left >= 0 && geometry.popup.right <= width && geometry.search.top >= 0 && geometry.search.bottom <= 720, JSON.stringify(geometry));
    await fullLabels();
    await page.screenshot('variant-full-names-' + theme + '-' + width + '-all');
    await query('install', [0]); await variantPickerGeometry(page);
    await query('bundle', [1]); await variantPickerGeometry(page);
    await page.screenshot('variant-full-names-' + theme + '-' + width + '-bundle');
    assert.deepEqual(await page.evaluate('window.__hostMessages.slice(' + baseline + ')'), []);
    await page.key('Escape');
    assert.equal(await page.evaluate('document.getElementById("build-target").matches(":open")'), false);
  }
  await pointer('#build-target'); await query('bundle', [1]);
  await page.key('Enter');
  assert.deepEqual(await page.evaluate('window.__hostMessages.slice(' + baseline + ')'), [], '输入框 Enter 不选择');
  await page.key('ArrowDown');
  assert.equal(await page.evaluate('document.activeElement.value'), targets[1].id);
  await page.key('Enter');
  assert.deepEqual(await page.evaluate('window.__hostMessages.slice(' + baseline + ')'), [{ type: 'buildPanel', action: 'target', value: targets[1].id }]);
  assert.equal(await page.evaluate('document.getElementById("build-target").value'), targets[1].id);
  assert.equal(await page.evaluate('document.getElementById("build-target").matches(":open")'), false);
  assert.equal(await page.evaluate('document.querySelector("#build-target selectedcontent").textContent'), targets[1].label);
  assert.equal(await page.evaluate('window.__hostMessages.filter(message=>message.type==="buildPanel"&&message.action==="sync").length'), 1);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：真实原生变体能力尾图标、AND 筛选和设备行右侧运行调试交互。
 * 受影响对象：生产 Device Tools 模板、build-panel.js/css、dropdowns.css、原生 selectedcontent、设备选择框右侧 Run/Debug/Attach/Stop 和设备视图组。
 * 复现路径：Node>=22、支持 base-select 的 Edge；加载生产页面一次，投递四能力组合、库冲突和缺失能力，使用 CDP 真鼠标/键盘与宿主快照。
 * 测试范围：240/480px 深浅主题截图、设备主行选择框与运行组右侧排列、popup 外宽/left 对齐父行、搜索三个按钮与选项三列能力图标中心对齐、标签和尾图标分离、仅支持才显示、无前置槽/勾选、克隆不显示图标、AND 加文本、Space/Enter 完整按下释放、Tab/Escape、空结果、生命周期和无设备运行状态。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="variant capabilities" tests/logcat-browser.test.js；LOGCAT_BROWSER_ARTIFACT_DIR 指定截图目录。
 * 预期结果：搜索区与选项区的调试、安装、构建图标逐列对齐，筛选不改值不发 target，按钮命中区不缩小；同项目保留筛选，关闭/项目变化/忙碌重置；页面不产生 Build/Install 动作。
 * 判据：三个对应图标中心横坐标误差均不超过1px，精确消息、能力矩阵、原生焦点、其余几何和计算样式均通过，页面无异常；截图需人工核对，不代表真机验证。
 */
// 功能：验证原生尾图标、筛选、父行对齐及运行调试行为。
// 输入：生产页面、显式能力矩阵与原生鼠标键盘事件。
// 输出：能力和几何断言、精确消息及深浅宽窄截图。
// 验证：上述 variant capabilities 浏览器定向入口。
test('variant capabilities', { skip: !enabled, timeout: 60000 }, async t => {
  const controller = new AbortController(), deadline = setTimeout(() => controller.abort(new Error('变体能力浏览器截止')), 45000);
  t.after(() => clearTimeout(deadline));
  const page = await browserBase(t, await deviceToolsFixture(), controller.signal);
  const targets = [
    { id: ':app:BothRelease', label: '应用 | Both Release', kind: 'application', buildable: true, debuggable: true, installable: true },
    { id: ':app:DebugOnly', label: '应用 | Debug only', kind: 'application', buildable: true, debuggable: true, installable: false },
    { id: ':app:InstallOnly', label: '应用 | Install only', kind: 'application', buildable: true, debuggable: false, installable: true },
    { id: ':app:NeitherDebug', label: '应用 | Neither Debug', kind: 'application', buildable: true, debuggable: false, installable: false },
    { id: ':lib:RawDebug', label: '库 | Raw Debug', kind: 'library', buildable: true, debuggable: true, installable: true },
    { id: ':app:None', label: '应用 | None', kind: 'application', buildable: false, debuggable: false, installable: false },
    { id: ':app:MissingDebug', label: '应用 | Missing Debug', kind: 'application' },
    { id: ':app:Truthy', label: '应用 | 非布尔', kind: 'application', buildable: 'true', debuggable: 1, installable: 'true' },
    { id: ':app:NoBuild', label: '应用 | No Build', kind: 'application', buildable: false, debuggable: true, installable: true },
  ];
  const state = { type: 'buildState', project: 'root', projects: [{ id: 'root', label: 'Project' }, { id: 'other', label: '其他工程' }], targets,
    target: targets[0].id, targetBuildable: true, targetDebuggable: true, targetInstallable: true, busy: false, status: 'Ready' };
  const keys = ['debuggable', 'installable', 'buildable'];
  const buttonIds = keys.map(key => 'build-target-filter-' + key);
  await page.post(state);
  await page.evaluate(`(() => {
    // 此夹具只加载构建面板脚本，单独提供设备下拉样本以检查共享样式。
    const deviceOption = document.createElement('option');
    deviceOption.value = 'phone'; deviceOption.textContent = 'Phone';
    document.getElementById('dev').append(deviceOption);
    window.__capInput=document.getElementById('build-target-search');
    window.__capButtons=${JSON.stringify(buttonIds)}.map(id=>document.getElementById(id));window.__capEvents=[];
    for(const button of window.__capButtons)for(const type of ['keydown','keyup','click'])button.addEventListener(type,event=>window.__capEvents.push({id:button.id,type,key:event.key,prevented:event.defaultPrevented,pressed:button.getAttribute('aria-pressed')}));
  })()`);
  // 功能：从可见控件的真实边界发出 CDP 鼠标按下释放，不调用 DOM click。
  // 输入：公开 DOM 选择器，前置条件是控件处于可见页面或原生 picker 内。
  // 输出：实际鼠标事件与布局，零面积或越界直接失败。
  // 验证：本入口筛选按钮、原生 picker、双 Build 及禁用点击路径。
  async function pointer(selector) {
    const point = await page.evaluate(`(() => {const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width,height:r.height,viewport:innerWidth}})()`);
    assert.ok(point.width > 0 && point.height > 0 && point.x >= 0 && point.x <= point.viewport && point.y <= 720, JSON.stringify({ selector, point }));
    await page.mouse('mousePressed', point.x, point.y); await page.mouse('mouseReleased', point.x, point.y); await page.frames();
  }
  // 功能：读取生产 DOM 中的选择、过滤、按钮状态和焦点，不读取闭包或重算能力。
  // 输入：已初始化的原生 picker 与宿主消息数组。
  // 输出：可见选项、节点身份、空态、展开、焦点和 aria-pressed 快照。
  // 验证：本入口默认、AND、文本、键盘、宿主快照和重置全部断言。
  async function view() {
    return page.evaluate(`(() => {const s=document.getElementById('build-target'),i=document.getElementById('build-target-search');return {
      open:s.matches(':open'),value:s.value,query:i.value,focus:document.activeElement.id,sameInput:i===window.__capInput,
      pressed:window.__capButtons.map(button=>button.getAttribute('aria-pressed')),sameButtons:window.__capButtons.every(button=>document.getElementById(button.id)===button),
      visible:[...s.options].filter(option=>!option.hidden).map(option=>option.value),ids:[...s.options].map(option=>option.value),empty:document.getElementById('build-target-search-empty').hidden,
      hiddenLayout:[...s.options].filter(option=>option.hidden).every(option=>option.getClientRects().length===0)} })()`);
  }
  // 功能：以原生鼠标打开变体并检查默认无过滤。
  // 输入：已关闭可用的变体 select，当前宿主仍为完整能力矩阵。
  // 输出：打开并聚焦搜索的 picker，三个按钮全部未按下。
  // 验证：本入口主题布局、键盘和生命周期的每次重开。
  async function open() {
    assert.equal((await view()).open, false); await pointer('#build-target');
    const actual = await view(); assert.equal(actual.open, true); assert.equal(actual.focus, 'build-target-search');
    assert.equal(actual.query, ''); assert.deepEqual(actual.pressed, ['false','false','false']);
    assert.deepEqual(actual.visible, targets.map(item => item.id));
  }
  // 功能：以真实键盘替换关键词，不直接修改 input.value。
  // 输入：关键词，前置条件是 picker 已展开。
  // 输出：CDP 文本输入触发的过滤结果。
  // 验证：本入口能力与 label/id 大小写及 trim 交集、无结果和快照保留。
  async function query(text) {
    await pointer('#build-target-search'); await page.key('a', 2); await page.key('Backspace');
    if (text) await page.type(text);
  }
  const baseline = await page.evaluate('window.__hostMessages.length');
  for (const theme of ['dark','light']) for (const width of [240,480]) {
    const light = theme === 'light', bg = light ? '#ffffff' : '#252526', fg = light ? '#202020' : '#cccccc';
    await page.viewport(width);
    await page.evaluate(`(() => {document.body.className=${JSON.stringify('vscode-' + theme)};
      for(const [key,value] of Object.entries({'menu-background':${JSON.stringify(bg)},'menu-foreground':${JSON.stringify(fg)},'dropdown-background':${JSON.stringify(bg)},'dropdown-foreground':${JSON.stringify(fg)},'input-background':${JSON.stringify(bg)},'input-foreground':${JSON.stringify(fg)},'descriptionForeground':${JSON.stringify(fg)},'focusBorder':'#007acc','menu-border':${JSON.stringify(light ? '#b8b8b8' : '#454545')}}))document.body.style.setProperty('--vscode-'+key,value);
      document.body.style.backgroundColor=${JSON.stringify(bg)};document.body.style.color=${JSON.stringify(fg)};})()`);
    const closed = await page.evaluate(`(() => {const box=e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
      const selected=document.querySelector('#build-target selectedcontent'),tabs=document.getElementById('tabs');return {overflow:tabs.scrollWidth>tabs.clientWidth,
      controls:['build-target','build-run','build-debug-launch','build-debug-attach','build-stop'].map(id=>({id,...box(document.getElementById(id))})),
      text:selected.textContent,icons:[...selected.querySelectorAll('.variant-option-capabilities')].map(e=>({display:getComputedStyle(e).display,height:e.getBoundingClientRect().height})),visibleIcons:[...selected.querySelectorAll('.codicon')].filter(e=>e.getClientRects().length>0).length}})()`);
    assert.equal(closed.overflow, false); assert.equal(closed.text, targets[0].label); assert.equal(closed.icons.length, 1); assert.equal(closed.visibleIcons, 0);
    for (const icon of closed.icons) { assert.equal(icon.display, 'none'); assert.equal(icon.height, 0); }
    for (const box of closed.controls) {
      assert.ok(box.left >= 0 && box.right <= width && box.width > 0 && box.bottom <= 720, JSON.stringify({width,box}));
      if (box.id !== 'build-target') { assert.equal(box.width, 26); assert.equal(box.height, 26); }
    }
    const [target, run, launch, attach, stop] = closed.controls;
    const device=await page.evaluate(`document.getElementById('dev').getBoundingClientRect().toJSON()`);
    const views=await page.evaluate(`document.querySelector('.build-view-modes').getBoundingClientRect().toJSON()`);
    assert.ok(run.right <= launch.left && launch.right <= attach.left && attach.right <= stop.left);
    assert.ok(device.right<=views.left&&Math.abs(device.top-views.top)<4,'设备视图组在设备选择框右侧');
    await page.screenshot('variant-capabilities-' + theme + '-' + width + '-closed');
    await open();
    await variantPickerGeometry(page);
    const geometry = await page.evaluate(`(() => {const box=e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
      const input=document.getElementById('build-target-search'),s=document.getElementById('build-target');return {
      input:{...box(input),font:getComputedStyle(input).fontSize,color:getComputedStyle(input).color,background:getComputedStyle(input).backgroundColor},
      buttons:window.__capButtons.map(button=>({id:button.id,...box(button),icon:button.firstElementChild.className,font:getComputedStyle(button.firstElementChild).fontSize,center:(button.firstElementChild.getBoundingClientRect().left+button.firstElementChild.getBoundingClientRect().right)/2})),
      options:[...s.options].map(option=>({text:option.textContent,label:box(option.querySelector('.variant-option-label')),badges:box(option.querySelector('.variant-option-capabilities')),
        children:[...option.children].map(child=>child.className),icons:[...option.querySelectorAll('.variant-option-capabilities .codicon')].map(icon=>({name:icon.className,capability:icon.dataset.capability,...box(icon),center:(icon.getBoundingClientRect().left+icon.getBoundingClientRect().right)/2,font:getComputedStyle(icon).fontSize})),
        before:getComputedStyle(option,'::before').content,beforeDisplay:getComputedStyle(option,'::before').display,check:getComputedStyle(option,'::checkmark').content,checkDisplay:getComputedStyle(option,'::checkmark').display})),
      other:['dev','build-project'].map(id=>{const option=document.getElementById(id).options[0];return {id,before:getComputedStyle(option,'::before').content,check:getComputedStyle(option,'::checkmark').content}})} })()`);
    assert.ok(geometry.input.width > 0 && geometry.input.height >= 28, JSON.stringify(geometry)); assert.equal(geometry.input.font,'13px');
    assert.equal(geometry.input.color,light?'rgb(32, 32, 32)':'rgb(204, 204, 204)'); assert.equal(geometry.input.background,light?'rgb(255, 255, 255)':'rgb(37, 37, 38)');
    let right = geometry.input.right;
    for(const [index,button] of geometry.buttons.entries()) {
      assert.equal(button.id,buttonIds[index]); assert.equal(button.icon,['codicon codicon-debug','codicon codicon-server-environment','codicon codicon-package'][index]);
      assert.equal(button.width,20); assert.equal(button.height,20); assert.equal(button.font,'16px');
      if (index > 0) assert.ok(Math.abs(button.left - right) <= 0.5, '相邻筛选按钮不得留缝：' + JSON.stringify(button));
      assert.ok(button.left>=right&&button.right<=width&&button.top>=0&&button.bottom<=720,JSON.stringify(button)); right=button.right;
    }
    const expected = [['debug','server-environment','package'],['debug','package'],['server-environment','package'],['package'],['package'],[],[],[],['debug','server-environment']];
    for(const [index,option] of geometry.options.entries()) {
      assert.equal(option.text,targets[index].label); assert.deepEqual(option.children,['variant-option-label','variant-option-capabilities']);
      assert.deepEqual(option.icons.map(icon=>icon.name),expected[index].map(icon=>'codicon codicon-'+icon));
      assert.equal(option.before,'none'); assert.equal(option.check,'none'); assert.equal(option.beforeDisplay,'none'); assert.equal(option.checkDisplay,'none');
      assert.ok(option.label.width>0&&option.label.left>=0&&option.badges.right<=width,JSON.stringify(option));
      assert.equal(option.badges.width, option.icons.length * 20, JSON.stringify(option));
      assert.ok(Math.abs(option.badges.right - geometry.buttons.at(-1).right) <= 1, '搜索按钮与选项图标组右边界必须对齐：' + JSON.stringify({buttons:geometry.buttons,option}));
      let iconRight=option.badges.left;
      for(const icon of option.icons) {
        assert.equal(icon.width,20); assert.equal(icon.font,'16px'); assert.ok(Math.abs(icon.left-iconRight)<=0.5); iconRight=icon.right;
      }
    }
    assert.deepEqual(geometry.other,[{id:'dev',before:'none',check:'none'},{id:'build-project',before:'none',check:'none'}]);
    await page.screenshot('variant-capabilities-' + theme + '-' + width + '-open');
    await pointer('#' + buttonIds[0]); await pointer('#' + buttonIds[1]); await pointer('#' + buttonIds[2]); await query(' RELEASE ');
    assert.deepEqual((await view()).visible,[targets[0].id]); assert.equal((await view()).hiddenLayout,true);
    await query('missing'); assert.deepEqual((await view()).visible,[]); assert.equal((await view()).empty,false);
    await page.screenshot('variant-capabilities-' + theme + '-' + width + '-empty');
    await page.key('Escape'); assert.equal((await view()).open,false); assert.equal((await view()).value,state.target);
    assert.deepEqual(await page.evaluate('window.__hostMessages.slice(' + baseline + ')'),[]);
  }
  await open();
  for(const [mask,indices] of [[1,[0,1,8]],[3,[0,8]],[2,[0,2,8]],[6,[0,2]],[7,[0]],[5,[0,1]],[4,[0,1,2,3,4]],[0,[0,1,2,3,4,5,6,7,8]]]) {
    for(let index=0;index<keys.length;index++)if(((await view()).pressed[index]==='true')!==!!(mask&(1<<index)))await pointer('#'+buttonIds[index]);
    const actual=await view();assert.deepEqual(actual.visible,indices.map(index=>targets[index].id));assert.equal(actual.value,state.target);assert.equal(actual.open,true);
  }
  await pointer('#'+buttonIds[0]); await query(' :APP:DEBUGONLY '); assert.deepEqual((await view()).visible,[targets[1].id]);
  await query(''); await pointer('#'+buttonIds[0]);
  await pointer('#build-target-search');
  for(const id of buttonIds) { await page.key('Tab'); assert.equal((await view()).focus,id); }
  await page.key('Tab',8); await page.key('Tab',8); assert.equal((await view()).focus,buttonIds[0]);
  for(const key of [' ','Enter']) {
    const before=await page.evaluate('window.__capEvents.length'); await page.key(key);
    let actual=await view(); assert.deepEqual(actual.pressed,['true','false','false']);assert.equal(actual.open,true);assert.equal(actual.value,state.target);
    assert.deepEqual(await page.evaluate('window.__capEvents.slice('+before+').map(({type,key,prevented,pressed})=>({type,key,prevented,pressed}))'),[
      {type:'keydown',key,prevented:true,pressed:'true'},{type:'keyup',key,prevented:true,pressed:'true'},
    ]);
    await page.key(key); assert.deepEqual((await view()).pressed,['false','false','false']);
  }
  await page.key('Enter'); await query('only');
  const refreshed={...state,targets:[...targets,{id:':new:Only',label:'新增 only',kind:'application',buildable:true,debuggable:true,installable:false}]};
  await page.post(refreshed);
  let actual=await view();assert.equal(actual.open,true);assert.equal(actual.sameInput,true);assert.equal(actual.sameButtons,true);assert.equal(actual.focus,'build-target-search');assert.equal(actual.query,'only');assert.deepEqual(actual.pressed,['true','false','false']);assert.deepEqual(actual.visible,[targets[1].id,':new:Only']);
  await page.key('Tab'); await page.key('Escape'); actual=await view();assert.equal(actual.open,false);assert.equal(actual.focus,'build-target');assert.equal(actual.query,'');assert.deepEqual(actual.pressed,['false','false','false']);
  for(const change of [{project:'other'},{project:undefined,projects:[],targets:[],target:''},{busy:true},{stopping:true},{targets:[],target:''}]) {
    await page.post(state);await open();await pointer('#'+buttonIds[0]);await query('missing');await page.post({...state,...change});
    actual=await view();assert.equal(actual.open,false);assert.equal(actual.query,'');assert.deepEqual(actual.pressed,['false','false','false']);assert.equal(actual.empty,true);assert.equal(actual.sameInput,true);assert.equal(actual.sameButtons,true);
  }
  assert.deepEqual(await page.evaluate('window.__hostMessages.slice('+baseline+')'),[]);
  await page.post(state);await open();await pointer('#'+buttonIds[2]);await query('buildable');
  assert.deepEqual((await view()).visible,[],'关键词不匹配能力提示或图标');
  await pointer('#build-project');actual=await view();assert.equal(actual.open,false);assert.equal(actual.query,'');assert.deepEqual(actual.pressed,['false','false','false']);
  await page.key('Escape');await open();await pointer('#'+buttonIds[0]);await query('missing');
  await pointer('#build-root-count');actual=await view();assert.equal(actual.open,false);assert.equal(actual.query,'');assert.deepEqual(actual.pressed,['false','false','false']);
  await open();assert.deepEqual((await view()).visible,targets.map(item=>item.id));await page.key('Escape');
  assert.deepEqual(await page.evaluate('window.__hostMessages.slice('+baseline+')'),[]);
  await page.post({type:'devices',serial:'phone'});
  for(const index of [0,1,2,3,4,5,6,8]) {
    const item=targets[index],library=item.kind==='library',debuggable=library?false:item.debuggable===true,installable=library?false:item.installable===true;
    await page.post({...state,target:item.id,targetBuildable:item.buildable,targetDebuggable:debuggable,targetInstallable:installable});
    assert.deepEqual(await page.evaluate('["build-debug-launch","build-run","build-debug-attach"].map(id=>document.getElementById(id).disabled)'),[!(debuggable&&installable),!installable,!debuggable],item.id);
  }
  await page.post({type:'devices',serial:''});
  const libraryState={...state,target:targets[4].id,targetBuildable:true,targetDebuggable:false,targetInstallable:false};
  await page.post(libraryState);
  assert.deepEqual(await page.evaluate('["build-run","build-debug-launch","build-debug-attach"].map(id=>document.getElementById(id).disabled)'),[true,true,true]);
  for(const change of [{busy:true,activeAction:'build'},{stopping:true},{targetBuildable:false},{targetBuildable:undefined}]) {
    await page.post({...libraryState,...change});
    assert.deepEqual(await page.evaluate('["build-run"].map(id=>document.getElementById(id).disabled)'),[true]);
    const before=await page.evaluate('window.__hostMessages.length');
    await pointer('#build-run');
    assert.deepEqual(await page.evaluate('window.__hostMessages.slice('+before+')'),[],'禁用 Run 不发送 run/stop');
  }
  assert.equal(await page.evaluate('window.__hostMessages.filter(message=>message.action==="sync").length'),1);
  assert.deepEqual(await page.evaluate('window.__pageErrors'),[]);
});

/**
 * 功能点：Logcat 在 Format 左侧复用 Device Tools 的设备选择器。
 * 受影响对象：生产模板、共享设备脚本、下拉样式、Format、过滤区和设备空态。
 * 复现路径：用 Edge 加载生产资源，投递在线/离线目录，切换格式、主题及 240/283/800/1440px 宽度，并用键盘选择设备。
 * 测试范围：头部顺序、选择器 330px 宽度、文字左对齐与 Format 几何、设备名称/状态/图标、原生弹窗、discover/select 单消息和日志空态。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Logcat shared device selector" tests/logcat-browser.test.js。
 * 预期结果：Logcat 选择器与 Device Tools 使用同一标记、脚本和下拉样式；选择消息准确，运行控件仍不存在。
 * 判据：DOM、几何、弹窗、主题、消息、空态及页面异常断言全部通过。
 */
test('Logcat shared device selector precedes the format toolbar', { skip: !enabled, timeout: 60000 }, async t => {
  const page = await browser(t, await fixture(), AbortSignal.timeout(45000));
  assert.deepEqual(await page.evaluate('Array.from(document.querySelector("#header").children, e => e.id)'), ['tab', 'fmt', 'filter-controls']);
  assert.equal(await page.evaluate("document.querySelector('#dev selectedcontent').textContent"), 'Browser fixture (browser-fixture)');
  const deviceContent = await page.evaluate(`(() => { const tab=document.getElementById('tab').getBoundingClientRect(), dev=document.getElementById('dev'), box=dev.getBoundingClientRect(), content=dev.querySelector('selectedcontent'), label=content.getBoundingClientRect(); return { tab:tab.width, dev:box.width, content:content.clientWidth, max:getComputedStyle(dev).maxWidth, align:getComputedStyle(content).textAlign, justify:getComputedStyle(dev.querySelector('button')).justifyContent, inset:label.left-box.left }; })()`);
  assert.ok(deviceContent.tab > 300 && deviceContent.tab - deviceContent.dev < 40 && deviceContent.content > 220 && deviceContent.max === 'none', JSON.stringify(deviceContent));
  assert.equal(deviceContent.align, 'start'); assert.ok(['flex-start','flow-start'].includes(deviceContent.justify)); assert.ok(deviceContent.inset < 8, JSON.stringify(deviceContent));
  assert.equal(await page.evaluate('document.querySelector("#empty").textContent'), 'Waiting for logs...');
  for (const theme of ['dark', 'light']) for (const width of [240, 283, 800, 1440]) {
    await page.viewport(width);
    await page.evaluate('document.body.className=' + JSON.stringify('vscode-' + theme));
    for (const value of ['standard', 'compact']) {
      await page.format(value);
      const layout = await page.evaluate(`(() => {
        const box = id => document.getElementById(id).getBoundingClientRect().toJSON();
        const header = document.getElementById('header');
        const label = document.querySelector('#fmt selectedcontent');
        return { header: box('header'), inset: parseFloat(getComputedStyle(header).paddingLeft), label: label.textContent,
          fits: label.clientWidth > 0 && label.scrollWidth <= label.clientWidth + 1,
          device: box('tab'), format: box('fmt'), filter: box('filterbox'), count: box('count') };
      })()`);
      const { header, inset, label, fits, device, format, filter, count } = layout;
      assert.equal(label, value === 'standard' ? 'Standard' : 'Compact');
      assert.ok(Math.abs(device.left - header.left - inset) < 1 && device.height === 28, JSON.stringify(layout));
      assert.ok(Math.abs(device.width - Math.min(330, width - 12)) < 1, JSON.stringify(layout));
      assert.ok(fits && (format.top === device.top ? Math.abs(format.left - device.right - 6) < 1 : format.top >= device.bottom), JSON.stringify(layout));
      assert.equal(format.height, 28);
      assert.equal(filter.height, 28);
      for (const bounds of [format, filter, count]) assert.ok(bounds.width > 0 && bounds.left >= 0 && bounds.right <= width + 1);
      if (format.top === filter.top) assert.ok(Math.abs(filter.left - format.right - 6) < 1, JSON.stringify(layout));
      else assert.ok(filter.top >= format.bottom, JSON.stringify(layout));
      assert.ok(Math.abs(count.left - filter.right - 6) < 1 && count.top >= filter.top && count.bottom <= filter.bottom, JSON.stringify(layout));
    }
    if (width === 800) await page.screenshot('logcat-format-toolbar-' + theme);
  }
  await page.post({ type: 'deviceCatalog', devices: [{ serial: 'browser-fixture', label: 'Browser fixture', state: 'device', physical: true }, { serial: 'offline', label: 'Old phone', state: 'offline', physical: true }, { serial: 'next', label: 'Pixel', state: 'device', physical: false }], serial: 'browser-fixture' });
  assert.deepEqual(await page.evaluate("[...document.getElementById('dev').options].map(option=>[option.value,option.textContent,option.disabled])"), [
    ['browser-fixture','Browser fixture (browser-fixture)',false], ['offline','Old phone (offline) (offline)',true], ['next','Pixel (next)',false],
  ]);
  const beforeDiscover = await page.evaluate('window.__hostMessages.length');
  await page.evaluate("document.getElementById('dev').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0}))");
  assert.deepEqual(await page.evaluate('window.__hostMessages.slice(' + beforeDiscover + ')'), [{ type: 'discoverDevices' }]);
  await page.evaluate("(()=>{const dev=document.getElementById('dev');dev.value='next';dev.dispatchEvent(new Event('change',{bubbles:true}))})()");
  assert.deepEqual(await page.evaluate("window.__hostMessages.filter(message=>message.type==='select').at(-1)"), { type: 'select', serial: 'next' });
  await page.post({ type: 'deviceCatalog', devices: [{ serial: 'offline', label: 'Old phone', state: 'offline', physical: true }], serial: '' });
  await page.post({ type: 'devices', serial: '' });
  const emptyDevice = await page.evaluate(`(() => { const dev=document.getElementById('dev'), button=dev.querySelector('button').getBoundingClientRect(), selected=dev.querySelector('selectedcontent').getBoundingClientRect(), placeholder=document.getElementById('device-placeholder').getBoundingClientRect(); return { text:dev.querySelector('selectedcontent').textContent, selectedWidth:selected.width, placeholderOffset:placeholder.left-button.left, gap:getComputedStyle(dev.querySelector('button')).gap }; })()`);
  assert.deepEqual(emptyDevice, { text: '', selectedWidth: 0, placeholderOffset: 0, gap: '0px' });
  assert.equal(await page.evaluate('document.querySelector("#empty").textContent'), 'No device connected');
  assert.deepEqual(await page.evaluate("window.__hostMessages.filter(message=>!['discoverDevices','select'].includes(message.type))"), [{ type: 'ready' }]);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：Level 徽标两侧只有一个字符间距。
 * 受影响对象：Standard/Compact 的 rowHtml 与 Level 徽标样式。
 * 复现路径：Edge 加载生产 Webview，发送一条带包名、Tag 和 Level 的日志，切换格式、字号及软换行。
 * 测试范围：相邻列几何、外边距、两侧间距是否一致，以及徽标底色是否存在。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Level badge spacing" tests/logcat-browser.test.js。
 * 预期结果：相邻字段与徽标各隔一个普通空格，Level 外边距为零且徽标背景非透明。
 * 判据：左右实测间距与当前日志字体空格宽度误差小于 1px，margin-left/right 均为 0px，页面无异常。
 */
test('Level badge spacing is one space on each side in both formats', { skip: !enabled, timeout: 60000 }, async t => {
  const page = await browser(t, await fixture(), AbortSignal.timeout(45000));
  await page.post({ type: 'batch', items: [{ ...item('set brightness[503->491]'), lv: 'D', tag: 'hwcomposer', pkg: 'android.hardware.graphics.composer' }] });
  for (const fmt of ['standard', 'compact']) {
    await page.format(fmt);
    for (const size of [14, 18]) {
      await page.evaluate(`document.body.style.setProperty('--vscode-editor-font-size', '${size}px')`);
      for (const wrap of [false, true]) {
        if (await page.evaluate("document.body.classList.contains('wrap')") !== wrap) await page.click('b-wrap');
        await page.frames();
        const spacing = await page.evaluate(`(() => {
          const level = document.querySelector('.lvb');
          const row = level.closest('.row');
          const badge = level.getBoundingClientRect();
          const previous = level.previousElementSibling.getBoundingClientRect();
          const next = level.nextElementSibling.getBoundingClientRect();
          const style = getComputedStyle(level), font = getComputedStyle(row);
          const ctx = document.createElement('canvas').getContext('2d');
          ctx.font = font.font;
          return { left: badge.left - previous.right, right: next.left - badge.right,
            space: ctx.measureText(' ').width, margins: [style.marginLeft, style.marginRight],
            background: style.backgroundColor, text: level.textContent,
            separators: [level.previousSibling.textContent, level.nextSibling.textContent] };
        })()`);
        assert.deepEqual(spacing.margins, ['0px', '0px']);
        assert.deepEqual(spacing.separators, [' ', ' ']);
        assert.equal(spacing.text, 'D');
        assert.notEqual(spacing.background, 'rgba(0, 0, 0, 0)');
        assert.ok(spacing.space > 0 && [spacing.left, spacing.right].every(gap => Math.abs(gap - spacing.space) < 1),
          JSON.stringify({ fmt, size, wrap, spacing }));
        if (size === 14 && !wrap) {
          t.diagnostic(`${fmt}：左 ${spacing.left.toFixed(1)}px，右 ${spacing.right.toFixed(1)}px`);
          await page.screenshot('level-spacing-' + fmt);
        }
      }
    }
  }
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：Compact 的长 Tag 悬停提示显示原始全名。
 * 受影响对象：rowHtml 的 Compact Tag、格式切换与搜索高亮后的行复用。
 * 复现路径：用 Edge 加载生产资源，发送带双引号和 HTML 特殊字符的长 Tag、多行消息及空 Tag，切换格式和软换行，并搜索 Tag。
 * 测试范围：长 Tag 裁切、实际指针命中处的原生提示文本、属性转义、搜索后提示、续行和空 Tag。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Compact tag hover" tests/logcat-browser.test.js。
 * 预期结果：Compact 首行保留完整原生提示，特殊字符不产生额外属性或标签；续行和空 Tag 无提示。
 * 判据：裁切及真实指针坐标命中断言通过，原生 title 与完整输入严格相等，搜索和格式切换后仍一致。
 */
test('Compact tag hover provides the full native tooltip text', { skip: !enabled, timeout: 60000 }, async t => {
  const page = await browser(t, await fixture(), AbortSignal.timeout(45000));
  const tag = 'INK_SDK_Long_Tag_OffsetAndScaleHandler "quoted" & <suffix>';
  await page.post({ type: 'batch', items: [{ ...item('first\ncontinued'), tag }, { ...item('empty tag'), tag: '' }] });
  // 切换到 Standard 再返回 Compact，覆盖列结构重建后的提示。
  for (const fmt of ['compact', 'standard', 'compact']) {
    await page.format(fmt);
    const fields = await page.evaluate(`Array.from(document.querySelectorAll('#win .row'), row => {
      const tag = row.querySelector('.tg-inline,.tg');
      return { title: tag.getAttribute('title'), clipped: tag.scrollWidth > tag.clientWidth, text: tag.textContent,
        attributes: tag.getAttributeNames().sort(), children: tag.childElementCount };
    })`);
    assert.equal(fields[0].text, tag);
    if (fmt !== 'compact') continue;
    assert.deepEqual(fields[0], { title: tag, clipped: true, text: tag, attributes: ['class', 'style', 'title'], children: 0 });
    assert.deepEqual(fields.slice(1), Array.from({ length: 2 }, () => ({ title: null, clipped: false, text: '', attributes: ['class', 'style'], children: 0 })));
    const hover = await page.evaluate(`(() => {
      const tag = document.querySelector('.tg-inline'), bounds = tag.getBoundingClientRect();
      return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    })()`);
    await page.mouse('mouseMoved', hover.x, hover.y);
    assert.equal(await page.evaluate(`document.elementFromPoint(${hover.x}, ${hover.y}).closest('.tg-inline:hover')?.title`), tag);
  }
  await page.click('b-wrap');
  await page.search('OffsetAndScaleHandler');
  assert.equal(await page.evaluate("document.querySelector('.row.cur .tg-inline mark').closest('.tg-inline').title"), tag);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：Compact 的 Tag 固定列与多行正文对齐。
 * 受影响对象：rowHtml、Tag 样式、续行线程占位及 Compact 软换行布局。
 * 复现路径：Edge 加载生产资源，发送长、短、空 Tag 和七位线程号的多行日志，在宽屏及窄屏切换软换行。
 * 测试范围：与 Standard 对照列宽、Tag 与正文间距、长 Tag 截断和搜索、首行/续行正文位置、原始缩进、软换行及线程占位。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Compact message columns" tests/logcat-browser.test.js。
 * 预期结果：Tag 与正文用单空格分隔；关闭软换行时实际间距等于当前字体的一个空格，开启时保留列布局的间距。有空间时 Tag 与 Standard 同宽，同条日志正文对齐。
 * 判据：间距与对应字体度量、列宽和横向起点误差均小于 1px；长 Tag 显示省略但保留原文且可搜索；续行没有线程号或底色；正文实际折行且不横向溢出。
 */
test('Compact message columns align continuations after a fixed Tag', { skip: !enabled, timeout: 60000 }, async t => {
  const page = await browser(t, await fixture(), AbortSignal.timeout(45000));
  const longTag = 'INK_SDK_1.1.9.06a5270a.2611261215_OffsetAndScaleHandler';
  await page.post({ type: 'batch', items: [
    { ...item('getOverRectF ' + 'longword'.repeat(30) + '\nvisibleRect: Rect(0, 0 - 1360, 1902)\n    indented'), tid: 4123456, tag: longTag },
    { ...item('short tag'), tid: 41234, tag: 'Ink' },
    { ...item('empty tag'), tid: 47, tag: '' },
  ] });
  await page.format('standard');
  const standardWidth = await page.evaluate("document.querySelector('.row .tg').getBoundingClientRect().width");
  await page.format('compact');
  for (const [width, wrap] of [[1440, false], [1440, true], [480, true], [240, true]]) {
    await page.viewport(width);
    if (await page.evaluate("document.body.classList.contains('wrap')") !== wrap) await page.click('b-wrap');
    const layout = await page.evaluate(`(() => {
      const sc = document.getElementById('sc');
      const reference = document.createElement('span');
      reference.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;width:1ch';
      reference.textContent = ' ';
      sc.append(reference);
      const space = document.createRange();
      space.selectNodeContents(reference);
      const gap = ${wrap} ? reference.getBoundingClientRect().width : space.getBoundingClientRect().width;
      reference.remove();
      return { gap, horizontalOverflow: sc.scrollWidth - sc.clientWidth, rows: Array.from(document.querySelectorAll('#win .row'), row => {
        const tag = row.querySelector('.tg-inline'), tid = row.querySelector('.compact-thread'), msg = row.querySelector('.m');
        const range = document.createRange();
        range.selectNodeContents(msg);
        const message = msg.getBoundingClientRect(), tagBox = tag.getBoundingClientRect();
        const starts = new Map();
        for (const rect of range.getClientRects()) starts.set(rect.top, Math.min(starts.get(rect.top) ?? rect.left, rect.left));
        return { tag: tag.textContent, tagWidth: tagBox.width, clipped: tag.scrollWidth > tag.clientWidth && getComputedStyle(tag).textOverflow === 'ellipsis',
          tagRight: tagBox.right, thread: tid.textContent, threadWidth: tid.getBoundingClientRect().width, background: getComputedStyle(tid).backgroundColor,
          message: msg.textContent, left: message.left, right: message.right, rowRight: row.getBoundingClientRect().right,
          lines: [...starts.values()] };
      }) };
    })()`);
    const [first, continuation, indented, short, empty] = layout.rows;
    assert.equal(layout.rows.length, 5);
    assert.equal(first.tag, longTag);
    assert.ok(first.clipped, JSON.stringify({ width, wrap, first }));
    assert.equal(short.tag, 'Ink');
    assert.equal(empty.tag, '');
    if (width === 1440) assert.ok(Math.abs(first.tagWidth - standardWidth) < 1);
    for (const row of layout.rows) {
      assert.ok(Math.abs(row.tagWidth - first.tagWidth) < 1 && Math.abs(row.left - row.tagRight - layout.gap) < 1,
        JSON.stringify({ width, wrap, gap: layout.gap, row, first }));
    }
    for (const row of [continuation, indented]) {
      assert.equal(row.tag, '');
      assert.equal(row.thread, '');
      assert.equal(row.background, 'rgba(0, 0, 0, 0)');
      assert.ok(Math.abs(row.threadWidth - first.threadWidth) < 1 && Math.abs(row.left - first.left) < 1, JSON.stringify({ width, wrap, row, first }));
    }
    assert.ok(Math.abs(continuation.lines[0] - first.lines[0]) < 1);
    assert.equal(indented.message, '    indented');
    if (wrap) {
      assert.ok(first.lines.length > 1 && first.lines.every(left => Math.abs(left - first.left) < 1), JSON.stringify({ width, first }));
      assert.ok(layout.horizontalOverflow <= 1 && layout.rows.every(row => row.right <= row.rowRight + 1), JSON.stringify(layout));
    }
    if (wrap) {
      await page.search('OffsetAndScaleHandler');
      const hit = await page.evaluate(`(() => {
        const sc = document.getElementById('sc'), view = sc.getBoundingClientRect(), mark = document.querySelector('.row.cur .tg-inline mark');
        const r = mark.getBoundingClientRect();
        return { count: document.getElementById('scount').textContent, visible: r.left >= view.left - 1 && r.right <= view.right + 1 && r.top >= view.top - 1 && r.bottom <= view.bottom + 1 };
      })()`);
      assert.deepEqual(hit, { count: '1/1', visible: true }, JSON.stringify({ width, hit }));
      await page.key('Escape');
    }
    if (width === 1440 && !wrap) await page.screenshot('compact-message-columns');
  }
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：Compact 线程号列的主题文字、主线程字重和水平内边距。
 * 受影响对象：线程号和 Level 样式、续行占位、搜索定位及 Standard 对照。
 * 复现路径：用 Edge 加载生产 Webview，发送七位主线程多行日志及五位、七位普通线程日志，切换主题、软换行、视口和格式并搜索线程号。
 * 测试范围：透明背景、深浅主题下普通线程与时间的计算颜色、主线程前景色及字重、Level 内边距、字符边界、续行对齐和搜索定位。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Compact thread column" tests/logcat-browser.test.js。
 * 预期结果：普通线程与同一行的时间同色，主线程使用编辑器前景色并加粗；线程号无底色、与 Level 内边距一致，续行留空且正文对齐，Standard 仍显示进程号-线程号。
 * 判据：计算样式、字符边界、续行横坐标和搜索可见性断言全部通过，输出深浅主题截图。
 */
test('Compact thread column follows the theme and emphasizes main threads', { skip: !enabled, timeout: 60000 }, async t => {
  const page = await browser(t, await fixture(), AbortSignal.timeout(45000));
  await page.post({ type: 'batch', items: [
    { ...item('main thread\ncontinued'), pid: 1234567, tid: 1234567, tag: 'Main' },
    { ...item('worker thread ' + 'message '.repeat(40)), pid: 100, tid: 41234, tag: 'Worker' },
    { ...item('long worker thread ' + 'message '.repeat(40)), pid: 100, tid: 4123456, tag: 'LongWorker' },
  ] });
  await page.format('compact');
  for (const theme of ['dark', 'light']) {
    await page.viewport(800);
    const foreground = theme === 'light' ? '#222' : '#ddd';
    await page.evaluate(`document.body.classList.toggle('vscode-light', ${theme === 'light'}); document.body.classList.toggle('vscode-dark', ${theme === 'dark'}); document.body.style.setProperty('--vscode-editor-background', '${theme === 'light' ? '#fff' : '#1e1e1e'}'); document.body.style.setProperty('--vscode-editor-foreground', '${foreground}')`);
    const threads = await page.evaluate(`Array.from(document.querySelectorAll('#win .row'), row => {
      const thread = row.querySelector('.compact-thread'), level = row.querySelector('.lvb');
      const box = thread.getBoundingClientRect(), time = row.querySelector('.ctime').getBoundingClientRect(), levelBox = level.getBoundingClientRect();
      const style = getComputedStyle(thread), reference = document.createElement('span');
      reference.style.cssText = 'position:absolute;visibility:hidden;width:5ch;white-space:pre';
      reference.style.fontVariantNumeric = style.fontVariantNumeric;
      reference.textContent = ' ';
      document.getElementById('sc').append(reference);
      const fiveWidth = reference.getBoundingClientRect().width, range = document.createRange();
      range.selectNodeContents(reference);
      const spaceWidth = range.getBoundingClientRect().width;
      reference.remove();
      range.selectNodeContents(thread);
      const digits = range.getBoundingClientRect();
      const levelStyle = getComputedStyle(level);
      return { text: thread.textContent, background: style.backgroundColor, color: style.color,
        timeColor: getComputedStyle(row.querySelector('.ctime')).color, weight: Number(style.fontWeight),
        fits: thread.scrollWidth <= thread.clientWidth && digits.left >= box.left - 1 && digits.right <= box.right + 1,
        aligns: box.height === levelBox.height,
        gaps: [box.left - time.right, levelBox.left - box.right], spaceWidth,
        width: box.width, fiveWidth, padding: [style.paddingLeft, style.paddingRight], levelPadding: [levelStyle.paddingLeft, levelStyle.paddingRight],
        messageLeft: row.querySelector('.m').getBoundingClientRect().left,
        columns: [...row.children].map(node => node.classList[0]) };
    })`);
    const expectedColor = theme === 'light' ? 'rgb(34, 34, 34)' : 'rgb(221, 221, 221)';
    assert.deepEqual(threads.map(({text}) => text), ['1234567', '', '41234', '4123456']);
    for (const thread of threads) assert.equal(thread.background, 'rgba(0, 0, 0, 0)');
    assert.equal(threads[0].color, expectedColor);
    for (const thread of threads.slice(2)) assert.equal(thread.color, thread.timeColor);
    assert.ok(threads[0].weight > threads[2].weight);
    assert.equal(threads[2].weight, 400);
    assert.equal(threads[3].weight, threads[2].weight);
    assert.equal(threads[0].weight, threads[1].weight);
    assert.ok(Math.abs(threads[0].width - threads[1].width) < 1 && Math.abs(threads[0].messageLeft - threads[1].messageLeft) < 1);
    for (const thread of [threads[0], threads[2], threads[3]]) {
      assert.ok(thread.fits && thread.aligns && thread.gaps.every(gap => Math.abs(gap - thread.spaceWidth) < 1), JSON.stringify(thread));
      assert.deepEqual(thread.padding, thread.levelPadding);
      assert.ok(thread.padding.every(value => parseFloat(value) > 0));
      const contentWidth = thread.width - thread.padding.reduce((sum, value) => sum + parseFloat(value), 0);
      assert.ok(thread.text.length > 5 ? contentWidth > thread.fiveWidth + 1 : Math.abs(contentWidth - thread.fiveWidth) < 1, JSON.stringify(thread));
      assert.deepEqual(thread.columns, ['ctime', 'compact-thread', 'lvb', 'tg-inline', 'm']);
    }
    t.diagnostic(`${theme}：线程号内边距 ${threads[2].padding.join(' / ')}，主线程字重 ${threads[0].weight}，普通线程 ${threads[2].weight}`);
    await page.frames();
    await page.screenshot('compact-thread-column-' + theme);
  }
  await page.viewport(240);
  await page.click('b-wrap');
  assert.equal(await page.evaluate(`(() => {
    const threads = [...document.querySelectorAll('.compact-thread')];
    const messages = threads.slice(0, 2).map(thread => thread.closest('.row').querySelector('.m').getBoundingClientRect().left);
    return Math.abs(messages[0] - messages[1]) < 1 && threads.every(thread => thread.scrollWidth <= thread.clientWidth &&
      thread.getBoundingClientRect().right <= thread.closest('.row').getBoundingClientRect().right);
  })()`), true);
  await page.click('b-wrap');
  await page.evaluate(`(() => {
    const sc = document.getElementById('sc');
    sc.scrollLeft = sc.scrollWidth;
  })()`);
  await page.frames();
  assert.equal(await page.evaluate(`(() => {
    const view = document.getElementById('sc').getBoundingClientRect();
    const thread = [...document.querySelectorAll('.compact-thread')].find(node => node.textContent === '4123456').getBoundingClientRect();
    return thread.right < view.left;
  })()`), true, '搜索前线程号在横向视口之外');
  await page.search('4123456');
  assert.equal(await page.evaluate("document.querySelector('#scount').textContent"), '1/1');
  const match = await page.evaluate(`(() => {
    const sc = document.getElementById('sc'), view = sc.getBoundingClientRect();
    const mark = document.querySelector('.row.cur .compact-thread mark');
    const bounds = mark.getBoundingClientRect();
    return { text: mark.textContent, visible: bounds.left >= view.left - 1 && bounds.right <= view.left + sc.clientWidth + 1 &&
      bounds.top >= view.top - 1 && bounds.bottom <= view.top + sc.clientHeight + 1 };
  })()`);
  assert.deepEqual(match, { text: '4123456', visible: true });
  await page.key('Escape');
  await page.format('standard');
  assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .pt')].map(node => node.textContent)"), ['1234567-1234567', '', '100-41234', '100-4123456']);
  assert.equal(await page.evaluate("document.querySelectorAll('.compact-thread').length"), 0);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

/**
 * 功能点：Standard 只突出主线程的进程号-线程号。
 * 受影响对象：rowHtml 的 Standard 线程列及共用主线程样式。
 * 复现路径：Edge 加载生产资源，发送主线程的多行日志与普通线程日志，切换深浅主题。
 * 测试范围：完整 PID-TID、主题前景、字重、普通线程与时间同色、空续行及透明背景。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="Standard main thread" tests/logcat-browser.test.js。
 * 预期结果：仅主线程首行使用主题编辑器前景色并加粗；续行仍无元数据。
 * 判据：两种主题的 DOM 文本、计算样式与页面异常断言全部通过。
 */
test('Standard main thread uses themed foreground and bold weight', { skip: !enabled, timeout: 60000 }, async t => {
  const page = await browser(t, await fixture(), AbortSignal.timeout(45000));
  await page.format('standard');
  await page.post({ type: 'batch', items: [{ ...item('first\ncontinued'), pid: 100, tid: 100 }, item('worker')] });
  for (const [theme, foreground] of [['vscode-light', 'rgb(34, 34, 34)'], ['vscode-dark', 'rgb(221, 221, 221)']]) {
    await page.evaluate(`document.body.className = '${theme}'; document.body.style.setProperty('--vscode-editor-foreground', '${foreground}');`);
    const threads = await page.evaluate(`Array.from(document.querySelectorAll('#win .row'), row => {
      const field = row.querySelector('.pt'), style = getComputedStyle(field);
      return { text: field.textContent, main: field.classList.contains('main-thread'), color: style.color,
        weight: Number(style.fontWeight), background: style.backgroundColor, timeColor: getComputedStyle(row.querySelector('.ts')).color };
    })`);
    assert.deepEqual(threads.map(({text, main}) => [text, main]), [['100-100', true], ['', false], ['123-456', false]]);
    assert.equal(threads[0].color, foreground);
    assert.ok(threads[0].weight > threads[2].weight);
    assert.equal(threads[2].color, threads[2].timeColor);
    assert.ok(threads.every(thread => thread.background === 'rgba(0, 0, 0, 0)'));
  }
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
});

// 构造真实 batch 记录；同毫秒元数据复现独立首行与 msg 内换行边界。
function item(msg) { return {ts:'2026-11-16 18:00:00.001',pid:123,tid:456,lv:'I',tag:'SharedTag',pkg:'com.browser.fixture',rx:1,msg}; }

// 断言末尾按钮选中样式和 aria-pressed 同步反映跟随状态。
async function follows(page, expected) {
  assert.deepEqual(await page.evaluate(`(()=>{const b=document.getElementById('b-end');return[b.classList.contains('on'),b.getAttribute('aria-pressed')]})()`),[expected,String(expected)]);
}

// 验证最后消息真实出现在 viewport 内且滚动到底，不能只用 DOM 存在作为成功证据。
async function atEnd(page, text) {
  const result=await page.evaluate(`(()=>{const sc=document.getElementById('sc'),rect=sc.getBoundingClientRect();const last=[...document.querySelectorAll('#win .row')].find(row=>row.querySelector('.m').textContent===${JSON.stringify(text)});if(!last)return{exists:false};const box=last.getBoundingClientRect();return{exists:true,gap:sc.scrollHeight-sc.clientHeight-sc.scrollTop,bottom:box.bottom,viewportTop:rect.top,viewportBottom:rect.bottom}})()`);
  assert.equal(result.exists,true,'last record rendered');
  assert.ok(result.gap<=2,JSON.stringify(result));
  assert.ok(result.bottom<=result.viewportBottom+1&&result.bottom>result.viewportTop,JSON.stringify(result));
}

// npm test 自动发现；LOGCAT_BROWSER 启用真实 Edge，45 秒统一截止保护挂起，不扩大超时掩盖布局错误。
test('Logcat real browser regressions',{skip:enabled?false:'Set LOGCAT_BROWSER=1 (or Edge executable path) to run headless CDP',timeout:60000},async t=>{
  const controller=new AbortController();
  const deadline=setTimeout(()=>controller.abort(new Error('Logcat browser runtime deadline exceeded (45s)')),45000);
  t.after(()=>clearTimeout(deadline));
  try {
  const page=await browser(t,await fixture(),controller.signal);
  await follows(page,true);

  // CtrlF/Esc 多次开关：右侧可见，#side 和全部按钮 top 不变。
  await t.test('Ctrl+F stays isolated from the left toolbar',async()=>{
    const positions=`['side',...Array.from(document.querySelectorAll('#side button'),b=>b.id)].map(id=>[id,document.getElementById(id).getBoundingClientRect().top])`;
    const before=await page.evaluate(positions);
    for(let repeat=0;repeat<4;repeat++){
      await page.key('f',2);assert.deepEqual(await page.evaluate(positions),before);
      assert.equal(await page.evaluate(`(()=>{const bar=document.getElementById('sbar'),sc=document.getElementById('sc'),side=document.getElementById('side');return getComputedStyle(bar).display!=='none'&&bar.getBoundingClientRect().left>=side.getBoundingClientRect().right&&bar.getBoundingClientRect().bottom<=sc.getBoundingClientRect().top+1})()`),true);
      await page.key('Escape');assert.equal(await page.evaluate("getComputedStyle(document.getElementById('sbar')).display"),'none');
      assert.deepEqual(await page.evaluate(positions),before);
    }
  });

  // 宿主隐藏及模拟document.hidden分别取消已排队帧/搜索；在途消息只改模型，恢复时显示最新状态。
  await t.test('hidden Logcat makes no DOM updates and resumes from latest state',async()=>{
    for(const mode of ['host','document']){
      await page.post({type:'reset'});await page.post({type:'batch',items:[item('visible-before-hide')]});
      await page.key('f',2);await page.frames();
      await page.evaluate("(()=>{window.__hiddenMutations=0;window.__hiddenObserver=new MutationObserver(records=>window.__hiddenMutations+=records.length);for(const id of ['win','count','empty','status','scount','side'])window.__hiddenObserver.observe(document.getElementById(id),{subtree:true,childList:true,characterData:true,attributes:true});const input=document.getElementById('sq');input.value='hidden-final';input.dispatchEvent(new Event('input',{bubbles:true}));window.dispatchEvent(new MessageEvent('message',{data:{type:'batch',items:["+JSON.stringify(item('queued-before-hide'))+"]}}));"+(mode==='host'?"window.dispatchEvent(new MessageEvent('message',{data:{type:'visibility',visible:false}}));":"Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange')); ")+"})()");
      await page.post({type:'reset'});
      await page.post({type:'devices',serial:'hidden-device'});
      await page.post({type:'status',text:'hidden status latest'});
      await page.post({type:'batch',items:[...Array.from({length:15},(_,i)=>({...item('hidden-'+i),pid:777,pkg:''})),item('hidden-final')]});
      await page.post({type:'pkgs',map:{777:'com.hidden.latest'}});
      assert.equal(await page.evaluate('window.__hiddenMutations'),0,'hidden DOM mutation count, '+mode);
      assert.equal(await page.evaluate("document.querySelector('#win .row:last-child .m').textContent"),'visible-before-hide');
      await page.evaluate("window.__hiddenObserver.disconnect()");
      // 在恢复事件之前订阅真实搜索计数变更，不用睡眠等待防抖。
      await page.evaluate("new Promise(resolve=>{const observer=new MutationObserver(()=>{observer.disconnect();resolve()});observer.observe(document.getElementById('scount'),{childList:true,characterData:true,subtree:true});"+(mode==='host'?"window.postMessage({type:'visibility',visible:true},'*');":"delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));")+"})");
      await page.frames();
      assert.equal(await page.evaluate("document.querySelector('#win .row:last-child .m').textContent"),'hidden-final');
      assert.equal(await page.evaluate("document.getElementById('status').textContent"),'hidden status latest');
      assert.equal(await page.evaluate("document.getElementById('scount').textContent"),'1/1');
      await page.key('Escape');
      await page.post({type:'reset'});
      assert.equal(await page.evaluate("document.getElementById('empty').textContent"),'Waiting for logs...');
    }
  });

  // 两种 fmt、宽窄 viewport 和 wrap 开关：行矩形不重叠，wrap 不横向溢出，末行仍可见。
  await t.test('soft wrap preserves row bounds across formats and viewports',async()=>{
    await page.post({type:'reset'});
    const last='WRAP-LAST '+'last '.repeat(60);
    await page.post({type:'batch',items:[...Array.from({length:80},(_,i)=>item('long-'+i+' '+'unbroken_'.repeat(100))),item(last)]});
    for(const width of [1440,480]){
      await page.viewport(width);
      for(const fmt of ['standard','compact']){
        await page.format(fmt);
        for(const wrap of [true,false,true]){
          if(await page.evaluate("document.body.classList.contains('wrap')")!==wrap)await page.click('b-wrap');
          const geometry=await page.evaluate(`(()=>{const sc=document.getElementById('sc'),rows=[...document.querySelectorAll('#win .row')];return{overlaps:rows.slice(1).some((row,i)=>rows[i].getBoundingClientRect().bottom>row.getBoundingClientRect().top+1),width:sc.clientWidth,scrollWidth:sc.scrollWidth}})()`);
          if(wrap)await page.screenshot('wrap-'+width+'-'+fmt);
          assert.equal(geometry.overlaps,false,JSON.stringify({width,fmt,wrap,geometry}));
          if(wrap)assert.ok(geometry.scrollWidth<=geometry.width+1,JSON.stringify({width,fmt,geometry}));
          await atEnd(page,last);
        }
      }
    }
  });

  // 初始 true、click 切 false/true；禁用追加不动，启用追加到底，点击日志和上滚退出跟随。
  await t.test('end-follow toggle controls append and user scrolling',async()=>{
    await page.viewport(1440);await page.post({type:'reset'});await follows(page,true);
    await page.post({type:'batch',items:Array.from({length:100},(_,i)=>item('follow-'+i))});
    await page.click('b-end');await follows(page,false);
    const top=await page.evaluate("document.getElementById('sc').scrollTop");
    await page.post({type:'batch',items:[item('follow-disabled')]});
    assert.equal(await page.evaluate("document.getElementById('sc').scrollTop"),top);await follows(page,false);
    await page.click('b-end');await follows(page,true);
    await page.post({type:'batch',items:[item('follow-enabled')]});await atEnd(page,'follow-enabled');await follows(page,true);
    // 连续帧读取同一末行位置；没有新日志时不允许布局/滚动反馈造成往返抖动。
    const positions = await page.evaluate("new Promise(resolve=>{const values=[];function frame(){values.push(document.querySelector('#win .row:last-child').getBoundingClientRect().bottom);if(values.length===12)resolve(values);else requestAnimationFrame(frame)}requestAnimationFrame(frame)})");
    assert.ok(Math.max(...positions)-Math.min(...positions)<=1,JSON.stringify(positions));
    await page.evaluate("document.querySelector('#win .row:last-child .m').click()");await page.frames();await follows(page,false);
    await page.click('b-end');await follows(page,true);
    await page.evaluate("document.getElementById('sc').scrollTop-=120");await page.frames();await follows(page,false);
  });

  // real wheel 回归：鼠标位于 fixed 日志文字/空白时上下滚动，过滤及换行不改变路由，追加不夺回阅读位置。
  await t.test('real wheel scrolls fixed log text in both directions',async()=>{
    for(const wrap of [false,true]) for(const filter of ['', 'package:mine']){
      await page.viewport(1440);await page.format('compact');await page.post({type:'reset'});
      if(await page.evaluate("document.body.classList.contains('wrap')")!==wrap)await page.click('b-wrap');
      await page.evaluate("(()=>{const q=document.getElementById('q');q.value="+JSON.stringify(filter)+";q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
      await page.post({type:'batch',items:Array.from({length:160},(_,i)=>item('wheel-'+i))});
      const position=()=>page.evaluate("(()=>{const sc=document.getElementById('sc'),r=sc.getBoundingClientRect();return{top:sc.scrollTop,x:r.left+200,y:r.top+sc.clientHeight/2}})()");
      const bottom=await position();
      await page.wheel(bottom.x,bottom.y,-180);const up=await position();assert.ok(up.top<bottom.top,JSON.stringify({bottom,up,wrap,filter}));await follows(page,false);
      await page.wheel(up.x,up.y,90);const down=await position();assert.ok(down.top>up.top,JSON.stringify({up,down}));
      await page.post({type:'batch',items:[item('wheel-after')]});assert.equal((await position()).top,down.top);
      await page.click('b-end');await follows(page,true);await atEnd(page,'wheel-after');
    }
    // 文字以外的 fixed 视口空白也必须滚动，避免只处理 .row。
    await page.post({type:'reset'});await page.post({type:'batch',items:Array.from({length:150},(_,i)=>item('blank-'+i))});
    const blank=await page.evaluate("(()=>{const s=document.getElementById('sc'),r=s.getBoundingClientRect();return{x:r.right-45,y:r.top+s.clientHeight/2,top:s.scrollTop}})()");
    await page.wheel(blank.x,blank.y,-120);assert.ok(await page.evaluate("document.getElementById('sc').scrollTop")<blank.top);
    await page.evaluate("(()=>{const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
  });

  // 原生拖选时持续追加：选中文字、端点节点和屏幕位置不变，释放/清空不自动恢复，末尾按钮显式恢复。
  await t.test('text selection keeps its nodes and viewport stable while logs append',async()=>{
    await page.viewport(1600);
    for(const wrap of [false,true]){
      await page.post({type:'reset'});await page.format('standard');
      if(await page.evaluate("document.body.classList.contains('wrap')")!==wrap)await page.click('b-wrap');
      await page.post({type:'batch',items:Array.from({length:120},(_,i)=>item('selection word '+String(i).padStart(3,'0')))});
      const points=await page.evaluate("(()=>{const nodes=[...document.querySelectorAll('#win .row .m')].slice(-5,-2);return [nodes[0],nodes[2]].map(m=>{const r=document.createRange();r.setStart(m.firstChild,0);r.setEnd(m.firstChild,9);const b=r.getBoundingClientRect();return{x:b.left+2,y:(b.top+b.bottom)/2,end:b.right-1}})})()");
      await page.mouse('mousePressed',points[0].x,points[0].y);
      await page.mouse('mouseMoved',points[1].end,points[1].y);await page.frames();
      await follows(page,false);
      const before=await page.evaluate("(()=>{const s=getSelection();window.__selectedNode=s.anchorNode;return{text:String(s),top:document.getElementById('sc').scrollTop,y:s.getRangeAt(0).getBoundingClientRect().top}})()");
      assert.ok(before.text.includes('selection'),before.text);
      for(let i=0;i<4;i++){
        await page.post({type:'batch',items:[item('selection-new-'+i)]});
        const after=await page.evaluate("(()=>{const s=getSelection();return{text:String(s),top:document.getElementById('sc').scrollTop,same:s.anchorNode===window.__selectedNode,y:s.rangeCount?s.getRangeAt(0).getBoundingClientRect().top:null}})()");
        assert.equal(after.text,before.text);assert.equal(after.top,before.top);assert.equal(after.same,true);assert.ok(Math.abs(after.y-before.y)<0.05);
      }
      await page.mouse('mouseReleased',points[1].end,points[1].y);
      await page.evaluate('getSelection().removeAllRanges()');await page.frames();
      await page.post({type:'batch',items:[item('selection-cleared')]});await follows(page,false);
      assert.equal(await page.evaluate("document.getElementById('sc').scrollTop"),before.top);
      await page.click('b-end');await follows(page,true);await atEnd(page,'selection-cleared');
      // 非鼠标创建的反向选区也必须停止跟随，且按钮可清除选区并显式恢复。
      await page.evaluate("(()=>{const m=document.querySelector('#win .row:last-child .m').firstChild;getSelection().setBaseAndExtent(m,9,m,0)})()");await page.frames();await follows(page,false);
      await page.post({type:'batch',items:[item('selection-reverse')]});
      assert.equal(await page.evaluate('String(getSelection())'),'selection');
      await page.click('b-end');await follows(page,true);assert.equal(await page.evaluate('String(getSelection())'),'');await atEnd(page,'selection-reverse');
      // 原生双击选词之后追加仍保留单词，包名后到不应销毁消息字段。
      await page.post({type:'batch',items:[{...item('doubleclick selection word'),pid:987,pkg:''}]});
      const word=await page.evaluate("(()=>{const m=document.querySelector('#win .row:last-child .m'),r=document.createRange();r.setStart(m.firstChild,0);r.setEnd(m.firstChild,5);const b=r.getBoundingClientRect();return{x:(b.left+b.right)/2,y:(b.top+b.bottom)/2}})()");
      await page.mouse('mousePressed',word.x,word.y,2);await page.mouse('mouseReleased',word.x,word.y,2);await page.frames();await follows(page,false);
      const chosen=await page.evaluate('String(getSelection())');assert.match(chosen,/^doubleclick ?$/);
      await page.post({type:'pkgs',map:{987:'com.resolved.later'}});
      await page.post({type:'batch',items:[item('doubleclick-after')]});assert.equal(await page.evaluate('String(getSelection())'),chosen);
      await page.click('b-end');await follows(page,true);
      // 日志外的页面选区不得退出自动跟随。
      await page.evaluate("(()=>{const m=document.getElementById('count').firstChild;getSelection().setBaseAndExtent(m,0,m,m.length)})()");await page.frames();await follows(page,true);
      await page.evaluate('getSelection().removeAllRanges()');
      // reset 创建新日志文档，不能让已删除文档的旧选区再次关闭跟随。
      await page.evaluate("(()=>{const m=document.querySelector('#win .row:last-child .m').firstChild;getSelection().setBaseAndExtent(m,0,m,5)})()");await page.frames();await follows(page,false);
      await page.post({type:'reset'});await follows(page,true);assert.equal(await page.evaluate('String(getSelection())'),'');
    }
  });

  // 用户截图中的总数位数会改变flex空间；真实后台消息改变总数，可见行和整个工具栏/视口都不能移动。
  await t.test('background count digit changes keep header and visible log geometry stable',async()=>{
    for(const width of [1600,480]){
      await page.viewport(width,1,487);await page.post({type:'reset'});
      await page.evaluate("(()=>{const q=document.getElementById('q');q.value='tag:Keep';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
      await page.post({type:'batch',items:Array.from({length:100},(_,i)=>({...item('constant visible '+i),tag:'Keep'}))});
      const positions="['header','fmt','filterbox','side','sc'].map(id=>{const r=document.getElementById(id).getBoundingClientRect();return[id,r.x,r.y,r.width,r.height]})";
      const initial=await page.evaluate(positions);let total=100;
      for(const next of [999,1000,9999,10000]){
        await page.post({type:'batch',items:Array.from({length:next-total},()=>({...item('noise'),tag:'Other'}))});total=next;
        assert.deepEqual(await page.evaluate(positions),initial,'layout changed at count '+next+', width '+width);
      }
      await page.evaluate("(()=>{const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
    }
  });

  // 可见原生光标、输入选区与文档模型分离：在旧行输入/粘贴统一追加尾部，不能覆盖旧记录。
  await t.test('native caret supports append-only typing paste and IME without rewriting logs',async()=>{
    await page.viewport(1600);await page.post({type:'reset'});await page.format('standard');
    if(await page.evaluate("document.body.classList.contains('wrap')"))await page.click('b-wrap');
    await page.post({type:'batch',items:[item('original first word'),item('original second word')]});
    const point=await page.evaluate("(()=>{const r=document.querySelector('#win .row .m').getBoundingClientRect();return{x:r.left+25,y:r.top+r.height/2}})()");
    await page.mouse('mousePressed',point.x,point.y);await page.mouse('mouseReleased',point.x,point.y);await page.frames();
    assert.equal(await page.evaluate("document.activeElement===document.getElementById('row-viewport')"),true);
    assert.equal(await page.evaluate('getSelection().isCollapsed'),true);
    // 模拟宿主黄色focus样式，局部规则必须胜出，但不能通过blur丢弃编辑光标。
    assert.deepEqual(await page.evaluate("(()=>{const s=document.createElement('style');s.id='host-focus-fixture';s.textContent='*:focus{outline:1px solid rgb(255,204,0)}';document.head.append(s);return ['sc','row-viewport'].map(id=>{const n=document.getElementById(id);n.focus({preventScroll:true});const c=getComputedStyle(n);return[c.outlineStyle,c.outlineWidth,c.boxShadow]})})()"),[['none','0px','none'],['none','0px','none']]);
    assert.equal(await page.evaluate("document.activeElement===document.getElementById('row-viewport')"),true);
    await page.evaluate("document.getElementById('host-focus-fixture').remove()");
    await page.type('typed');
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].map(n=>n.textContent)"),['original first word','original second word','typed']);
    // 标准/紧凑均使用原生 Range 测量首字符与时间列左缘；主题切换只改变 caret/正文色，不改变字号。
    for(const fmt of ['standard','compact']) {
      await page.format(fmt);
      const font=await page.evaluate("getComputedStyle(document.querySelector('.row.local .m')).fontSize");
      for(const [cursor,foreground] of [['#ff00aa','#eeeeee'],['#00aaff','#dddddd']]) {
        await page.evaluate("document.body.style.setProperty('--vscode-editorCursor-foreground',"+JSON.stringify(cursor)+");document.body.style.setProperty('--vscode-editor-foreground',"+JSON.stringify(foreground)+")");
        const layout=await page.evaluate("(()=>{const sc=document.getElementById('sc'),row=document.querySelector('.row.local'),m=row.querySelector('.m'),time=document.querySelector('.row .ts,.row .ctime'),r=document.createRange();r.setStart(m.firstChild,0);r.setEnd(m.firstChild,1);return{left:r.getBoundingClientRect().left-sc.getBoundingClientRect().left,time:time.getBoundingClientRect().left-sc.getBoundingClientRect().left,scroll:sc.scrollLeft,fields:[...row.children].map(n=>n.className),text:row.textContent,color:getComputedStyle(m).color,caret:getComputedStyle(m).caretColor,font:getComputedStyle(m).fontSize}})()");
        assert.ok(Math.abs(layout.left-layout.time)<1,JSON.stringify(layout)); assert.equal(layout.scroll,0); assert.deepEqual(layout.fields,['m']); assert.equal(layout.text,'typed'); assert.equal(layout.font,font);
        assert.equal(layout.caret,cursor==='#ff00aa'?'rgb(255, 0, 170)':'rgb(0, 170, 255)'); assert.equal(layout.color,foreground==='#eeeeee'?'rgb(238, 238, 238)':'rgb(221, 221, 221)');
      }
      await page.screenshot('caret-left-'+fmt);
    }
    await page.evaluate("document.body.style.removeProperty('--vscode-editorCursor-foreground');document.body.style.removeProperty('--vscode-editor-foreground')");
    await page.format('standard');
    await page.type(' more');await page.key('Enter');await page.type('next');
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].map(n=>n.textContent)"),['original first word','original second word','typed more','next']);
    await page.evaluate("(()=>{const m=document.querySelector('#win .row .m').firstChild;getSelection().setBaseAndExtent(m,0,m,8)})()");await page.frames();await follows(page,false);
    await page.key('Backspace');await page.key('Delete');
    assert.equal(await page.evaluate("document.querySelector('#win .row .m').textContent"),'original first word');
    await page.type(' tail');
    assert.equal(await page.evaluate("document.querySelector('#win .row:last-child .m').textContent"),'next tail');
    await page.evaluate("(()=>{const data=new DataTransfer();data.setData('text/plain',"+JSON.stringify('<b>paste</b>\nline')+");document.getElementById('row-viewport').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))})()");await page.frames();
    assert.equal(await page.evaluate("document.querySelector('#win .row:last-child .m').textContent"),'line');assert.equal(await page.evaluate("document.querySelectorAll('#win b').length"),0);
    await page.ime('中文');await page.type('中文');
    assert.equal(await page.evaluate("document.querySelector('#win .row:last-child .m').textContent"),'line中文');
    assert.equal(await page.evaluate("document.querySelector('#win .row .m').textContent"),'original first word');
    await page.post({type:'batch',items:[item('device after typing')]});
    assert.equal(await page.evaluate("document.querySelector('#win .row:not(.local):last-of-type')?.textContent.includes('device after typing') || [...document.querySelectorAll('#win .row:not(.local) .m')].some(n=>n.textContent==='device after typing')"),true);
    assert.equal(await page.evaluate("document.querySelector('#win .row:last-child .m').textContent"),'device after typing');
    await page.ime('待提交');await page.post({type:'reset'});await page.type('new document');
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].map(n=>n.textContent)"),['new document']);
    await page.screenshot('caret-append');
    await page.evaluate('getSelection().removeAllRanges();document.activeElement.blur()');
  });

  // tail input回归：无新日志续写同一行，有日志严格按到达顺序追加；旧选区不参与插入，长行/换行/IME光标可见。
  await t.test('tail input continues without new logs and preserves device arrival order',async()=>{
    await page.viewport(480);await page.format('compact');await page.post({type:'reset'});
    if(await page.evaluate("document.body.classList.contains('wrap')"))await page.click('b-wrap');
    await page.post({type:'batch',items:Array.from({length:90},(_,i)=>item('captured-'+i))});
    await page.evaluate("(()=>{const n=document.querySelector('#win .row .m').firstChild;getSelection().setBaseAndExtent(n,0,n,5);document.getElementById('row-viewport').focus({preventScroll:true})})()");
    await page.type('first');
    await page.type(' second');await page.type(' third');
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.row.local .m')].map(n=>n.textContent)"),['first second third']);
    await page.post({type:'batch',items:[item('incoming one'),item('incoming two')]});
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].slice(-3).map(n=>n.textContent)"),['first second third','incoming one','incoming two']);
    await page.type('after logs');await page.type(' continued');
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].slice(-4).map(n=>n.textContent)"),['first second third','incoming one','incoming two','after logs continued']);
    assert.equal(await page.evaluate("[...document.querySelectorAll('.row:not(.local) .m')].some(n=>n.textContent==='captured-89')"),true);
    await page.type('x'.repeat(160));
    const visible=()=>page.evaluate("(()=>{const s=getSelection(),r=s.getRangeAt(0).getBoundingClientRect(),v=document.getElementById('sc'),b=v.getBoundingClientRect();return{focused:document.activeElement.id==='row-viewport',collapsed:s.isCollapsed,local:!!s.anchorNode.parentElement.closest('.row.local'),height:r.height,x:r.left-b.left,y:r.top-b.top,right:v.clientWidth,bottom:v.clientHeight}})()");
    let caret=await visible();assert.ok(caret.focused&&caret.collapsed&&caret.local&&caret.height>0&&caret.x>=0&&caret.x<caret.right&&caret.y>=0&&caret.y+caret.height<=caret.bottom+1,JSON.stringify(caret));
    await page.key('Enter');await page.type('next');assert.equal(await page.evaluate("document.querySelector('.row.local:last-child .m').textContent"),'next');
    await page.ime('中文');await page.type('中文');assert.equal(await page.evaluate("document.querySelector('.row.local:last-child .m').textContent"),'next中文');
    caret=await visible();assert.ok(caret.height>0&&caret.x>=0&&caret.x<caret.right&&caret.y>=0&&caret.y+caret.height<=caret.bottom+1,JSON.stringify(caret));
    await page.screenshot('tail-input-visible');await page.post({type:'reset'});await page.evaluate('getSelection().removeAllRanges();document.activeElement.blur()');
  });

  // 用户复现：过滤后的记录未变，后台只追加不匹配日志；日志节点、样式、滚动和像素必须完全不变。
  await t.test('filtered-out batches never mutate or reposition unchanged visible logs',async()=>{
    await page.viewport(1600);await page.format('standard');
    for(const wrap of [false,true]){
      await page.post({type:'reset'});
      if(await page.evaluate("document.body.classList.contains('wrap')")!==wrap)await page.click('b-wrap');
      await page.evaluate("(()=>{const q=document.getElementById('q');q.value='tag:Keep';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
      await page.post({type:'batch',items:Array.from({length:100},(_,i)=>({...item('retained message '+i),tag:'Keep'}))});
      const before=await page.evaluate("(()=>{const sc=document.getElementById('sc'),row=document.querySelector('#win .row:last-child');window.__keptRow=row;window.__filteredMutations=0;window.__filteredObserver=new MutationObserver(r=>window.__filteredMutations+=r.length);window.__filteredObserver.observe(document.getElementById('win'),{subtree:true,attributes:true,childList:true,characterData:true});return{top:sc.scrollTop,y:row.getBoundingClientRect().top}})()");
      const clip=await page.evaluate("(()=>{const r=document.querySelector('#win .row:last-child .m').getBoundingClientRect();return{x:r.left,y:r.top,width:r.width,height:r.height}})()");
      const pixels=await page.region(clip);
      for(let i=0;i<8;i++)await page.post({type:'batch',items:Array.from({length:30},()=>({...item('unmatched background'),tag:'Other'}))});
      assert.equal(await page.region(clip),pixels,'filtered-out background altered glyph pixels');
      const after=await page.evaluate("(()=>{const sc=document.getElementById('sc'),row=document.querySelector('#win .row:last-child');return{mutations:window.__filteredMutations,same:row===window.__keptRow,top:sc.scrollTop,y:row.getBoundingClientRect().top}})()");
      await page.evaluate('window.__filteredObserver.disconnect()');
      assert.equal(after.mutations,0,JSON.stringify({wrap,after}));assert.equal(after.same,true);assert.equal(after.top,before.top);assert.equal(after.y,before.y);
      // 新匹配仍应显示，不能通过停止接收来使静止断言伪通过。
      await page.post({type:'batch',items:[{...item('new matching record'),tag:'Keep'}]});await atEnd(page,'new matching record');
    }
    await page.evaluate("(()=>{const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
  });

  // 多行溢出回归：真实 Edge 的两种 DPR/字号/过滤矩阵，先 reset 灌入，再跟随批次与真实 wheel 阅读。
  // 前置为 1MiB 预算；严格比较相同可见记录的 DOM 身份、屏幕位置和固定区域 PNG，且证明匹配前缀确实淘汰。
  await t.test('overflowing viewport preserves tail and surviving reader glyph phase',async t=>{
    await page.format('standard');
    if(await page.evaluate("document.body.classList.contains('wrap')"))await page.click('b-wrap');
    for(const dpr of [1.25,1.5]) for(const size of [14,15]) for(const filter of ['package:mine','']){
      await t.test('DPR '+dpr+' font '+size+' filter '+(filter||'none'),async()=>{
        await page.viewport(1600,dpr,480);
        await page.evaluate("document.body.style.setProperty('--vscode-editor-font-size',"+JSON.stringify(size+'px')+")");await page.frames();
        await page.evaluate("(()=>{const q=document.getElementById('q');q.value="+JSON.stringify(filter)+";q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
        await page.post({type:'reset'});
        const fixed=item('OVERFLOW GLYPH ABC 0123456789 '.padEnd(700,'x'));
        await page.post({type:'batch',items:Array.from({length:1250},()=>({...fixed}))});
        await follows(page,true);
        const tail=await page.evaluate("(()=>{const sc=document.getElementById('sc'),row=document.querySelector('#win .row:last-child'),m=row.querySelector('.m').getBoundingClientRect();return{overflow:sc.scrollHeight>sc.clientHeight,top:row.getBoundingClientRect().top,clip:{x:m.x,y:m.y,width:220,height:m.height}}})()");
        assert.equal(tail.overflow,true,'fixture must actually overflow');
        const tailPixels=await page.region(tail.clip);
        for(const count of [1,2,7]){
          await page.post({type:'batch',items:Array.from({length:count},()=>({...fixed}))});
          await follows(page,true);
          assert.equal(await page.evaluate("(()=>{const sc=document.getElementById('sc'),row=document.querySelector('#win .row:last-child'),r=row.getBoundingClientRect(),box=sc.getBoundingClientRect();return sc.scrollHeight-sc.clientHeight-sc.scrollTop<=1&&r.bottom>box.top&&r.bottom<=box.top+sc.clientHeight+1})()"),true,'actual final duplicate row visible at native end');
          assert.equal(await page.evaluate("document.querySelector('#win .row:last-child').getBoundingClientRect().top"),tail.top,'tail phase '+JSON.stringify({dpr,size,filter,count}));
          assert.equal(await page.region(tail.clip),tailPixels,'tail PNG '+JSON.stringify({dpr,size,filter,count}));
        }
        // 鼠标命中 fixed 文字层；不能用直接设置 scrollTop 伪造退出跟随。
        await page.wheel(tail.clip.x+12,tail.clip.y+5,-210.5);await follows(page,false);
        const reader=await page.evaluate("(()=>{const sc=document.getElementById('sc'),box=sc.getBoundingClientRect();window.__overflowRows=[...document.querySelectorAll('#win .row')].filter(row=>{const r=row.getBoundingClientRect();return r.top>=box.top&&r.bottom<=box.top+sc.clientHeight}).slice(0,3);const first=window.__overflowRows[0],m=first.querySelector('.m').getBoundingClientRect();return{rows:window.__overflowRows.map(row=>({top:row.getBoundingClientRect().top,text:row.querySelector('.m').textContent,index:+row.dataset.i})),count:Number(document.getElementById('count').textContent.split('/')[0]),clip:{x:m.x,y:m.y,width:220,height:m.height}}})()");
        assert.equal(reader.rows.length,3,'multiple actual visible records');
        const readerPixels=await page.region(reader.clip);
        for(const count of [13,240]){
          await page.post({type:'batch',items:Array.from({length:count},()=>({...fixed,...(filter?{pkg:'com.other.fixture'}:{})}))});
          await follows(page,false);
          const after=await page.evaluate("window.__overflowRows.map(row=>({same:row.isConnected&&[...document.querySelectorAll('#win .row')].includes(row),top:row.getBoundingClientRect().top,text:row.querySelector('.m').textContent,index:+row.dataset.i}))");
          for(let i=0;i<after.length;i++){
            assert.equal(after[i].same,true,'surviving record DOM identity');
            assert.equal(after[i].text,reader.rows[i].text);
            assert.equal(after[i].top,reader.rows[i].top,'reader phase '+JSON.stringify({dpr,size,filter,count,before:reader.rows[i],after:after[i]}));
          }
          assert.equal(await page.region(reader.clip),readerPixels,'reader PNG '+JSON.stringify({dpr,size,filter,count}));
          if(count===240)assert.ok(after[0].index<reader.rows[0].index,'matching prefix eviction must change surviving row index');
        }
        await page.post({type:'reset'});await follows(page,true);
        await page.post({type:'batch',items:Array.from({length:123},()=>({...fixed}))});
        assert.equal(await page.evaluate("document.querySelector('#win .row:last-child').getBoundingClientRect().top"),tail.top,'reset refilling keeps tail phase');
        assert.equal(await page.region(tail.clip),tailPixels,'reset refilling PNG');
      });
    }
    await page.evaluate("(()=>{document.body.style.setProperty('--vscode-editor-font-size','14px');const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
  });

  // 顶部空白回归：短窗/DPR1.25 下真实大滚轮、滚动条跳跃与淘汰交错，输入两种过滤/换行及长批次，输出每帧连续覆盖。
  // 前置为真实 Edge 和溢出数据；所有可见行矩形必须无缝覆盖视口，不能以 scrollTop 改变替代绘制正确性。
  await t.test('scroll coverage survives large wheel jumps wrapping and same-frame eviction',async()=>{
    await page.viewport(1600,1.25,360);await page.format('standard');
    for(const wrap of [false,true]) for(const filter of ['package:mine','']){
      await page.post({type:'reset'});
      if(await page.evaluate("document.body.classList.contains('wrap')")!==wrap)await page.click('b-wrap');
      await page.evaluate("(()=>{const q=document.getElementById('q');q.value="+JSON.stringify(filter)+";q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
      const batch=Array.from({length:1400},(_,i)=>item(('coverage-'+i+' ').padEnd(600+(i%9)*190,'x')+(i%7===0?'\ncontinuation '+i:'')));
      await page.post({type:'batch',items:batch});
      // 采集输入label及可选原生滚轮操作，输出逐帧覆盖断言；前提生产wheel监听先注册，首帧不等待稳定或重试。
      async function covered(label,action,items=[]){
        const sampling="new Promise(resolve=>{const samples=[];function frame(){const sc=document.getElementById('sc'),box=sc.getBoundingClientRect();samples.push({top:box.top,bottom:box.top+sc.clientHeight,scrollTop:sc.scrollTop,overflow:sc.scrollHeight>sc.clientHeight,layers:['win','row-viewport','row-window'].map(id=>{const el=document.getElementById(id),r=el.getBoundingClientRect();return{id,top:r.top,bottom:r.bottom,scrollTop:el.scrollTop}}),rows:[...document.querySelectorAll('#win .row')].map(row=>{const r=row.getBoundingClientRect();return{top:r.top,bottom:r.bottom,index:+row.dataset.i}}).filter(r=>r.bottom>box.top&&r.top<box.top+sc.clientHeight)});if(samples.length===3)resolve(samples);else requestAnimationFrame(frame)}"+(action?"window.addEventListener('wheel',()=>{window.dispatchEvent(new MessageEvent('message',{data:{type:'batch',items:"+JSON.stringify(items)+"}}));requestAnimationFrame(frame)},{once:true})":"requestAnimationFrame(frame)")+"})";
        if(action){await page.evaluate("window.__coverageFrames="+sampling+";true");await action();}
        const samples=await page.evaluate(action?"window.__coverageFrames":sampling);
        for(const sample of samples){
          const detail=JSON.stringify({wrap,filter,label,sample});assert.ok(sample.rows.length,detail);
          for(const layer of sample.layers){assert.equal(layer.scrollTop,0,detail);assert.equal(layer.top,sample.top,detail);}
          assert.ok(sample.layers[1].bottom>=sample.bottom,detail);
          for(let i=1;i<sample.rows.length;i++)assert.ok(Math.abs(sample.rows[i].top-sample.rows[i-1].bottom)<=0.02,detail);
          if(sample.overflow&&sample.scrollTop>0)assert.ok(sample.rows[0].top<=sample.top+0.02,detail);
          if(sample.overflow)assert.ok(sample.rows.at(-1).bottom>=sample.bottom-1,detail);
        }
      }
      await covered('initial');
      for(const delta of [-1280,-4600,2300,-7900,5100,-3600]){
        const point=await page.evaluate("(()=>{const r=document.getElementById('sc').getBoundingClientRect();return{x:r.left+200,y:r.top+100}})()");
        await covered('wheel '+delta,()=>page.wheel(point.x,point.y,delta));
      }
      for(const ratio of [0.1,0.93,0.45,0.99]){
        // 同一事件任务内投递真实 batch 并跳动原生滚动位置，覆盖淘汰后自动 clamp 与 scroll 事件交错。
        await page.evaluate("new Promise(resolve=>{window.addEventListener('message',function received(event){if(event.data.type!=='batch')return;window.removeEventListener('message',received);const sc=document.getElementById('sc');sc.scrollTop=sc.scrollHeight*"+ratio+";resolve()});window.postMessage({type:'batch',items:"+JSON.stringify(batch.slice(0,380))+"},'*')})");
        await covered('jump eviction '+ratio);
        // 多帧及反向滚轮仍须填满顶部，排除持续裁剪偏移而非仅瞬时空白。
        for(const delta of [-640,1280,-640])await covered('persistent wheel '+ratio+' '+delta,()=>page.wheel(250,140,delta),batch.slice(0,60));
      }
      // 快速切换公开布局控件时保留未知换行高度，不等待中间布局帧。
      await page.evaluate("(()=>{document.getElementById('b-wrap').click();const q=document.getElementById('q');q.value="+JSON.stringify(filter?'':'package:mine')+";q.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('sc').scrollTop=1e9})()");
      await covered('rapid switch');
    }
    await page.post({type:'reset'});await page.viewport(1600,1.25,480);
    if(await page.evaluate("document.body.classList.contains('wrap')"))await page.click('b-wrap');
    await page.evaluate("(()=>{const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
  });

  // 用户视频复现回归：package:mine 下后台不匹配项持续增长并触发真实 1MiB 淘汰；输入为两种 DPR/换行布局，输出为每帧几何和 glyph PNG 严格不变。
  // 前置条件是 fixture 的 mine 包已初始化；成功判据同时要求 entries 计数继续变化、匹配 row DOM 身份保留、scrollTop/row top 连续帧恒定且截图字节完全一致。
  await t.test('package mine keeps visible glyphs fixed while background buffer evicts',async()=>{
    const background=Array.from({length:1600},(_,i)=>({...item(('background-'+String(i).padStart(4,'0')+' ').padEnd(650+(i%11)*17,'x')),tag:'Other',pkg:'com.other.fixture'}));
    for(const dpr of [1,1.25]) for(const wrap of [false,true]){
      await page.viewport(1600,dpr,480);await page.post({type:'reset'});
      if(await page.evaluate("document.body.classList.contains('wrap')")!==wrap)await page.click('b-wrap');
      await page.evaluate("(()=>{const q=document.getElementById('q');q.value='package:mine';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
      await page.post({type:'batch',items:background.slice(0,1400)});
      await page.post({type:'batch',items:[item('KEEP-GLYPH-IDENTITY')]});
      const baseline=await page.evaluate("(()=>{const sc=document.getElementById('sc'),row=document.querySelector('#win .row:last-child'),m=row.querySelector('.m'),r=m.getBoundingClientRect();window.__jitterRow=row;return{count:document.getElementById('count').textContent,top:row.getBoundingClientRect().top,scrollTop:sc.scrollTop,clip:{x:r.x,y:r.y,width:r.width,height:r.height}}})()");
      const pixels=await page.region(baseline.clip);
      let previousCount=baseline.count;
      for(const batch of [background.slice(1400),background.slice(0,400)]){
        await page.post({type:'batch',items:batch});
        const samples=await page.evaluate("new Promise(resolve=>{const values=[];function frame(){const sc=document.getElementById('sc'),row=document.querySelector('#win .row:last-child');values.push({same:row===window.__jitterRow,top:row.getBoundingClientRect().top,scrollTop:sc.scrollTop,text:row.querySelector('.m').textContent});if(values.length===4)resolve(values);else requestAnimationFrame(frame)}requestAnimationFrame(frame)})");
        const count=await page.evaluate("document.getElementById('count').textContent");
        assert.notEqual(count,previousCount,JSON.stringify({dpr,wrap,count,previousCount}));previousCount=count;
        assert.equal(await page.region(baseline.clip),pixels,JSON.stringify({dpr,wrap,count},null,2));
        for(const sample of samples){assert.equal(sample.same,true,JSON.stringify({dpr,wrap,sample}));assert.equal(sample.text,'KEEP-GLYPH-IDENTITY');assert.equal(sample.top,baseline.top,JSON.stringify({dpr,wrap,sample,baseline}));assert.equal(sample.scrollTop,baseline.scrollTop,JSON.stringify({dpr,wrap,sample,baseline}));}
      }
      const retained=await page.evaluate("Number(document.getElementById('count').textContent.split('/')[1].trim())");
      assert.ok(retained<3200&&retained>1000,JSON.stringify({dpr,wrap,retained}));
    }
    await page.evaluate("(()=>{const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
  });

  // 相同末行在追加前后应有相同像素，不只比较DOM矩形；字体真实改为13/14/15px，模拟宿主DPI而非页面zoom。
  await t.test('identical streamed rows retain identical glyph pixels',async()=>{
    await page.viewport(1600,1.25);await page.format('standard');
    if(await page.evaluate("document.body.classList.contains('wrap')"))await page.click('b-wrap');
    for(const size of [13,14,15]){
      await page.evaluate("document.body.style.setProperty('--vscode-editor-font-size',"+JSON.stringify(size+'px')+")");await page.frames();
      await page.post({type:'reset'});
      const fixed=item('stable baseline ABC 0123456789');
      await page.post({type:'batch',items:Array.from({length:120},()=>({...fixed}))});
      // 只比较消息字形，避免把相邻级别徽标圆角的亚像素抗锯齿当作文字位移。
      const clip=await page.evaluate("(()=>{const r=document.querySelector('#win .row:last-child .m').getBoundingClientRect();return{x:r.left,y:r.top,width:r.width,height:r.height}})()");
      const before=await page.region(clip);
      for(let i=0;i<5;i++){
        await page.post({type:'batch',items:Array.from({length:[1,2,7,3,5][i]},()=>({...fixed}))});
        const after=await page.region(clip);
        if(after!==before){
          const directory=await fs.mkdtemp(path.join(os.tmpdir(),'logcat-jitter-pixels-'));
          await fs.writeFile(path.join(directory,'before.png'),Buffer.from(before,'base64'));
          await fs.writeFile(path.join(directory,'after.png'),Buffer.from(after,'base64'));
          const geometry=await page.evaluate("(()=>{const sc=document.getElementById('sc'),win=document.getElementById('row-window'),r=win.lastElementChild.getBoundingClientRect();return{top:r.top,height:r.height,scrollTop:sc.scrollTop,winTop:win.style.top,lineHeight:getComputedStyle(sc).lineHeight,dpr:devicePixelRatio}})()");
          t.diagnostic('Jitter pixels: '+directory+' '+JSON.stringify({size,i,clip,geometry}));
        }
        assert.ok(after===before,'glyph pixels changed on identical row, size='+size+', append='+i);
      }
    }
    await page.evaluate("document.body.style.setProperty('--vscode-editor-font-size','14px')");await page.frames();
  });

  // 分离文字绘制层后，横向原生滚动范围和内容坐标仍需一致，且不能覆盖工具栏或底部滚动条。
  await t.test('local text viewport preserves native horizontal scrolling',async()=>{
    await page.viewport(480);await page.post({type:'reset'});
    if(await page.evaluate("document.body.classList.contains('wrap')"))await page.click('b-wrap');
    await page.post({type:'batch',items:[item('horizontal '+ 'long '.repeat(150))]});
    const before=await page.evaluate("(()=>{const sc=document.getElementById('sc'),m=document.querySelector('#win .m');return{width:sc.scrollWidth,client:sc.clientWidth,x:m.getBoundingClientRect().left}})()");assert.ok(before.width>before.client);
    await page.evaluate("document.getElementById('sc').scrollLeft=120");await page.frames();
    const after=await page.evaluate("(()=>{const sc=document.getElementById('sc'),m=document.querySelector('#win .m'),r=document.getElementById('row-viewport').getBoundingClientRect();return{left:sc.scrollLeft,x:m.getBoundingClientRect().left,clipLeft:r.left,scLeft:sc.getBoundingClientRect().left,height:r.height,client:sc.clientHeight}})()");
    assert.equal(after.left,120);assert.ok(Math.abs(before.x-after.x-120)<0.05);assert.equal(after.clipLeft,after.scLeft);assert.equal(after.height,after.client);
    await page.evaluate("document.getElementById('sc').scrollLeft=0");await page.frames();
  });

  // 奇数字号产生分数行高；持续单条追加时末行基线必须稳定，不能只检查静止帧。
  await t.test('streaming rows keep a stable baseline with odd editor font sizes',async()=>{
    await page.viewport(1440,1.25);
    for(const size of [13,15]){
      await page.evaluate("document.body.style.setProperty('--vscode-editor-font-size',"+JSON.stringify(size+'px')+")");await page.frames();
      for(const fmt of ['standard','compact']) for(const wrap of [false,true]){
        await page.format(fmt);
        await page.post({type:'reset'});
        if(await page.evaluate("document.body.classList.contains('wrap')")!==wrap)await page.click('b-wrap');
        await page.post({type:'batch',items:Array.from({length:100},(_,i)=>item('stream-'+i))});
        const bottoms=[];
        for(let i=0;i<12;i++){
          const message=item('stream-new-'+String(i).padStart(2,'0')+(wrap?' long-message'.repeat(35*(i%3+1)):''));
          // 生产 message 监听先注册；其 render 回调之后同帧采样，再采样后续帧，禁止等待稳定后才测。
          const samples=await page.evaluate("new Promise(resolve=>{window.addEventListener('message',function received(){window.removeEventListener('message',received);const values=[];function frame(){const sc=document.getElementById('sc'),m=document.querySelector('#win .row:last-child .m');values.push({bottom:m.getBoundingClientRect().bottom,text:m.textContent,gap:sc.scrollHeight-sc.clientHeight-sc.scrollTop});if(values.length===3)resolve(values);else requestAnimationFrame(frame)}requestAnimationFrame(frame)});window.postMessage({type:'batch',items:["+JSON.stringify(message)+"]},'*')})");
          for(const sample of samples){assert.equal(sample.text,message.msg);assert.ok(sample.gap<=1,JSON.stringify(sample));bottoms.push(sample.bottom);}
          await follows(page,true);
        }
        assert.ok(Math.max(...bottoms)-Math.min(...bottoms)<0.05,JSON.stringify({size,fmt,wrap,bottoms}));
      }
    }
    await page.evaluate("document.body.style.setProperty('--vscode-editor-font-size','14px')");await page.frames();
  });

  // 超过 3000 行但仍在 byte budget 内：搜索首部必须实际可见，恢复跟随后能到新末尾。
  await t.test('wrapped cache beyond 3000 rows remains searchable',async()=>{
    await page.post({type:'reset'});
    if(!await page.evaluate("document.body.classList.contains('wrap')"))await page.click('b-wrap');
    await page.post({type:'batch',items:[item('CACHE-FIRST-UNIQUE'),...Array.from({length:3400},(_,i)=>item('cache-'+i)),item('CACHE-LAST-UNIQUE')]});
    await page.search('CACHE-FIRST-UNIQUE');assert.equal(await page.evaluate("document.getElementById('scount').textContent"),'1/1');
    assert.equal(await page.evaluate(`(()=>{const row=document.querySelector('#win .row.cur'),sc=document.getElementById('sc');if(!row)return false;const a=row.getBoundingClientRect(),b=sc.getBoundingClientRect();return row.textContent.includes('CACHE-FIRST-UNIQUE')&&a.top>=b.top-1&&a.bottom<=b.bottom+1})()`),true);
    await page.key('Escape');
    if(!await page.evaluate("document.getElementById('b-end').classList.contains('on')"))await page.click('b-end');
    await page.post({type:'batch',items:[item('CACHE-APPENDED-LAST')]});await atEnd(page,'CACHE-APPENDED-LAST');
  });

  // 搜索按可见字段从左到右、再按日志行从上到下循环；目标匹配同时必须完整落在视口内。
  // 前置为长字段和多个同词记录，成功条件是计数顺序、当前词矩形及横纵滚动后的实际可见性。
  await t.test('search follows visual order and keeps the match visible',async()=>{
    await page.viewport(480); await page.post({type:'reset'}); await page.format('standard');
    const keyword = 'ORDERED_MATCH';
    await page.post({type:'batch',items:[
      {...item('first message '+keyword),msg:'prefix '.repeat(100)+keyword,tag:keyword,pkg:'package.one'},
      {...item('second message '+keyword),tag:'tag.two',pkg:'package.two'},
      {...item('third message '+keyword),tag:'tag.three',pkg:'package.three'}
    ]});
    await page.search(keyword);
    const state = () => page.evaluate("(()=>{const sc=document.getElementById('sc'),box=sc.getBoundingClientRect(),row=document.querySelector('.row.cur'),mark=row?.querySelector('mark'),r=mark?.getBoundingClientRect();return{count:document.getElementById('scount').textContent,text:row?.textContent,scrollTop:sc.scrollTop,scrollLeft:sc.scrollLeft,visible:!!r&&r.left>=box.left-1&&r.right<=box.right+1&&r.top>=box.top-1&&r.bottom<=box.bottom+1}})()");
    assert.equal((await state()).count,'1/4'); assert.equal((await state()).visible,true);
    await page.key('Enter'); assert.equal((await state()).count,'2/4'); assert.equal((await state()).visible,true);
    await page.key('Enter'); assert.equal((await state()).count,'3/4'); assert.equal((await state()).visible,true);
    await page.key('Enter'); assert.equal((await state()).count,'4/4'); assert.equal((await state()).visible,true);
    await page.key('Enter'); assert.equal((await state()).count,'1/4'); assert.equal((await state()).visible,true);
    await page.post({type:'reset'});
  });

  // 虚拟和 wrap 均覆盖：非跟随追加及真实 1MiB 前部淘汰后，存活锚点仍位于相同屏幕位置。
  await t.test('surviving scroll anchors stay stable through append and prefix eviction',async()=>{
    for(const wrap of [false,true]){
      await page.post({type:'reset'});
      if(await page.evaluate("document.body.classList.contains('wrap')")!==wrap)await page.click('b-wrap');
      await page.post({type:'batch',items:Array.from({length:4500},(_,i)=>item(('anchor-'+String(i).padStart(4,'0')+' ').padEnd(220,'x')))});
      await page.evaluate("document.getElementById('sc').scrollTop=document.getElementById('sc').scrollHeight/2");await page.frames();await follows(page,false);
      const anchor=await page.evaluate(`(()=>{const y=document.getElementById('sc').getBoundingClientRect().top,row=[...document.querySelectorAll('#win .row')].find(row=>row.getBoundingClientRect().top>=y);return{text:row.querySelector('.m').textContent,top:row.getBoundingClientRect().top}})()`);
      for(const count of [10,800]){
        await page.post({type:'batch',items:Array.from({length:count},(_,i)=>item(('new-'+count+'-'+i+' ').padEnd(220,'y')))});
        const after=await page.evaluate(`(()=>{const row=[...document.querySelectorAll('#win .row')].find(row=>row.querySelector('.m').textContent===${JSON.stringify(anchor.text)});return row?row.getBoundingClientRect().top:null})()`);
        assert.notEqual(after,null,'surviving anchor rendered after '+count+' appends, wrap='+wrap);
        assert.ok(Math.abs(after-anchor.top)<=1,JSON.stringify({wrap,count,anchor,after}));
      }
      const retained=await page.evaluate("Number(document.getElementById('count').textContent.split('/')[1].trim())");
      assert.ok(retained<5310&&retained>4000,'byte budget really evicted oldest records: '+retained);
    }
  });

  // 同毫秒 header 各首行完整，只有真正 msg 内 newline 的续行可空；两种格式逐字段断言。
  await t.test('same-millisecond records keep independent first-line metadata',async()=>{
    await page.post({type:'reset'});
    await page.post({type:'batch',items:[item('same-first'),item('same-second'),item('same-third\nreal-continuation')]});
    for(const fmt of ['standard','compact']){
      await page.format(fmt);
      const rows=await page.evaluate("[...document.querySelectorAll('#win .row')].map(row=>[...row.children].map(span=>span.textContent))");
      assert.equal(rows.length,4);
      const head=fmt==='standard'?['2026-11-16 18:00:00.001','123-456','SharedTag','com.browser.fixture','I']:['18:00:00.001','456','I','SharedTag'];
      for(let i=0;i<3;i++)assert.deepEqual(rows[i],[...head,['same-first','same-second','same-third'][i]]);
      assert.deepEqual(rows[3],[...head.map(()=>''),'real-continuation']);
    }
  });
  // Studio按可见文档续写：被过滤日志不得拆开尾local，不改变原始记录顺序；可见新日志正常追加后才创建新输入行。
  await t.test('filtered background does not split repeated tail input',async()=>{
    await page.viewport(1440);await page.post({type:'reset'});
    await page.evaluate("(()=>{const q=document.getElementById('q');q.value='package:mine';q.dispatchEvent(new Event('input',{bubbles:true}))})()");await page.frames();
    await page.post({type:'batch',items:[item('visible before typing')]});
    await page.evaluate("document.getElementById('row-viewport').focus({preventScroll:true})");await page.type('alpha');
    for(const text of ['beta','gamma']){
      await page.post({type:'batch',items:[{...item('hidden-'+text),pkg:'com.other.hidden'}]});
      await page.evaluate("(()=>{const n=document.querySelector('.row.local .m').firstChild;getSelection().collapse(n,n.length)})()");
      await page.type(text);
    }
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.row.local .m')].map(n=>n.textContent)"),['alphabetagamma']);
    await page.post({type:'batch',items:[item('visible after typing')]});
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].slice(-2).map(n=>n.textContent)"),['alphabetagamma','visible after typing']);
    await page.type('delta');await page.type('epsilon');
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].slice(-3).map(n=>n.textContent)"),['alphabetagamma','visible after typing','deltaepsilon']);
    await page.evaluate("document.getElementById('q').value='';document.getElementById('q').dispatchEvent(new Event('input',{bubbles:true}))");await page.frames();
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].slice(-5).map(n=>n.textContent)"),['alphabetagamma','hidden-beta','hidden-gamma','visible after typing','deltaepsilon']);
    await page.post({type:'reset'});await page.evaluate('getSelection().removeAllRanges();document.activeElement.blur()');
  });

  // 自有矩阵日志 fixture：原始 msg 内换行保留记录边界，仅首行有元数据，同毫秒独立记录仍完整显示；复制正文保留所有换行。
  await t.test('matrix multiline continuations omit metadata without merging independent records',async()=>{
    await page.viewport(1600);await page.post({type:'reset'});
    const lines=['presentTrans:(row0: 1, 0, 0, 0','row1: -0, -1, -0, -0','row2: 0, 0, 1, 0','row3: 0, 0, 0, 1',')'];
    const record={...item(lines.join(String.fromCharCode(10))),tag:'FIXTURE_NATIVE_JNI',pkg:'dev.androidtools.logfixture'};
    await page.post({type:'batch',items:[record,{...record,msg:'independent same header'}]});
    for(const fmt of ['standard','compact']){
      await page.format(fmt);
      const data=await page.evaluate("[...document.querySelectorAll('#win .row')].map(r=>[...r.children].map(n=>n.textContent))");
      assert.equal(data.length,6);assert.equal(data[0].at(-1),lines[0]);assert.equal(data[0][fmt==='standard'?4:2],'I');
      for(let i=1;i<5;i++){assert.equal(data[i].at(-1),lines[i]);assert.ok(data[i].slice(0,-1).every(s=>s===''),JSON.stringify({fmt,i,row:data[i]}));}
      assert.equal(data[5].at(-1),'independent same header');assert.equal(data[5][fmt==='standard'?4:2],'I');assert.ok(data[5].some(s=>s==='FIXTURE_NATIVE_JNI'));
      await page.evaluate("document.querySelectorAll('#win .row .m')[2].dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:80,clientY:140}))");
      await page.evaluate("[...document.querySelectorAll('.menu div')].find(n=>n.textContent==='Copy message').click()");
      assert.deepEqual(await page.evaluate("window.__hostMessages.filter(m=>m.type==='copy').at(-1)"),{type:'copy',text:record.msg});
    }
    await page.post({type:'reset'});
    await page.post({type:'batch',items:[item('clear first'),item('clear second\nwith newline')]});
    await page.evaluate("document.querySelector('#win .row .m').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:80,clientY:140}))");
    assert.equal(await page.evaluate("[...document.querySelectorAll('.menu div')].some(n=>n.textContent==='Clear Logcat')"),true);
    await page.evaluate("[...document.querySelectorAll('.menu div')].find(n=>n.textContent==='Clear Logcat').click()");
    await page.frames();
    assert.deepEqual(await page.evaluate("window.__hostMessages.at(-1)"),{type:'clear'});
    assert.equal(await page.evaluate("document.querySelectorAll('#win .row').length"),0);
    await page.post({type:'batch',items:[item('after clear')]});
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].map(n=>n.textContent)"),['after clear']);
    await page.post({type:'reset'});
    await page.post({type:'batch',items:[item('copy first'),item('copy second')]});
    await page.evaluate("(()=>{const rows=document.querySelectorAll('#win .row .m'),range=document.createRange();range.setStart(rows[0].firstChild,0);range.setEnd(rows[1].firstChild,rows[1].textContent.length);const s=getSelection();s.removeAllRanges();s.addRange(range);})()");
    const copied = await page.evaluate("(()=>{let text='';const data={setData:(type,value)=>{if(type==='text/plain')text=value}};const event=new ClipboardEvent('copy',{bubbles:true,cancelable:true});Object.defineProperty(event,'clipboardData',{value:data});document.getElementById('row-viewport').dispatchEvent(event);return text})()");
    assert.equal(copied,'copy first\ncopy second');
    await page.evaluate("(()=>{const data=new DataTransfer();data.setData('text/plain'," + JSON.stringify('copy first\ncopy second') + ");const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true});Object.defineProperty(event,'clipboardData',{value:data});document.getElementById('row-viewport').dispatchEvent(event)})()");
    await page.frames();
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.row.local .m')].map(n=>n.textContent)"),['copy first','copy second']);
    await page.screenshot('matrix-multiline');await page.post({type:'reset'});
  });

  // 公开协议投递分隔行；真实过滤、暂停/隐藏恢复、两格式、搜索复制和窄屏换行共同验证系统行。
  await t.test('process separators stay plain through filtering pause search and wrap',async()=>{
    await page.post({type:'reset'}); await page.viewport(1440);
    const start='---------------------------- PROCESS STARTED (25219) for package dev.androidtools.logfixture ----------------------------';
    const end='---------------------------- PROCESS ENDED (25219) for package dev.androidtools.logfixture ----------------------------';
    await page.post({type:'batch',items:[{...item(start),system:true},item('normal-before')]});
    await page.click('b-pause');
    await page.post({type:'batch',items:[item('normal-paused'),{...item(end),system:true}]});
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].map(n=>n.textContent)"),[start,'normal-before']);
    await page.click('b-pause');
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row .m')].map(n=>n.textContent)"),[start,'normal-before','normal-paused',end]);
    await page.evaluate("document.getElementById('q').focus()"); await page.type('tag:NeverMatches'); await page.key('Enter');
    assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row')].map(n=>n.textContent)"),[start,end]);
    await page.post({type:'visibility',visible:false}); await page.post({type:'batch',items:[{...item(start),system:true}]});
    assert.equal(await page.evaluate("document.querySelectorAll('#win .row').length"),2); await page.post({type:'visibility',visible:true});
    for(const fmt of ['standard','compact']){
      await page.format(fmt);
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#win .row')].map(r=>[r.className,r.children.length,r.firstElementChild.className,r.textContent])"),[[ 'row system',1,'m',start],['row system',1,'m',end],['row system',1,'m',start]]);
      await page.search('SharedTag'); assert.equal(await page.evaluate("document.getElementById('scount').textContent"),'No results'); await page.key('Escape');
      await page.search('PROCESS ENDED'); assert.equal(await page.evaluate("document.getElementById('scount').textContent"),'1/1');
      assert.equal(await page.evaluate("document.querySelector('.row.cur').textContent"),end); await page.key('Escape');
      // 系统行复制沿用生产右键命令，不能重新拼入隐藏元数据。
      for(const label of ['Copy message','Copy line']) {
        await page.evaluate("document.querySelector('#win .row.system .m').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:60,clientY:100}))");
        await page.evaluate("[...document.querySelectorAll('.menu div')].find(n=>n.textContent==="+JSON.stringify(label)+").click()");
        assert.deepEqual(await page.evaluate("window.__hostMessages.filter(m=>m.type==='copy').at(-1)"),{type:'copy',text:start});
      }
      await page.screenshot('process-'+fmt);
    }
    await page.viewport(480); if(!await page.evaluate("document.body.classList.contains('wrap')"))await page.click('b-wrap');
    const box=await page.evaluate("(()=>{const sc=document.getElementById('sc'),r=[...document.querySelectorAll('#win .row')];return{width:sc.clientWidth,scroll:sc.scrollWidth,wrapped:r.every(n=>n.getBoundingClientRect().height>parseFloat(getComputedStyle(sc).lineHeight)),overlap:r.slice(1).some((n,i)=>r[i].getBoundingClientRect().bottom>n.getBoundingClientRect().top+1),color:getComputedStyle(r[0]).color}})()");
    assert.ok(box.scroll<=box.width+1); assert.equal(box.wrapped,true); assert.equal(box.overlap,false); assert.equal(box.color,'rgb(221, 221, 221)'); await page.screenshot('process-wrap-480');
    await page.evaluate("document.getElementById('q').value='';document.getElementById('q').dispatchEvent(new Event('input',{bubbles:true}))"); await page.key('Enter'); await page.frames();
  });
  } catch (error) { console.error('Logcat browser failure before cleanup:', error); throw error; }
});

/**
 * 功能点：Logcat 默认 1 MiB 缓冲达到上限后，连续短日志批次仍能及时绘制最新内容。
 * 受影响对象：media/logcat/main.js 的 batch 接收、ingest、trimEntries、可见行和虚拟绘制。
 * 复现路径：LOGCAT_BROWSER=1 启动真实 Edge，初始化生产 Logcat 页面，连续投递 91 批、每批 6000 条单字符消息。
 * 测试范围：默认字节上限、524288 条满缓冲、连续前缀淘汰、每批末行视口几何、末尾跟随和页面异常。
 * 执行入口：LOGCAT_BROWSER=1 node --test --test-name-pattern="default buffer turnover" tests/logcat-browser.test.js。
 * 预期结果：满缓冲后每批仍保留最新记录并及时完成两帧绘制，每批标识完整位于滚动视口内。
 * 判据：满缓冲后的三批耗时均小于 1500ms、计数为 524288、三批末行均可见且无页面异常；超时或任一条件失败即回归。
 */
test('Logcat default buffer turnover keeps streaming batches responsive', {skip:!enabled,timeout:60000}, async t => {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error('Logcat buffer turnover deadline exceeded')), 45000);
  t.after(() => clearTimeout(deadline));
  const page = await browser(t, await fixture(), controller.signal);
  await page.viewport(1440);
  await page.format('standard');
  if (await page.evaluate("document.body.classList.contains('wrap')")) { await page.click('b-wrap'); }
  await page.evaluate("(()=>{const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));getSelection().removeAllRanges()})()");
  await page.frames();
  const timings = await page.evaluate(`new Promise(resolve=>{
    const values=[];
    let batch=0;
    const next=()=>{
      if(batch===91){resolve(values);return;}
      const items=Array.from({length:6000},(_,i)=>({ts:'1',pid:batch*6000+i,tid:1,lv:'I',tag:i===5999?'TurnoverLast-'+batch:'t',pkg:'',rx:i,msg:'x'}));
      const started=performance.now();
      window.addEventListener('message',function received(event){
        if(event.data.type!=='batch'){return;}
        window.removeEventListener('message',received);
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          const marker='TurnoverLast-'+batch;
          const row=document.querySelector('#win .row:last-child');
          const box=row?.getBoundingClientRect(),view=document.getElementById('sc').getBoundingClientRect();
          values.push({ms:performance.now()-started,marker:!!row?.textContent.includes(marker),contained:!!box&&box.top>=view.top-1&&box.bottom<=view.bottom+1});
          batch++;next();
        }));
      });
      window.postMessage({type:'batch',items},'*');
    };
    next();
  })`);
  const turnover = timings.slice(88);
  assert.equal(turnover.length, 3);
  assert.ok(turnover.every(value => value.ms < 1500), JSON.stringify(turnover));
  assert.ok(turnover.every(value => value.marker && value.contained), JSON.stringify(turnover));
  assert.equal(await page.evaluate("document.getElementById('count').textContent"), '524288 / 524288');
  assert.equal(await page.evaluate("document.querySelector('#win .row:last-child').textContent.includes('TurnoverLast-90')"), true);
  assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
  await page.post({type:'reset'});
});

// LOGCAT_BROWSER=1 node --test --test-name-pattern=dropdown tests/logcat-browser.test.js：真实CSS级联、鼠标展开/键盘选择、主题切换、长文本与滚动上限断言，无ADB设备依赖。
test('dropdown browser themes native choices and bounded menus', {skip:!enabled,timeout:60000}, async t => {
  const controller=new AbortController();
  const deadline=setTimeout(()=>controller.abort(new Error('Dropdown browser deadline exceeded')),45000);
  t.after(()=>clearTimeout(deadline));
  const page=await browser(t,await fixture(),controller.signal);
  assert.equal(await page.evaluate('CSS.supports("appearance","base-select")'),true);
  // 使用生产 Format 选择器验证共享弹窗样式；设备长标签由 Device Tools 专属浏览器用例覆盖。
  for(const theme of ['dark','light','high-contrast','high-contrast-light']) for(const width of [240,283,800]) {
    const light=theme==='light'||theme==='high-contrast-light';
    const bg=light?'rgb(255, 255, 255)':'rgb(37, 37, 38)', fg=light?'rgb(32, 32, 32)':'rgb(204, 204, 204)';
    await page.viewport(width);
    assert.equal(await page.evaluate("document.getElementById('fmt').querySelectorAll('selectedcontent').length"),1);
    await page.evaluate(`(()=>{
      document.body.className='vscode-'+${JSON.stringify(theme)};
      for(const [key,value] of Object.entries({'menu-background':${JSON.stringify(bg)},'menu-foreground':${JSON.stringify(fg)},'dropdown-background':${JSON.stringify(bg)},'dropdown-foreground':${JSON.stringify(fg)},'descriptionForeground':${JSON.stringify(fg)},'focusBorder':'#007acc','menu-border':${JSON.stringify(light?'#b8b8b8':'#454545')},'list-hoverBackground':${JSON.stringify(light?'#e8e8e8':'#37373d')}}))document.body.style.setProperty('--vscode-'+key,value);
      document.body.style.backgroundColor=${JSON.stringify(bg)};document.body.style.color=${JSON.stringify(fg)};
      document.body.style.setProperty('--vscode-editor-background',${JSON.stringify(bg)});
      document.body.appendChild(Object.assign(document.createElement('style'),{textContent:'*:focus{outline:1px solid rgb(255,165,0)}'}));
    })()`);
    await page.format('standard');
    const rect=await page.evaluate(`(()=>{const r=document.getElementById('fmt').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2,height:r.height}})()`);
    assert.equal(rect.height,28);
    await page.mouse('mousePressed',rect.x,rect.y);await page.mouse('mouseReleased',rect.x,rect.y);await page.frames();
    const pointer=await page.evaluate(`(()=>{const fmt=document.getElementById('fmt'),s=getComputedStyle(fmt),p=getComputedStyle(fmt,'::picker(select)'),r=fmt.options[0].getBoundingClientRect();return{open:fmt.matches(':open'),outline:s.outlineStyle,shadow:s.boxShadow,appearance:s.appearance,bg:p.backgroundColor,fg:p.color,radius:p.borderRadius,maxHeight:parseFloat(p.maxHeight),scroll:p.overflowY,x:r.x,right:r.right,height:r.height}})()`);
    assert.equal(pointer.open,true);assert.equal(pointer.outline,'none');assert.doesNotMatch(pointer.shadow,/255, 165, 0/);
    assert.equal(pointer.appearance,'base-select');assert.equal(pointer.bg,bg);assert.equal(pointer.fg,fg);assert.equal(pointer.radius,'6px');assert.ok(pointer.maxHeight<=320);assert.equal(pointer.scroll,'auto');assert.ok(pointer.x>=0&&pointer.right<=width&&pointer.height>=32,JSON.stringify(pointer));
    if(width===800&&(theme==='dark'||theme==='light'))await page.screenshot('dropdown-'+theme);
    await page.key('Escape');assert.equal(await page.evaluate("document.getElementById('fmt').matches(':open')"),false);
    await page.key('Tab');await page.key('Tab',8);
    const keyboard=await page.evaluate(`(()=>{const fmt=document.getElementById('fmt'),s=getComputedStyle(fmt),a=getComputedStyle(fmt,'::picker-icon'),r=fmt.getBoundingClientRect(),b=fmt.querySelector('button').getBoundingClientRect(),l=fmt.querySelector('selectedcontent').getBoundingClientRect();return{focused:fmt.matches(':focus-visible'),outline:s.outlineStyle,shadow:s.boxShadow,position:a.position,width:a.width,font:a.fontFamily,padding:s.paddingInlineEnd,inset:r.right-parseFloat(s.borderRightWidth)-parseFloat(s.paddingRight)-parseFloat(a.width)-l.right,center:Math.abs(b.y+b.height/2-r.y-r.height/2)}})()`);
    assert.equal(keyboard.focused,true);assert.equal(keyboard.outline,'none');assert.match(keyboard.shadow,/0, 122, 204/);
    assert.equal(keyboard.position,'static');assert.equal(keyboard.width,'16px');assert.equal(keyboard.font,'codicon');assert.equal(keyboard.padding,'8px');assert.ok(keyboard.inset>=7&&keyboard.center<1,JSON.stringify(keyboard));
    await page.key('ArrowDown');assert.equal(await page.evaluate("document.getElementById('fmt').matches(':open')"),true);
    await page.key('ArrowDown');await page.key('Enter');
    assert.equal(await page.evaluate("document.querySelector('#fmt selectedcontent').textContent"),'Compact');
    // 用真实共享CSS覆盖所有弹窗选择器，比较背景、圆角和滚动约束；不替代原生select的交互断言。
    const menus=await page.evaluate(`(()=>{const results=[];for(const selector of ['.menu','#menu','.explorer-menu','#sugg']){const menu=document.createElement('div');if(selector[0]==='#')menu.id=selector.slice(1);else menu.className=selector.slice(1);menu.style.cssText='display:block;position:fixed;left:4px;top:80px;width:180px';const row=document.createElement(selector==='.explorer-menu'?'button':'div');if(selector==='#sugg')row.className='si';row.textContent='Available action';menu.append(row);document.body.append(menu);const s=getComputedStyle(menu),r=getComputedStyle(row);results.push({selector,bg:s.backgroundColor,fg:s.color,radius:s.borderRadius,padding:s.padding,maxHeight:parseFloat(s.maxHeight),overflow:s.overflowY,rowHeight:parseFloat(r.minHeight)});menu.remove()}return results})()`);
    for(const menu of menus){assert.equal(menu.bg,bg,menu.selector);assert.equal(menu.fg,fg,menu.selector);assert.equal(menu.radius,'6px');assert.equal(menu.padding,'4px');assert.ok(menu.maxHeight<=320);assert.equal(menu.overflow,'auto');assert.equal(menu.rowHeight,30);}
  }
  // 其余视图使用各自真实样式与同一份共享CSS，覆盖项目/变体、进程排序及动态扩展设置选择器的级联和原生键盘。
  for(const [file,id,className] of [['build-panel.css','build-project',''],['build-panel.css','build-target',''],['device-processes/processes.css','sort-test','process-sort'],['extended/main.css','setting-test','']]) {
    const style=await fs.readFile(path.join(root,'media',file),'utf8')+await fs.readFile(path.join(root,'media/dropdowns.css'),'utf8');
    await page.viewport(240);
    await page.evaluate('(function(css,id,className){document.getElementById("dropdown-companion-style")?.remove();document.getElementById("dropdown-companion")?.remove();const style=document.createElement("style");style.id="dropdown-companion-style";style.textContent=css;document.head.append(style);const host=document.createElement("div");host.id="dropdown-companion";host.style.cssText="position:fixed;left:8px;bottom:20px;width:200px;z-index:100";const select=document.createElement("select");select.id=id;select.className=className;select.setAttribute("aria-label","Dropdown verification");select.style.width="200px";for(const [value,label,disabled] of [["first","First item",false],["disabled","Unavailable",true],["next","Next item with a long descriptive label",false]]){const option=document.createElement("option");option.value=value;option.textContent=label;option.disabled=disabled;select.append(option)}host.append(select);document.body.append(host);select.focus()})('+JSON.stringify(style)+','+JSON.stringify(id)+','+JSON.stringify(className)+')');
    const expression='document.querySelector("#dropdown-companion select")';
    assert.equal(await page.evaluate('getComputedStyle('+expression+').appearance'),'base-select',file);
    await page.key('ArrowDown');assert.equal(await page.evaluate(expression+".matches(':open')"),true);
    const box=await page.evaluate('(()=>{const s='+expression+',p=getComputedStyle(s,"::picker(select)"),r=s.options[0].getBoundingClientRect();return {x:r.x,right:r.right,bottom:r.bottom,radius:p.borderRadius,bg:p.backgroundColor,selectedBg:getComputedStyle(s.options[0]).backgroundColor}})()');
    assert.equal(box.radius,'6px');assert.equal(box.bg,'rgb(255, 255, 255)');assert.equal(box.selectedBg,'rgb(232, 232, 232)');assert.ok(box.x>=0&&box.right<=240&&box.bottom<=720,JSON.stringify({file,box}));
    await page.key('ArrowDown');await page.key('Enter');assert.equal(await page.evaluate(expression+'.value'),'next');
    await page.evaluate('document.getElementById("dropdown-companion").remove();document.getElementById("dropdown-companion-style").remove()');
  }

  // 真实Explorer脚本经消息生成文件行，右键事件打开八项菜单；240/800px边缘定位、内边距、标签完整和Escape关闭均执行断言。
  const explorerCSS=await fs.readFile(path.join(root,'media/device-explorer/main.css'),'utf8')+await fs.readFile(path.join(root,'media/dropdowns.css'),'utf8');
  await page.evaluate('(function(css){const style=document.createElement("style");style.textContent=css;document.head.append(style);const root=document.createElement("section");root.id="device-explorer";root.style.cssText="position:fixed;inset:100px 0 0;height:auto;z-index:30;background:var(--popup-bg)";document.body.append(root);window.send=m=>window.__hostMessages.push(m)})('+JSON.stringify(explorerCSS)+')');
  for(const file of ['media/device-processes/processes.js','media/device-explorer/main.js'])await page.evaluate(await fs.readFile(path.join(root,file),'utf8'));
  await page.post({type:'explorerState',serial:'dropdown-phone',tab:'files',capabilities:{}});
  await page.post({type:'explorerFiles',path:'/',entries:[{path:'/example',name:'example',kind:'file',permissions:'-rw-r--r--',size:24}]});
  for(const theme of ['dark','light'])for(const width of [240,800]){
    await page.viewport(width);
    await page.evaluate('document.body.className='+JSON.stringify('vscode-'+theme)+';document.body.style.setProperty("--vscode-menu-background",'+JSON.stringify(theme==='light'?'#fff':'#252526')+');document.body.style.setProperty("--vscode-menu-foreground",'+JSON.stringify(theme==='light'?'#202020':'#ccc')+')');
    await page.evaluate('document.querySelector(".file-row").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:innerWidth-2,clientY:innerHeight-2}))');
    const menu=await page.evaluate('(()=>{const menu=document.querySelector(".explorer-menu"),r=menu.getBoundingClientRect(),s=getComputedStyle(menu);return{x:r.x,right:r.right,bottom:r.bottom,width:r.width,inner:menu.clientWidth,padding:parseFloat(s.paddingLeft),radius:s.borderRadius,labels:[...menu.children].map(row=>({width:row.clientWidth,fits:row.scrollWidth<=row.clientWidth,text:row.textContent}))}})()');
    assert.ok(menu.x>=0&&menu.right<=width&&menu.bottom<=720,JSON.stringify(menu));assert.equal(menu.width,180);assert.equal(menu.radius,'6px');assert.equal(menu.labels.length,8);assert.ok(menu.labels.every(row=>row.width===menu.inner-2*menu.padding&&row.fits));
    await page.key('Escape');assert.equal(await page.evaluate('document.querySelectorAll(".explorer-menu").length'),0);
  }
});
