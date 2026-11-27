/**
 * 功能点：构建面板行为、布局与扩展注册接线。
 * 受影响对象：extension.activate/deactivate、构建栏、RunningDeviceView、LogcatView。
 * 复现路径：Node>=22，执行真实页面脚本与activate，隔离调试注册边界。
 * 测试范围：UI消息与状态、Device Tools 普通Run不继承Logcat调试模式、双向接线、registerAndroidDebugging及registerJvmDebugger参数和停用释放。
 * 执行入口：node --test tests/build-panel-ui.test.js。
 * 预期结果：UI契约不变，包信息延迟读取，停用等待调试注册返回的dispose。
 * 判据：消息、布局、注册参数及释放断言全部满足。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const js = fs.readFileSync(path.join(__dirname, '../media/build-panel.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../media/build-panel.css'), 'utf8');

// 功能：执行完整面板脚本，提供搜索所需的最小 DOM 树与事件冒泡，不模拟浏览器原生选项提交。
// 输入：初始镜像配置和是否为 Logcat；仅选择框预置 button/selectedcontent，搜索由生产脚本注入。
// 输出：可检索节点、活动焦点、真实父子关系、宿主消息及快照入口；保留现有 value 契约。
// 验证：本文件构建栏、variants search 与 variant capabilities；原生 picker、克隆和选项提交由浏览器同名单功能入口覆盖。
function fixture(initialVisible = true, logcat = false) {
  const nodes = {}, sent = [];
  let receive;
  const document = { activeElement: null };
  // 功能：创建支持真实后代文本聚合和后代选择器的最小元素树节点。
  // 输入：生产脚本请求的标签名，前置条件是不模拟原生浏览器选择提交。
  // 输出：支持插入、移除、查询、dataset、冒泡和焦点的节点，不补充能力。
  // 验证：variants search 与 variant capabilities 的文本、节点身份、尾图标固定列和事件隔离。
  function element(tagName) {
    const listeners = new Map();
    return {
      tagName: tagName.toUpperCase(), value: '', children: [], parentNode: null, _text: '', className: '', dataset: {}, disabled: false, hidden: false, title: '', open: false,
      // 功能：按真实 DOM 聚合后代文本，写入时移除原子树，不把无文本图标计入标签。
      // 输入：textContent 字符串或读取请求，子节点由生产脚本创建。
      // 输出：后代文本串联值，或替换原有子树后的文本。
      // 验证：variant capabilities 的标签、安全文本及图标无文本断言。
      get textContent() { return this._text + this.children.map(child => child.textContent).join(''); },
      set textContent(value) { for (const child of [...this.children]) child.remove(); this._text = String(value); },
      classList: { classes: new Set(), toggle(name, force) { if (force) this.classes.add(name); else this.classes.delete(name); }, contains(name) { return this.classes.has(name); } },
      get nextSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null; },
      get options() { return this.children.flatMap(child => child.tagName === 'OPTION' ? [child] : child.tagName === 'OPTGROUP' ? child.options : []); },
      setAttribute(key, value) { this[key] = String(value); },
      // 功能：查询实际元素树的首个匹配后代，不生成或补充任何能力节点。
      // 输入：生产脚本和测试使用的标签、class 或 data 存在选择器。
      // 输出：首个匹配节点，未找到返回 null；未知选择器直接失败。
      // 验证：variants search 与 variant capabilities 的结构、顺序及能力断言。
      querySelector(selector) {
        assert.match(selector, /^(?:[a-z]+|\.[\w-]+|\[data-[\w-]+\])$/);
        for (const child of this.children) {
          const matches = selector.startsWith('.') ? child.className.split(/\s+/).includes(selector.slice(1))
            : selector.startsWith('[') ? child[selector.slice(1, -1)] !== undefined : child.tagName.toLowerCase() === selector;
          if (matches) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
        return null;
      },
      insertBefore(child, reference) {
        if (child === reference) return child;
        if (reference !== null && !this.children.includes(reference)) throw new Error('参考节点不属于父节点');
        const moving = child.parentNode !== null;
        child.remove();
        this.children.splice(reference === null ? this.children.length : this.children.indexOf(reference), 0, child);
        child.parentNode = this;
        if (moving && child.tagName === 'SELECT') child.open = false;
        return child;
      },
      appendChild(child) { return this.insertBefore(child, null); },
      replaceChildren(...items) { for (const child of [...this.children]) child.remove(); for (const child of items) this.appendChild(child); },
      remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; },
      addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(listener); },
      dispatchEvent(event) {
        event.target ||= this;
        event.preventDefault ||= function () { this.defaultPrevented = true; };
        event.stopPropagation ||= function () { this.cancelBubble = true; };
        for (let node = this; node; node = event.bubbles && !event.cancelBubble ? node.parentNode : null) {
          event.currentTarget = node;
          for (const listener of node._listeners.get(event.type) || []) listener.call(node, event);
          node['on' + event.type]?.(event);
        }
        return !event.defaultPrevented;
      },
      _listeners: listeners,
      focus() { document.activeElement = this; },
      matches(selector) { assert.equal(selector, ':open'); return this.open; },
    };
  }
  document.body = element('body');
  document.body.dataset = { mirrorVisible: String(initialVisible) };
  const selects = new Set(['build-project', 'build-target', 'build-run-mode', 'build-debug-mode']);
  // 功能：获取固定控件或查找生产脚本创建的动态搜索与筛选节点。
  // 输入：控件 id，前置条件是动态节点必须由生产脚本创建。
  // 输出：同一节点或动态节点缺失时的 null，固定 select 预置原生按钮树，Clean Project 使用真实独立图标按钮节点。
  // 验证：既有面板回显、variants search、variant capabilities 与 Clean Project 按钮状态断言。
  const get = id => {
    const find = node => node.id === id ? node : node.children.map(find).find(Boolean);
    const existing = find(document.body);
    if (existing) return existing;
    if (id.startsWith('build-target-search') || id.startsWith('build-target-filter-')) return null;
    if (!nodes[id]) {
      const node = nodes[id] = element(selects.has(id) ? 'select' : 'div');
      node.id = id;
      if (selects.has(id)) { const button = element('button'); button.appendChild(element('selectedcontent')); node.appendChild(button); }
      document.body.appendChild(node);
    }
    return nodes[id];
  };
  document.getElementById = id => logcat && ['build-mirror', 'build-explorer', 'build-processes', 'device-explorer', 'build-project', 'build-target', 'build-project-loading', 'build-target-loading', 'build-status', 'build-edit-config', 'build-root-count', 'build-progress', 'build-clean-project', 'build-debug-launch', 'build-debug-attach'].includes(id) ? null : get(id);
  document.createElement = element;
  vm.runInNewContext(js + ';initBuildPanel(send);', { document, send: m => sent.push(m), addEventListener: (type, fn) => { receive = fn; } });
  return { get, sent, document, receive: data => receive({ data }) };
}

// 功能点：仅在 Device Tools 的 JDK 错误状态行提供 edit config。
// 受影响对象：initBuildPanel、构建快照、build-edit-config 和面板桥接。
// 复现路径：依次发送普通错误、JDK 错误、设备错误和成功快照并执行控件点击。
// 测试范围：固定命令、错误以纯文本呈现、状态清理、Logcat 视图没有控件。
// 执行入口：node --test tests/build-panel-ui.test.js。
// 预期结果：只有带 JDK 标记的失败可打开设置，正常或普通失败隐藏入口。
// 判据：错误原文、隐藏状态、消息次数及 Logcat 隔离符合断言。
test('Device Tools edit config follows the JDK error status, not arbitrary failure text', () => {
  const f = fixture(), button = f.get('build-edit-config');
  const snapshot = { type: 'buildState', targets: [], projects: [], status: 'Failed' };
  assert.equal(button.hidden, true);
  const before = f.sent.length;
  f.receive({ ...snapshot, error: 'Ordinary build failure' });
  button.onclick();
  assert.equal(f.sent.length, before);
  const diagnostic = 'Bad JDK directory: <b>[click](command:some.command)</b>';
  f.receive({ ...snapshot, error: diagnostic, canEditGradleJavaHome: true });
  assert.equal(button.hidden, false);
  assert.equal(f.get('build-status').textContent, diagnostic);
  button.onclick();
  assert.equal(f.sent.length, before + 1);
  assert.equal(f.sent.at(-1).type, 'editGradleConfig');
  assert.deepEqual(Object.keys(f.sent.at(-1)), ['type']);
  f.receive({ type: 'error', text: 'Device disconnected' });
  assert.equal(button.hidden, true);
  f.receive({ ...snapshot, error: diagnostic, canEditGradleJavaHome: true });
  f.receive({ ...snapshot, status: 'Ready' });
  assert.equal(button.hidden, true);
  const logcat = fixture(true, true);
  logcat.receive({ ...snapshot, error: diagnostic, canEditGradleJavaHome: true });
  assert.equal(logcat.document.getElementById('build-edit-config'), null);
});

// 功能点：验证 Device Tools 的 Clean Project、Run、Launch、Attach 与 Stop 控件。
// 受影响对象：build-panel.js 状态渲染、清理/启动/停止动作消息和构建栏状态控件。
// 复现路径：创建可安装可调试变体的 fixture，接收 buildState，点击项目清理、三个启动入口与 Stop，再切换 busy、running、错误和空目标。
// 测试范围：页面初始化 sync、Clean Project 不依赖设备或变体、无变体清理仍可 Stop、三类启动动作、运行可用性矩阵、设备缺失、停止状态，以及已移至标题栏的 Logcat/Output 不再形成 DOM 依赖。
// 执行入口：node --test --test-name-pattern="build panel UI renders" tests/build-panel-ui.test.js。
// 预期结果：缺少页面内 Logcat/Output 节点时仍完成初始化并回显项目，清理与运行消息准确，禁用状态与角标跟随宿主快照。
// 判据：首次消息为 sync/getMirrorVisibility，项目和变体均可回显，Clean Project 只在项目有效且空闲时启用，全部消息、状态及结构断言通过。
test('build panel UI renders safe options and routes all commands', () => {
  const f = fixture(), get = f.get;
  assert.equal(f.sent[0].action, 'sync');
  assert.equal(f.sent[1].type, 'getMirrorVisibility');
  assert.equal(get('build-run').disabled, true);
  assert.equal(get('build-clean-project').disabled, true);
  assert.equal(get('build-project-loading').hidden, true);
  assert.equal(get('build-target-loading').hidden, true);
  assert.equal(get('build-device-loading').hidden, false);
  assert.equal(get('build-profiler').onclick, undefined);
  const state = { type: 'buildState', projects: [{ id: 'root', label: '<Project>' }], project: 'root', targets: [{ id: ':app:Debug', label: 'app | debug', kind: 'application', buildable: true, debuggable: true, installable: true }], target: ':app:Debug', targetVariant: 'Debug', targetBuildable: true, targetDebuggable: true, targetInstallable: true, debugMode: 'dual', busy: false, deviceLoading: false, status: 'Ready' };
  f.receive({ ...state, deviceLoading: true });
  assert.equal(get('build-project-loading').hidden, true);
  assert.equal(get('build-target-loading').hidden, true);
  assert.equal(get('build-device-loading').hidden, false);
  f.receive(state);
  assert.equal(get('build-device-loading').hidden, true);
  assert.equal(get('build-project').options[0].textContent, '<Project>');
  assert.equal(get('build-project').value, 'root');
  assert.equal(get('build-target').value, ':app:Debug');
  assert.equal(get('build-clean-project').disabled, false);
  get('build-clean-project').onclick();
  assert.equal(f.sent.at(-1).action, 'cleanProject');
  f.receive({ ...state, target: '', targets: [], busy: false });
  assert.equal(get('build-clean-project').disabled, false, 'Clean Project 不依赖变体');
  f.receive(state);
  f.receive({ type: 'devices', serial: 'phone' });
  f.receive({ type: 'deviceLoading', loading: false });
  assert.equal(get('build-device-loading').hidden, true);
  assert.equal(get('build-debug-launch').disabled, false);
  assert.equal(get('build-debug-attach').disabled, false);
  assert.equal(get('build-run').disabled, false);
  get('build-mirror').onclick();
  assert.equal(f.sent.at(-1).type, 'setDeviceViewMode');
  assert.equal(f.sent.at(-1).mode, 'hidden');
  f.receive({ type: 'mirrorVisibility', visible: false });
  assert.equal(get('build-mirror')['aria-pressed'], 'false');
  assert.equal(get('build-mirror').title, 'Show mirroring');
  get('build-mirror').onclick();
  assert.equal(f.sent.at(-1).mode, 'mirror');
  f.receive({ type: 'mirrorVisibility', visible: true });
  assert.equal(get('build-mirror')['aria-pressed'], 'true');
  get('build-project').onchange();
  assert.equal(f.sent.at(-1).value, 'root');
  get('build-target').onchange({ target: get('build-target') });
  assert.equal(f.sent.at(-1).action, 'target');
  get('build-run').onclick(); assert.equal(f.sent.at(-1).action, 'runApp');
  const buttons = [['build-run','run','runApp'], ['build-debug-launch','debugLaunch','debugLaunch'], ['build-debug-attach','debugAttach','debugAttach']];
  for (const [current, activeAction, action] of buttons) {
    f.receive({ ...state, activeAction, toolbarAction: action, running: true });
    for (const [id] of buttons) {
      assert.equal(get(id).disabled, action === 'debugLaunch' && id === 'build-debug-attach');
      assert.equal(get(id).classList.contains('active'), id === current);
      assert.equal(get(id)['data-activity'], id === current ? 'running' : 'idle');
    }
    assert.equal(get('build-stop').disabled, false);
    assert.equal(get('build-stop').classList.contains('active'), true);
    get(current).onclick(); assert.equal(f.sent.at(-1).action, action);
    get('build-stop').onclick(); assert.equal(f.sent.at(-1).action, 'stop');
  }
  assert.equal(get('build-wifi').onclick, undefined);
  assert.equal(f.sent.some(message => message.type === 'pairDevice'), false);
  f.receive({ type: 'error', text: 'ADB timeout' });
  assert.equal(get('build-status').textContent, 'ADB timeout');
  assert.equal(get('build-status').classList?.failed, undefined);
  f.receive({ ...state, target: '', targets: [], operationAction: 'cleanProject', busy: true, gradleLoading: false, deviceLoading: false, status: 'cleanProject: root' });
  assert.equal(get('build-clean-project').disabled, true);
  assert.equal(get('build-stop').disabled, false, '无 Variant 的 Clean Project 仍可停止');
  get('build-stop').onclick();
  assert.equal(f.sent.at(-1).action, 'stop');
  f.receive({ ...state, activeAction: 'run', toolbarAction: 'runApp', operationAction: 'runApp', busy: true, gradleLoading: false, deviceLoading: false, status: 'Starting Android debugger' });
  assert.equal(get('build-project-loading').hidden, true);
  assert.equal(get('build-target-loading').hidden, true);
  f.receive({ ...state, activeAction: 'run', toolbarAction: 'runApp', operationAction: 'runApp', busy: true, gradleLoading: true, deviceLoading: false, status: 'Gradle :app:installDebug' });
  assert.equal(get('build-project-loading').hidden, false);
  assert.equal(get('build-target-loading').hidden, false);
  assert.equal(get('build-device-loading').hidden, true);
  assert.equal(get('build-run-icon').className, 'codicon codicon-play');
  assert.equal(get('build-run').disabled, false);
  assert.equal(get('build-target').disabled, true);
  get('build-run').onclick();
  assert.equal(f.sent.at(-1).action, 'runApp');
  f.receive({ ...state, activeAction: 'run', toolbarAction: 'runApp', busy: false, running: true });
  assert.equal(get('build-run-icon').className, 'codicon codicon-play');
  get('build-run').onclick();
  assert.equal(f.sent.at(-1).action, 'runApp');
  f.receive({ ...state, error: 'Build failed' });
  for (const id of ['build-project-loading', 'build-target-loading', 'build-device-loading']) assert.equal(get(id).hidden, true);
  assert.equal(get('build-status').textContent, 'Build failed');
  f.receive({ type: 'devices', serial: undefined });
  f.receive({ type: 'buildState', targets: [], projects: [], project: '', target: '', busy: false });
  assert.equal(get('build-target').options[0].textContent, 'No Android variants');
  for (const id of ['build-clean-project', 'build-run', 'build-debug-launch', 'build-debug-attach', 'build-stop']) assert.equal(get(id).disabled, true, id);
  f.receive({ ...state, project: '', target: '', targets: [], targetVariant: undefined, targetDebuggable: false, targetInstallable: false });
  for (const id of ['build-clean-project', 'build-run', 'build-debug-launch', 'build-debug-attach', 'build-stop']) assert.equal(get(id).disabled, true, id);
  f.receive({ ...state, target: ':app:Release', targetVariant: 'release', targetDebuggable: false });
  assert.equal(get('build-debug-launch').disabled, true);
  assert.equal(get('build-debug-attach').disabled, true);
});

/**
 * 功能点：变体搜索仅过滤原生选项，不提交选择，并遵守项目快照和焦点生命周期。
 * 受影响对象：initBuildPanel、动态搜索 div/input、独立空提示、select.options、target 消息和键盘监听器。
 * 复现路径：Node>=22 创建 Device Tools 夹具，投递多语种变体，通知 picker 开合，输入查询、操作键盘并连续更新宿主快照。
 * 测试范围：label/id、大小写、trim、中文、特殊字符、空词、无结果、隐藏当前项、change/Enter/组合输入隔离、上下键、Escape、同项目刷新、项目变化及禁用空态。
 * 执行入口：node --test --test-name-pattern="variants search" tests/build-panel-ui.test.js。
 * 预期结果：完整选项只改变 hidden；搜索节点、选值和输入焦点保持；关闭清查询，Escape 原位重插并归还焦点；真实 select change 仅发一条 target。
 * 判据：每项结构、值、节点身份、焦点、事件默认行为和消息断言均通过；夹具不替代原生浏览器 picker 验收。
 */
test('variants search filters without selecting and preserves snapshot lifecycle', () => {
  const f = fixture(), target = f.get('build-target'), input = f.get('build-target-search'), empty = f.get('build-target-search-empty');
  const state = { type: 'buildState', project: 'root', projects: [{ id: 'root', label: '工程' }, { id: 'other', label: '另一工程' }],
    targets: [{ id: ':app:CnPhoneDebug', label: '应用 | 中文 Debug', kind: 'application', buildable: true, debuggable: true, installable: true }, { id: ':lib:DemoRelease', label: 'Library | release', kind: 'library', buildable: true, debuggable: false, installable: false }, { id: ':special:[x]+.*', label: '特殊 <&> [x]+.*', kind: 'application', buildable: false, debuggable: false, installable: false }],
    target: ':app:CnPhoneDebug', targetBuildable: true, targetDebuggable: true, targetInstallable: true, busy: false };
  f.receive(state);
  assert.equal(input.tagName, 'INPUT');
  assert.equal(input.parentNode.tagName, 'DIV');
  assert.equal(input.parentNode, target.querySelector('[data-variant-search]'));
  assert.equal(input.parentNode.parentNode, target);
  assert.equal(empty.parentNode, target);
  assert.notEqual(empty.parentNode, input.parentNode);
  assert.equal(target.querySelector('button').nextSibling, input.parentNode);
  assert.equal(input.parentNode.nextSibling, empty);
  const options = [...target.options], baseline = f.sent.length;
  // 功能：模拟原生 CSS 开合通知，不调用生产闭包。
  // 输入：是否打开及动画来源，前置条件是搜索已初始化。
  // 输出：派发动画事件并更新夹具的原生展开标志。
  // 验证：本用例动画来源隔离、焦点和清查询；浏览器 variants search 测试真实开合。
  const notify = (open, source = target) => {
    target.open = open;
    target.dispatchEvent({ type: 'animationstart', animationName: open ? 'variant-search-open' : 'variant-search-closed', target: source });
  };
  // 功能：设置单测文本并派发冒泡 input，不派发选择事件。
  // 输入：查询字符串，前置条件是生产搜索监听已绑定。
  // 输出：由生产过滤器控制 hidden 的可见选项 id。
  // 验证：本入口全部文字匹配、空词和无结果表。
  const query = text => { input.value = text; input.dispatchEvent({ type: 'input', bubbles: true }); return target.options.filter(option => !option.hidden).map(option => option.value); };
  // 功能：派发搜索键盘事件并保留默认行为证据。
  // 输入：按键和组合态，前置条件是搜索节点来自生产脚本。
  // 输出：带默认行为和冒泡标记的事件。
  // 验证：本入口上下键、Enter、Escape 及组合输入隔离断言。
  const key = (name, isComposing = false) => { const event = { type: 'keydown', key: name, isComposing, bubbles: true }; input.dispatchEvent(event); return event; };
  notify(true);
  assert.equal(f.document.activeElement, input);
  for (const [text, ids] of [
    ['  dEbUg  ', [state.targets[0].id]], ['  :LIB:demorelease ', [state.targets[1].id]], ['中文', [state.targets[0].id]],
    ['[x]+.*', [state.targets[2].id]], ['<&>', [state.targets[2].id]], ['not present', []], ['', state.targets.map(item => item.id)], [' \t ', state.targets.map(item => item.id)],
  ]) {
    assert.deepEqual(query(text), ids, text);
    assert.deepEqual(target.options, options, '过滤保留所有原选项及顺序');
    assert.equal(target.value, state.target, '隐藏当前项也不改变选择');
    assert.equal(empty.hidden, text.trim() === '' || ids.length > 0);
    assert.equal(f.sent.length, baseline, '搜索不得发送任何宿主消息');
  }
  query('release');
  assert.equal(key('ArrowDown').defaultPrevented, true);
  assert.equal(f.document.activeElement, options[1]);
  query(''); input.focus();
  assert.equal(key('ArrowUp').defaultPrevented, true);
  assert.equal(f.document.activeElement, options.at(-1));
  options[0].disabled = true;
  input.focus(); key('ArrowDown'); assert.equal(f.document.activeElement, options[1]);
  options[0].disabled = false;
  input.focus(); query('missing'); key('ArrowDown'); key('ArrowUp');
  assert.equal(f.document.activeElement, input);
  assert.equal(key('Enter').defaultPrevented, true);
  assert.equal(target.open, true);
  const composed = key('Enter', true);
  assert.equal(composed.defaultPrevented, undefined);
  for (const type of ['change', 'click']) {
    const event = { type, bubbles: true };
    input.dispatchEvent(event);
    assert.equal(event.cancelBubble, true);
    assert.equal(event.defaultPrevented, undefined);
  }
  target.onchange({ target: input });
  assert.equal(f.sent.length, baseline);
  const parent = target.parentNode, next = target.nextSibling, siblings = [...parent.children];
  assert.equal(key('Escape').defaultPrevented, true);
  assert.equal(target.open, false);
  assert.equal(target.parentNode, parent);
  assert.equal(target.nextSibling, next);
  assert.deepEqual(parent.children, siblings);
  assert.equal(f.document.activeElement, target);
  assert.equal(input.value, '');
  assert.equal(empty.hidden, true);
  assert.equal(target.value, state.target);
  assert.equal(f.sent.length, baseline);
  notify(true); query('release');
  const refreshed = { ...state, targets: [...state.targets, { id: ':new:Release', label: '新增 release', kind: 'application', buildable: true, debuggable: false, installable: true }] };
  f.receive(refreshed);
  assert.equal(f.get('build-target-search'), input);
  assert.equal(f.document.activeElement, input);
  assert.equal(target.open, true);
  assert.equal(input.value, 'release');
  assert.deepEqual(target.options.filter(option => !option.hidden).map(option => option.value), [':lib:DemoRelease', ':new:Release']);
  assert.ok(options.every(option => option.parentNode === null), '快照只移除旧 option');
  const reduced = { ...refreshed, targets: refreshed.targets.filter(item => item.id !== ':special:[x]+.*') };
  f.receive(reduced);
  assert.deepEqual(target.options.map(option => option.value), reduced.targets.map(item => item.id));
  assert.equal(f.get('build-target-search'), input);
  assert.equal(f.document.activeElement, input);
  assert.equal(input.value, 'release');
  assert.deepEqual(target.options.filter(option => !option.hidden).map(option => option.value), [':lib:DemoRelease', ':new:Release']);
  notify(true, input);
  assert.equal(input.value, 'release', '后代动画不得重置搜索');
  notify(false);
  assert.equal(input.value, '');
  notify(true); query('Debug');
  const currentOption = target.options.find(option => !option.hidden);
  currentOption.focus();
  const escape = { type: 'keydown', key: 'Escape', bubbles: true };
  currentOption.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(target.open, false);
  assert.equal(f.document.activeElement, target);
  for (const change of [{ project: 'other' }, { busy: true }, { stopping: true }, { targets: [], target: '' }]) {
    f.receive(state); notify(true); query('missing');
    f.receive({ ...state, ...change });
    assert.equal(target.open, false);
    assert.equal(input.value, '');
    assert.equal(empty.hidden, true);
    assert.equal(f.get('build-target-search'), input);
    assert.ok(target.options.every(option => !option.hidden));
    assert.equal(target.disabled, !!(change.busy || change.stopping || change.targets));
  }
  f.receive(state); notify(true); query('release');
  f.get('build-project').value = 'other';
  f.get('build-project').onchange();
  assert.equal(target.open, false);
  assert.equal(input.value, '');
  assert.equal(f.sent.length, baseline + 1);
  assert.deepEqual({ ...f.sent.at(-1) }, { type: 'buildPanel', action: 'project', value: 'other' });
  target.value = ':lib:DemoRelease';
  target.dispatchEvent({ type: 'change', bubbles: true });
  assert.equal(f.sent.length, baseline + 2);
  assert.deepEqual({ ...f.sent.at(-1) }, { type: 'buildPanel', action: 'target', value: ':lib:DemoRelease' });
});

/**
 * 功能点：变体以完整任务名加 Owner 首字母大写后缀展示和搜索，不移除 install/sign2install 或特殊文字。
 * 受影响对象：initBuildPanel、原生 option 的 value/label/title/aria-label、变体搜索与 target 消息。
 * 复现路径：Node>=22 创建夹具，投递完整长任务名加 App 后缀、中文特殊任务名加 Special 后缀的标签，输入 install/sign2install 后提交原始 id。
 * 测试范围：所有标签和可访问文本保留完整任务名与后缀、典型标签不含空格或竖线、HTML 字符仅作为文本、两类关键词对应记录、搜索零消息和 change 单次原始 id。
 * 执行入口：node --test --test-name-pattern="variant full names" tests/build-panel-ui.test.js。
 * 预期结果：完整任务名及 Owner 后缀原样显示，不强制任务名首字母大写；搜索只过滤，真实选择消息保持原始 id。
 * 判据：逐字文本、可见 id、节点数量及完整消息数组均匹配；多行和外框几何由浏览器同名入口覆盖。
 */
// 功能：验证生产脚本完整保留任务名与 Owner 后缀，并按完整标签/原始 id 搜索。
// 输入：含 install/sign2install、中文特殊字符及无空格或竖线后缀标签的显式能力快照。
// 输出：完整文本、过滤结果和精确单条 target 消息断言。
// 验证：上述 variant full names 单元入口及浏览器同名入口。
test('variant full names', () => {
  const f = fixture(), target = f.get('build-target'), input = f.get('build-target-search');
  const targets = [
    { id: ':app:installCnPhoneInternationalEnterpriseCustomerAcceptanceContinuousIntegrationRelease', label: 'installCnPhoneInternationalEnterpriseCustomerAcceptanceContinuousIntegrationReleaseApp', kind: 'application', buildable: true, installable: true, debuggable: true },
    { id: ':app:sign2installCnPhoneInternationalEnterpriseCustomerAcceptanceContinuousIntegrationRelease', label: 'sign2installCnPhoneInternationalEnterpriseCustomerAcceptanceContinuousIntegrationReleaseApp', kind: 'application', buildable: true, installable: true, debuggable: false },
    { id: ':special:中文<&>[x]+.*', label: '特殊中文<&>[x]+.*DebugSpecial', kind: 'library', buildable: true, installable: false, debuggable: false },
  ];
  f.receive({ type: 'buildState', project: 'root', projects: [{ id: 'root', label: '工程' }], targets,
    target: targets[2].id, targetBuildable: true, targetInstallable: false, targetDebuggable: false, busy: false });
  for (const [index, option] of target.options.entries()) {
    const expected = targets[index], label = option.querySelector('.variant-option-label');
    assert.equal(option.value, expected.id);
    assert.equal(label.textContent, expected.label);
    assert.doesNotMatch(label.textContent, /[\s|]/, '完整任务名与 Owner 后缀之间不得含空格或竖线');
    assert.ok(label.textContent.endsWith(index < 2 ? 'App' : 'Special'), 'Owner 首字母大写后缀必须完整保留');
    assert.equal(label.children.length, 0, '特殊字符不能解析为 HTML');
    assert.equal(option.textContent, expected.label);
    assert.ok(option.title.startsWith(expected.label), option.title);
    assert.equal(option['aria-label'], option.title);
    assert.ok(option['aria-label'].startsWith(expected.label), option['aria-label']);
  }
  const baseline = f.sent.length, original = [...target.options];
  for (const [text, indices] of [['install', [0, 1]], ['sign2install', [1]], ['  SIGN2INSTALL  ', [1]], ['中文', [2]], ['<&>', [2]], ['[x]+.*', [2]]]) {
    input.value = text; input.dispatchEvent({ type: 'input', bubbles: true });
    assert.deepEqual(target.options.filter(option => !option.hidden).map(option => option.value), indices.map(index => targets[index].id), text);
    assert.deepEqual(target.options, original);
    assert.equal(target.value, targets[2].id);
    assert.equal(f.sent.length, baseline, '关键词输入不得发送选择消息');
  }
  target.value = targets[1].id;
  target.dispatchEvent({ type: 'change', bubbles: true });
  assert.deepEqual(f.sent.slice(baseline).map(message => ({ ...message })), [{ type: 'buildPanel', action: 'target', value: targets[1].id }]);
});

/**
 * 功能点：变体能力决定尾图标、交集筛选及运行调试状态，不按名称猜测。
 * 受影响对象：initBuildPanel、变体元数据、能力按钮、原生 option、Run/Launch/Attach 及共享 CSS。
 * 复现路径：Node>=22 执行真实脚本，投递四种调试/安装组合、库原始能力冲突和缺失字段，输入关键词、切换按钮并更新快照。
 * 测试范围：严格 true、尾图标顺序和固定列标识、无文本图标、能力 AND 文本、完整 keydown/keyup、重复键、Tab/Escape、零消息、生命周期和无设备运行状态。
 * 执行入口：node --test --test-name-pattern="variant capabilities" tests/build-panel-ui.test.js。
 * 预期结果：仅支持能力显示图标，三个能力各占与搜索按钮对应的固定列，库禁调试安装，筛选不提交选择；页面不产生 Build/Install 动作，Run 不借用停止语义。
 * 判据：结构、列标识、能力组合、事件与精确消息全部匹配；原生克隆、中心对齐、命中区和鼠标行为由浏览器同名单功能入口覆盖。
 */
test('variant capabilities', () => {
  const f = fixture(), target = f.get('build-target'), input = f.get('build-target-search');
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
  const state = { type: 'buildState', project: 'root', projects: [{ id: 'root', label: '工程' }], targets,
    target: targets[0].id, targetBuildable: true, targetDebuggable: true, targetInstallable: true, busy: false };
  f.receive(state);
  const keys = ['debuggable', 'installable', 'buildable'];
  const buttons = keys.map(key => f.get('build-target-filter-' + key));
  const expectedIcons = [
    ['debug', 'cloud-download', 'tools'], ['debug', 'tools'], ['cloud-download', 'tools'], ['tools'], ['tools'], [], [], [], ['debug', 'cloud-download'],
  ];
  assert.deepEqual(buttons.map(button => button['aria-pressed']), ['false', 'false', 'false']);
  assert.deepEqual(buttons[0].parentNode.children, buttons);
  assert.deepEqual(buttons.map(button => button.children[0].className), ['codicon codicon-debug', 'codicon codicon-cloud-download', 'codicon codicon-tools']);
  for (const [index, option] of target.options.entries()) {
    const label = option.querySelector('.variant-option-label'), badges = option.querySelector('.variant-option-capabilities');
    assert.equal(option['role'], 'option');
    assert.deepEqual(option.children, [label, badges], '标签在左，能力容器在尾部');
    assert.equal(label.textContent, targets[index].label);
    assert.equal(option.textContent, targets[index].label, '图标不得增加文本或破坏原有断言');
    assert.equal(option.hidden, false, '默认不过滤，包括无能力与库');
    assert.deepEqual(badges.children.map(icon => icon.className), expectedIcons[index].map(icon => 'codicon codicon-' + icon));
    assert.deepEqual(badges.children.map(icon => icon.dataset.capability), expectedIcons[index].map(icon => ({ debug: 'debuggable', 'cloud-download': 'installable', tools: 'buildable' })[icon]));
    for (const icon of badges.children) { assert.equal(icon['aria-hidden'], 'true'); assert.equal(icon.textContent, ''); }
    assert.equal(option['aria-label'], option.title);
  }
  const dropdowns = fs.readFileSync(path.join(__dirname, '../media/dropdowns.css'), 'utf8');
  const suppressed = [...dropdowns.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^{}]*display:none;content:none[^{}]*\}/g)];
  assert.equal(suppressed.length, 1);
  assert.deepEqual(suppressed[0][1].trim().split(/,(?=body)/).map(selector => selector.trim()), ['body select:is(#dev,#build-project,#build-target) option::before', 'body select:is(#dev,#build-project,#build-target) option::checkmark']);
  assert.match(css, /#build-target selectedcontent \.variant-option-capabilities\{display:none\}/);
  assert.match(css, /#build-target \.variant-capability-filters\{[^}]*grid-template-columns:repeat\(3,26px\)/);
  assert.match(css, /#build-target \.variant-option-capabilities\{[^}]*grid-template-columns:repeat\(3,26px\)[^}]*margin-inline-start:auto/);
  for (const [key, column] of [['debuggable', 1], ['installable', 2], ['buildable', 3]]) assert.match(css, new RegExp('\\[data-capability="' + key + '"\\]\\{grid-column:' + column + '\\}'));
  const baseline = f.sent.length, original = [...target.options];
  // 功能：派发真实绑定所需的最小事件，不模拟浏览器默认激活。
  // 输入：实际节点、事件类型及键盘属性，前置条件是生产监听已安装。
  // 输出：带 preventDefault/stopPropagation 结果的事件。
  // 验证：本入口 click、Space/Enter 按下释放、重复键、Tab/Escape 隔离断言。
  const dispatch = (node, type, fields = {}) => { const event = { type, bubbles: true, ...fields }; node.dispatchEvent(event); return event; };
  // 功能：读取未隐藏选项的原始顺序，不从夹具推导能力。
  // 输入：生产脚本更新后的 target.options。
  // 输出：可见 id 列表。
  // 验证：本入口全部能力交集及关键词期望表。
  const visible = () => target.options.filter(option => !option.hidden).map(option => option.value);
  for (const [mask, indices] of [[0,[0,1,2,3,4,5,6,7,8]],[1,[0,1,8]],[3,[0,8]],[2,[0,2,8]],[6,[0,2]],[7,[0]],[5,[0,1]],[4,[0,1,2,3,4]],[0,[0,1,2,3,4,5,6,7,8]]]) {
    for (let index = 0; index < keys.length; index++) {
      const enabled = !!(mask & (1 << index));
      if ((buttons[index]['aria-pressed'] === 'true') !== enabled) {
        const event = dispatch(buttons[index], 'click');
        assert.equal(event.defaultPrevented, true); assert.equal(event.cancelBubble, true);
      }
    }
    assert.deepEqual(visible(), indices.map(index => targets[index].id));
    assert.deepEqual(target.options, original); assert.equal(target.value, state.target); assert.equal(f.sent.length, baseline);
  }
  dispatch(buttons[0], 'click');
  input.value = ' ONLY '; dispatch(input, 'input');
  assert.deepEqual(visible(), [targets[1].id]);
  dispatch(buttons[1], 'click'); assert.deepEqual(visible(), []);
  assert.equal(f.get('build-target-search-empty').hidden, false);
  input.value = ''; dispatch(input, 'input'); assert.deepEqual(visible(), [targets[0].id, targets[8].id]);
  dispatch(buttons[0], 'click'); dispatch(buttons[1], 'click');
  target.open = true;
  for (const name of [' ', 'Enter']) {
    const button = buttons[0]; button.focus();
    for (const type of ['keydown', 'keyup']) {
      const event = dispatch(button, type, { key: name });
      assert.equal(event.defaultPrevented, true); assert.equal(event.cancelBubble, true);
      assert.equal(button['aria-pressed'], 'true', 'keyup 不得二次切换');
    }
    dispatch(button, 'keydown', { key: name, repeat: true });
    assert.equal(button['aria-pressed'], 'true'); assert.equal(target.open, true); assert.equal(target.value, state.target);
    dispatch(button, 'click');
  }
  assert.equal(dispatch(buttons[0], 'keydown', { key: 'Enter', isComposing: true }).defaultPrevented, undefined);
  assert.equal(buttons[0]['aria-pressed'], 'false');
  for (const type of ['keydown', 'keyup']) {
    const tab = dispatch(buttons[0], type, { key: 'Tab' });
    assert.equal(tab.defaultPrevented, undefined); assert.equal(tab.cancelBubble, true);
  }
  dispatch(buttons[0], 'click'); input.value = 'only'; dispatch(input, 'input');
  f.receive({ ...state, targets: [...targets, { id: ':new:Only', label: '新增 only', kind: 'application', buildable: true, debuggable: true, installable: false }] });
  assert.equal(f.get('build-target-search'), input); assert.equal(f.get('build-target-filter-debuggable'), buttons[0]);
  assert.equal(buttons[0]['aria-pressed'], 'true'); assert.equal(input.value, 'only');
  assert.deepEqual(visible(), [targets[1].id, ':new:Only']);
  assert.equal(dispatch(buttons[0], 'keydown', { key: 'Escape' }).defaultPrevented, true);
  assert.equal(target.open, false); assert.equal(f.document.activeElement, target);
  assert.equal(input.value, ''); assert.ok(buttons.every(button => button['aria-pressed'] === 'false'));
  for (const change of [{ project: 'other' }, { project: undefined, projects: [], targets: [], target: '' }, { busy: true }, { stopping: true }, { targets: [], target: '' }]) {
    f.receive(state); target.open = true; dispatch(buttons[0], 'click'); input.value = 'missing'; dispatch(input, 'input');
    f.receive({ ...state, ...change });
    assert.equal(target.open, false); assert.equal(input.value, '');
    assert.ok(buttons.every(button => button['aria-pressed'] === 'false'));
    assert.equal(f.get('build-target-search-empty').hidden, true);
  }
  f.receive(state); target.open = true; dispatch(buttons[2], 'click');
  input.value = 'buildable'; dispatch(input, 'input');
  assert.deepEqual(visible(), [], '关键词只匹配 label/id，不匹配能力提示或图标');
  f.get('build-project').value = 'other'; f.get('build-project').onchange();
  assert.equal(target.open, false); assert.equal(input.value, ''); assert.ok(buttons.every(button => button['aria-pressed'] === 'false'));
  assert.equal(f.sent.length, baseline + 1);
  assert.deepEqual({ ...f.sent.at(-1) }, { type: 'buildPanel', action: 'project', value: 'other' });
  assert.equal(f.sent.slice(baseline).some(message => message.action === 'target'), false, '筛选、键盘、快照关闭均不发送 target');
  f.receive({ type: 'devices', serial: 'phone' });
  for (const index of [0, 1, 2, 3, 4, 5, 6, 8]) {
    const item = targets[index], library = item.kind === 'library';
    const debuggable = library ? false : item.debuggable === true;
    const installable = library ? false : item.installable === true;
    f.receive({ ...state, target: item.id, targetBuildable: item.buildable, targetDebuggable: debuggable, targetInstallable: installable });
    assert.deepEqual(['build-debug-launch','build-run','build-debug-attach'].map(id => f.get(id).disabled),
      [!(debuggable && installable), !installable, !debuggable], item.id);
  }
  f.receive({ type: 'devices', serial: '' });
  const libraryState = { ...state, target: targets[4].id, targetBuildable: true, targetDebuggable: false, targetInstallable: false };
  f.receive(libraryState);
  for (const change of [{ busy: true, activeAction: 'build' }, { stopping: true }, { targetBuildable: false }, { targetBuildable: undefined }]) {
    f.receive({ ...libraryState, ...change });
    const before = f.sent.length; f.get('build-run').onclick();
    assert.equal(f.sent.length, before, '禁用 Run 不发送 run 或 stop');
  }
});

/**
 * 功能点：按 AGP debuggable 控制变体调试控件状态。
 * 受影响对象：build-panel.js render、variants、Debug Mode、Launch/Attach、Run。
 * 复现路径：投递真实格式的多维变体快照，切换名称与 debuggable 真值、设备和 busy/running/stopping。
 * 测试范围：六模式入口、名称与能力相反、自定义名称、能力缺失、空态及忙碌互斥。
 * 执行入口：node --test tests/build-panel-ui.test.js；npm test。
 * 预期结果：调试按 targetDebuggable 解禁，安装按 targetInstallable 解禁；两项能力独立，忙碌时保留停止入口。
 * 判据：每个实际控件 disabled 与选项断言匹配预期；真实鼠标交互由 logcat-browser 同功能覆盖。
 */
test('variant controls follow AGP debuggable capability instead of names', () => {
  const f = fixture();
  const state = { type: 'buildState', projects: [{ id: 'root', label: 'Project' }], project: 'root',
    targets: [{ id: ':app:CnPhoneDebug', label: 'app | CnPhoneDebug', kind: 'application', buildable: true, debuggable: true, installable: true }, { id: ':app:CnPhoneRelease', label: 'app | CnPhoneRelease', kind: 'application', buildable: true, debuggable: false, installable: false }],
    target: ':app:CnPhoneDebug', targetVariant: 'CnPhoneDebug', targetBuildable: true, targetDebuggable: true, targetInstallable: true, debugMode: 'dual', busy: false };
  f.receive({ type: 'devices', serial: 'phone' });
  for (const variant of ['Debug', 'DemoDebug', 'CnPhoneDebug']) {
    f.receive({ ...state, targetVariant: variant });
    for (const id of ['build-debug-launch', 'build-debug-attach', 'build-run']) assert.equal(f.get(id).disabled, false, variant + id);
  }
  f.receive({ ...state, target: ':app:CnPhoneRelease', targetVariant: 'CnPhoneRelease', targetDebuggable: false, targetInstallable: false });
  assert.deepEqual(f.get('build-target').options.map(option => ({ id: option.value, label: option.textContent })), state.targets.map(({ id, label }) => ({ id, label })));
  assert.equal(f.get('build-target').disabled, false);
  assert.equal(f.get('build-run').disabled, true);
  f.receive({ ...state, targetInstallable: false });
  assert.equal(f.get('build-debug-attach').disabled, false);
  assert.equal(f.get('build-debug-launch').disabled, true);
  assert.equal(f.get('build-run').disabled, true);
  f.receive({ ...state, targetDebuggable: false, targetInstallable: true });
  assert.equal(f.get('build-run').disabled, false);
  for (const id of ['build-debug-launch', 'build-debug-attach']) assert.equal(f.get(id).disabled, true, id);
  for (const phase of [{ busy: true }, { running: true }, { stopping: true }]) {
    f.receive({ ...state, ...phase, activeAction: 'debugLaunch', toolbarAction: 'debugLaunch', operationAction: 'debugLaunch' });
    assert.equal(f.get('build-debug-launch').disabled, !!phase.stopping);
    assert.equal(f.get('build-debug-attach').disabled, true);
  }
  f.receive({ ...state, targetVariant: 'DebugDemoRelease', targetDebuggable: false });
  // Device Tools 的 Run 固定为普通启动，不继承 Logcat 下拉所选的调试模式；Logcat 专项继续验证不可调试时禁用。
  f.receive({ ...state, runMode: 'debug-0', runModes: [{ id: 'run', label: 'Application', action: 'run' }, { id: 'debug-0', label: 'Debug', action: 'debug' }], targetDebuggable: false });
  assert.equal(f.get('build-run').disabled, false);
  f.receive({ ...state, runMode: 'run', targetDebuggable: false });
  assert.equal(f.get('build-run').disabled, false);
  for (const name of ['Release', 'DebugCallstack', 'Production']) {
    f.receive({ ...state, targetVariant: name, targetDebuggable: true });
    assert.equal(f.get('build-debug-attach').disabled, false, name);
  }
  f.receive({ ...state, targetVariant: 'Debug', targetDebuggable: false });
  f.receive({ ...state, targetDebuggable: undefined });
  f.receive(state); f.receive({ type: 'devices', serial: '' });
  assert.equal(f.get('build-debug-attach').disabled, true);
});

/**
 * 功能点：设备工具栏颜色、角标和运行按钮矩阵。
 * 受影响对象：initBuildPanel.render、Run/Launch/Attach/Stop、build-panel.css。
 * 复现路径：有效设备和可安装可调试变体，依次发送各动作加载、运行、停止、失败及空闲快照，并点击可用按钮。
 * 测试范围：完整矩阵、操作归属、无设备/无能力、Gradle互斥、停止保留角标、失败清除、真实消息与Logcat隔离。
 * 执行入口：node --test --test-name-pattern="toolbar activity" tests/build-panel-ui.test.js。
 * 预期结果：角标与宿主一致，可用按钮发送真实动作，停止及失败后无残留。
 * 判据：所有角标、禁用态、消息与样式契约断言通过；视觉布局由浏览器同功能入口验证。
 */
// 功能：逐项验证工具栏状态映射，不替换生产状态逻辑。
// 输入：完整宿主快照和真实脚本初始化夹具。
// 输出：加载、运行、停止及能力矩阵断言。
// 验证：上述 toolbar activity 定向入口。
test('toolbar activity follows lifecycle and execution availability matrix', () => {
  const f = fixture(), ids = ['build-run', 'build-debug-launch', 'build-debug-attach'];
  const state = { type: 'buildState', project: 'root', projects: [{ id: 'root', label: 'Project' }],
    targets: [{ id: ':app:assembleDebug', label: 'Debug', kind: 'application', buildable: true, installable: true, debuggable: true }],
    target: ':app:assembleDebug', targetBuildable: true, targetInstallable: true, targetDebuggable: true, busy: false, running: false };
  f.receive({ type: 'devices', serial: 'phone' });
  for (const [index, action] of ['runApp', 'debugLaunch', 'debugAttach'].entries()) {
    const active = { ...state, toolbarAction: action, operationAction: action };
    f.receive({ ...active, busy: true });
    assert.deepEqual(ids.map(id => f.get(id).disabled), ids.map((_, i) => i !== index));
    assert.deepEqual(ids.map(id => f.get(id)['data-activity']), ids.map((_, i) => i === index ? 'loading' : 'idle'));
    f.receive({ ...active, stopping: true });
    assert.deepEqual(ids.map(id => f.get(id).disabled), [true, true, true]);
    assert.equal(f.get(ids[index])['data-activity'], 'loading');
    f.receive({ ...active, running: true });
    assert.deepEqual(ids.map(id => f.get(id).disabled), [false, false, action === 'debugLaunch']);
    assert.deepEqual(ids.map(id => f.get(id)['data-activity']), ids.map((_, i) => i === index ? 'running' : 'idle'));
    for (const [i, next] of ['runApp', 'debugLaunch', 'debugAttach'].entries()) {
      const before = f.sent.length; f.get(ids[i]).onclick();
      if (action === 'debugLaunch' && next === 'debugAttach') assert.equal(f.sent.length, before);
      else assert.equal(f.sent.at(-1).action, next);
    }
    f.receive({ ...active, stopping: true });
    assert.equal(f.get(ids[index])['data-activity'], 'running');
    f.receive({ ...state, error: 'Start failed' });
    assert.deepEqual(ids.map(id => f.get(id)['data-activity']), ['idle', 'idle', 'idle']);
    f.receive(state); assert.equal(f.get('build-stop').disabled, true);
    f.receive({ ...active, running: true, targetInstallable: false });
    assert.deepEqual(ids.map(id => f.get(id).disabled), [true, true, action === 'debugLaunch']);
    f.receive({ ...active, running: true, targetDebuggable: false });
    assert.deepEqual(ids.map(id => f.get(id).disabled), [false, true, true]);
  }
  f.receive({ ...state, busy: true, operationAction: 'refresh' });
  assert.deepEqual(ids.map(id => f.get(id).disabled), [true, true, true]);
  f.receive({ ...state, running: true, activeAction: 'run' });
  assert.deepEqual(ids.map(id => f.get(id).disabled), [true, true, true]);
  assert.deepEqual(ids.map(id => f.get(id)['data-activity']), ['idle', 'idle', 'idle']);
  f.receive({ ...state, running: true, busy: true, toolbarAction: 'debugAttach', operationAction: 'build' });
  assert.deepEqual(ids.map(id => f.get(id).disabled), [true, true, true]);
  assert.equal(f.get('build-debug-attach')['data-activity'], 'running');
  f.receive(state); f.receive({ type: 'devices', serial: '' });
  assert.deepEqual(ids.map(id => f.get(id).disabled), [true, true, true]);
  assert.match(css, /build-debug-controls>#build-stop\{color:var\(--vscode-testing-iconFailed/);
  assert.match(css, /data-activity="loading"/); assert.match(css, /data-activity="running"/);
  assert.doesNotMatch(css, /build-debug-controls>button\.active/);
});

/** 功能点：停止中的强制重置入口；受影响对象：共享构建栏；复现路径：Starting 转为清理快照并让 Device Tools 失去项目/变体；测试范围：两个视图的重置入口、禁止新启动及重置后的恢复；执行入口：node --test tests/build-panel-ui.test.js；预期结果：暂停可发送强制重置，其他动作只在面板恢复后重新启用；判据：按钮、标签和消息断言全部通过。 */
test('stopping state keeps only stop available without restoring running status', () => {
  for (const logcat of [false, true]) {
    const f = fixture(true, logcat);
    f.receive({ type: 'buildState', activeAction: logcat ? undefined : 'debugLaunch', busy: false, running: false, stopping: true, projects: [], targets: [], targetVariant: 'Debug', targetDebuggable: true, status: 'Stopping; resources are being released' });
    assert.equal(f.get('build-run').disabled, !logcat);
    assert.equal(f.get('build-run')['aria-label'], logcat ? 'Force reset controls' : 'Run app');
    assert.equal(f.get('build-run-icon').className, logcat ? 'codicon codicon-debug-pause' : 'codicon codicon-play');
    if (logcat) {
      assert.equal(f.get('build-run-mode').disabled, true);
      f.get('build-run').onclick(); f.get('build-run').onclick();
    } else {
      for (const id of ['build-run', 'build-debug-launch', 'build-debug-attach']) assert.equal(f.get(id).disabled, true, id);
      assert.equal(f.get('build-stop').disabled, false);
      f.get('build-stop').onclick();
    }
    assert.equal(f.sent.at(-1).action, 'stop');
    assert.equal(f.sent.at(-1).value, 'force');
    f.receive({ type: 'devices', serial: 'phone' });
    f.receive({ type: 'buildState', projects: [{ id: 'root' }], project: 'root', targets: [{ id: 'debug' }], target: 'debug', targetDebuggable: true, targetInstallable: true, stopping: false });
    assert.equal(f.get('build-run').disabled, false);
    if (!logcat) for (const id of ['build-debug-launch', 'build-debug-attach']) assert.equal(f.get(id).disabled, false, id);
  }
});

/**
 * 功能点：缓存变体回显不提前解除正式查询的加载态。
 * 受影响对象：构建面板项目/变体、加载图标及运行调试控件。
 * 复现路径：创建面板，连续投递带明确能力的 busy 缓存，再投递正式完成与失败空态。
 * 测试范围：重复缓存、加载与禁用保持、正式目标替换、查询失败。
 * 执行入口：node --test --test-name-pattern="cached variants" tests/build-panel-ui.test.js。
 * 预期结果：只有正式结果解除 loading，项目/变体回显和运行调试状态保持正确。
 * 判据：目标值、loading、选择器禁用和错误文本断言全部通过。
 */
test('build panel displays cached variants without ending the real refresh loading state', () => {
  const f = fixture();
  const cached = { type: 'buildState', projects: [{ id: 'root', label: 'Cached project' }], project: 'root',
    targets: [{ id: ':app:DemoDebug', label: 'app | DemoDebug', kind: 'application', buildable: true, debuggable: true, installable: true }], target: ':app:DemoDebug', targetBuildable: true, targetDebuggable: true, targetInstallable: true, busy: true, status: 'Discovering Gradle tasks' };
  for (let i = 0; i < 2; i++) {
    f.receive(cached);
    assert.equal(f.get('build-project').options[0].textContent, 'Cached project');
    assert.equal(f.get('build-target').value, ':app:DemoDebug');
    for (const id of ['build-project-loading', 'build-target-loading']) assert.equal(f.get(id).hidden, false);
    for (const id of ['build-project', 'build-target']) assert.equal(f.get(id).disabled, true);
    assert.equal(f.get('build-status').textContent, 'Discovering Gradle tasks');
  }
  f.receive({ ...cached, busy: false, gradleLoading: false, targets: [{ id: ':app:PaidDebug', label: 'app | PaidDebug', kind: 'application', buildable: true, debuggable: true, installable: true }], target: ':app:PaidDebug', status: 'Ready' });
  assert.equal(f.get('build-target').value, ':app:PaidDebug');
  for (const id of ['build-project-loading', 'build-target-loading']) assert.equal(f.get(id).hidden, true);
  assert.equal(f.get('build-run').disabled, true);
  f.receive({ ...cached, busy: false, gradleLoading: false, targets: [], target: '', status: 'Failed', error: 'Gradle refresh failed' });
  assert.equal(f.get('build-target-loading').hidden, true);
  assert.equal(f.get('build-status').textContent, 'Gradle refresh failed');
});

/**
 * 功能点：Logcat 只保留共享运行模式与启停，不产生 Device Tools 控件依赖。
 * 受影响对象：共享 build-panel.js、Logcat 运行组及 Device Tools 专用节点。
 * 复现路径：使用 Logcat 夹具，投递显式目标能力，依次模拟设备、忙碌、运行、错误及空态。
 * 测试范围：单次同步、模式回显、能力禁用、运行停止消息、失败恢复及缺失节点。
 * 执行入口：node --test --test-name-pattern="Logcat build panel shares" tests/build-panel-ui.test.js。
 * 预期结果：Logcat 无搜索和能力按钮，运行组按宿主状态正确启停。
 * 判据：消息、图标和 disabled 全部符合预期，专属控件没有动作绑定。
 */
test('Logcat build panel shares controls without Device Tools-only nodes', () => {
  const f = fixture(true, true), get = f.get;
  assert.deepEqual(f.sent.map(m => m.action), ['sync']);
  const state = { type: 'buildState', projects: [{ id: 'root', label: '<Root>' }], project: 'root', targets: [{ id: ':app:Debug', label: 'app | Debug', kind: 'application', buildable: true, debuggable: true, installable: true }], target: ':app:Debug', targetBuildable: true, targetDebuggable: true, targetInstallable: true, runMode: 'debug-0', runModes: [{ id: 'run', label: 'app | Debug', action: 'run' }, { id: 'debug-0', label: 'Native', action: 'debug' }], busy: false, running: false, status: 'Ready' };
  f.receive(state);
  assert.equal(get('build-run-mode').value, 'debug-0');
  assert.equal(get('build-run').disabled, true);
  f.receive({ type: 'devices', serial: 'phone' });
  assert.equal(get('build-run').disabled, false);
  assert.equal(get('build-run-icon').className, 'codicon codicon-debug-alt');
  get('build-run').onclick(); assert.equal(f.sent.at(-1).action, 'run');
  for (const phase of [{ busy: true }, { running: true }]) {
    f.receive({ ...state, ...phase });
    assert.equal(get('build-run-mode').disabled, true);
    assert.equal(get('build-run-icon').className, 'codicon codicon-debug-pause');
    get('build-run').onclick(); assert.equal(f.sent.at(-1).action, 'stop');
  }
  f.receive({ ...state, targetDebuggable: false });
  assert.equal(get('build-run').disabled, true);
  f.receive({ ...state, runMode: 'run', targetDebuggable: false });
  assert.equal(get('build-run').disabled, false);
  f.receive({ ...state, targetDebuggable: false, activeAction: 'run', running: true });
  assert.equal(get('build-run').disabled, false);
  f.receive({ ...state, status: 'Stopped', error: 'Gradle failed' });
  assert.equal(get('build-run-mode')?.disabled ?? false, false);
  assert.equal(get('build-run-icon').className, 'codicon codicon-debug-alt');
  f.receive({ type: 'buildState', targets: [], projects: [], busy: false });
  assert.equal(get('build-run').disabled, true);
  for (const id of ['build-project', 'build-target', 'build-status', 'build-build', 'build-install']) assert.equal(get(id).onclick, undefined);
});

// npm test：真实Logcat桥接带当前设备，异步错误交宿主；重建视图仍由脚本主动sync。
test('Logcat build bridge forwards current serial and exposes failures', async () => {
  const module = { exports: {} }, calls = [], errors = [];
  const vscode = { Uri: { file: p => p, joinPath: (...p) => p.join('/') }, window: { showErrorMessage: e => errors.push(e) } };
  const source = fs.readFileSync(path.join(__dirname, '../src/logcat.ts'), 'utf8');
  const deps = { vscode, './sdk': {}, './deviceExplorerProcesses': {}, './logcatParser': {} };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, require: id => Object.hasOwn(deps, id) ? deps[id] : require(id) });
  const provider = new module.exports.LogcatView('', undefined, async (message, serial) => { calls.push([message.action, serial]); if (message.action === 'run') throw new Error('build failed'); });
  provider.serial = 'phone';
  for (let repeat = 0; repeat < 2; repeat++) {
    let receive;
    const messages = [], webview = { cspSource: 'test:', asWebviewUri: p => p, postMessage: m => messages.push(m), onDidReceiveMessage: fn => { receive = fn; } };
    provider.resolveWebviewView({ webview, onDidDispose() {}, onDidChangeVisibility() {} });
    for (const action of ['sync', 'project', 'target', 'runMode', 'stop']) { await receive({ type: 'buildPanel', action }); assert.deepEqual(calls.at(-1), [action, 'phone']); }
    await receive({ type: 'buildPanel', action: 'run' }); assert.match(errors.at(-1), /build failed/);
    provider.publishBuildState({ type: 'buildState', runMode: 'debug-0', running: true });
    assert.equal(messages.at(-1).running, true);
    for (const id of ['build-run-mode', 'build-run']) assert.ok(webview.html.includes('id="' + id + '"'));
    for (const id of ['build-project', 'build-target', 'build-build', 'build-install', 'build-refresh', 'build-output', 'build-status', 'build-root-count', 'build-progress']) assert.equal(webview.html.includes('id="' + id + '"'), false, id);
    assert.ok(webview.html.indexOf('id="dev"') < webview.html.indexOf('id="logcat-build"'));
    assert.ok(webview.html.indexOf('id="logcat-build"') < webview.html.indexOf('id="fmt"'));
    assert.ok(webview.html.indexOf('build-panel.js') < webview.html.indexOf("logcat/main.js"));
  }
});

/**
 * 功能点：生产构建栏模板和宿主桥接保持唯一动作与布局顺序。
 * 受影响对象：RunningDeviceView、构建栏模板、图标、宿主快照及设备序列号传递。
 * 复现路径：转译生产视图，在隔离 VS Code API 下注册页面，发送安装和配对消息并发布快照。
 * 测试范围：桥接参数、Project 位于 Variant 正上方且同属构建卡片、两者同款按钮结构，以及页面内 Build/Install/Refresh/Logcat/Output 全部缺失。
 * 执行入口：node --test --test-name-pattern="bridge routes selected serial" tests/build-panel-ui.test.js。
 * 预期结果：项目和变体选择器共享同款弹窗按钮风格，页面仅保留运行调试与设备视图控件，桥接保持当前设备。
 * 判据：真实模板顺序、父容器、按钮结构、资源、CSS 和桥接消息全部匹配。
 */
test('build panel bridge routes selected serial and publishes snapshots', async () => {
  const module = { exports: {} }, calls = [];
  const vscode = { Uri: { file: p => p, joinPath: (...p) => p.join('/') }, commands: { executeCommand: (...args) => { calls.push(args); } } };
  const deps = { vscode, './sdk': {}, './emulatorGrpc': {}, './scrcpy': {}, './skin': {} };
  const source = fs.readFileSync(path.join(__dirname, '../src/runningDevices.ts'), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, process, Buffer, require: id => Object.hasOwn(deps, id) ? deps[id] : require(id) });
  const view = new module.exports.RunningDeviceView('', async (m, serial) => { calls.push([m.action, serial]); });
  let receive;
  const webview = { cspSource: 'test:', asWebviewUri: p => p, postMessage: m => calls.push(m), onDidReceiveMessage: fn => { receive = fn; } };
  view.icons = () => ({});
  view.resolveWebviewView({ webview, onDidDispose() {}, onDidChangeVisibility() {} });
  view.serial = 'phone';
  await receive({ type: 'buildPanel', action: 'install' });
  assert.deepEqual(calls.at(-1), ['install', 'phone']);
  await receive({ type: 'pairDevice' });
  assert.equal(calls.at(-1)[0], 'android-ide.pairDevice');
  await receive({ type: 'editGradleConfig', command: 'ignored' });
  assert.deepEqual(calls.at(-1), ['android-ide.gradleSetting']);
  assert.match(webview.html, /<div class="build-status">.*id="build-status"[^>]*>[^<]*<\/span><button id="build-edit-config"[^>]*hidden>edit config<\/button>/);
  view.publishBuildState({ type: 'buildState', status: 'Ready' });
  assert.equal(calls.at(-1).status, 'Ready');
  for (const id of ['build-project', 'build-target', 'build-run', 'build-status', 'build-project-loading', 'build-target-loading', 'build-device-loading']) assert.ok(webview.html.includes('id="' + id + '"'));
  for (const id of ['build-build', 'build-install', 'build-refresh', 'build-logcat', 'build-output']) assert.equal(webview.html.includes('id="' + id + '"'), false, id);
  assert.ok(webview.html.includes('build-panel.js'));
  const tabsStart = webview.html.indexOf('<div id="tabs"');
  const tabsEnd = webview.html.indexOf('</div>\n<section id="device-explorer"', tabsStart);
  assert.ok(tabsStart >= 0 && tabsEnd > tabsStart, '#tabs must close before device-explorer');
  const mirror = webview.html.indexOf('id="build-mirror"');
  assert.ok(mirror >= 0);
  const deviceStart = webview.html.indexOf('<div class="build-device-row">');
  const deviceRow = webview.html.slice(deviceStart, webview.html.indexOf('<div class="build-status"'));
  assert.ok(deviceRow.indexOf('id="tic-d"') < deviceRow.indexOf('id="dev"'));
  assert.ok(deviceRow.indexOf('<selectedcontent></selectedcontent>') < deviceRow.indexOf('id="build-device-loading"'));
  const surfaceStart = webview.html.indexOf('<div class="build-surface">');
  const columnStart = webview.html.indexOf('<div class="build-selection-column">', surfaceStart);
  const projectStart = webview.html.indexOf('<div class="build-project-row">', columnStart);
  const targetStart = webview.html.indexOf('<div class="build-target-row">', projectStart);
  const controlsStart = webview.html.indexOf('<div class="build-debug-controls"', targetStart);
  const statusStart = webview.html.indexOf('<div class="build-status">', deviceStart);
  const surfaceEnd = webview.html.indexOf('</div>\n<section id="device-explorer"', statusStart);
  const projectRow = webview.html.slice(projectStart, targetStart);
  const targetRow = webview.html.slice(targetStart, deviceStart);
  const execution = webview.html.slice(controlsStart, deviceStart);
  assert.ok(surfaceStart < columnStart && columnStart < projectStart && projectStart < targetStart && targetStart < controlsStart && controlsStart < deviceStart && deviceStart < statusStart && statusStart < surfaceEnd);
  assert.ok(projectRow.includes('class="build-project-control"'));
  assert.ok(projectRow.indexOf('<selectedcontent></selectedcontent>') < projectRow.indexOf('id="build-project-loading"'));
  assert.ok(targetRow.indexOf('<selectedcontent></selectedcontent>') < targetRow.indexOf('id="build-target-loading"'));
  assert.ok(deviceRow.indexOf('id="build-target"') === -1);
  assert.ok(webview.html.slice(deviceStart, statusStart).includes('id="dev"'));
  assert.equal((projectRow.match(/<button type="button">/g) || []).length, 1);
  assert.equal((targetRow.match(/<button type="button">/g) || []).length, 1);
  assert.match(css, /\.build-project-row,\.build-target-row\{[^}]*height:29px[^}]*border:1px solid/);
  assert.match(css, /\.build-target-line\{[^}]*grid-template-columns:minmax\(0,1fr\) 104px/);
  assert.match(css, /\.build-device-row\{[^}]*grid-template-columns:minmax\(0,1fr\) 82px/);
  assert.match(css, /#build-project::picker\(select\)\{position-anchor:--project-row;width:anchor-size\(width\)/);
  assert.match(css, /#build-target::picker\(select\)\{position-anchor:--variant-row;width:anchor-size\(width\)/);
  assert.match(css, /#tab\{[^}]*height:29px[^}]*border:1px solid var\(--vscode-dropdown-border[^}]*border-radius:4px/);
  assert.match(css, /#dev::picker\(select\)\{position-anchor:--device-row;width:anchor-size\(width\)/);
  assert.ok(targetRow.indexOf('id="build-target"') < targetRow.indexOf('id="build-run"'));
  assert.ok(targetRow.indexOf('id="build-stop"') < deviceRow.indexOf('id="dev"'));
  assert.ok(deviceRow.indexOf('id="dev"') < deviceRow.indexOf('id="build-mirror"'));
  for (const id of ['build-mirror', 'build-explorer', 'build-processes']) assert.equal(deviceRow.split('id="' + id + '"').length, 2);
  assert.equal(webview.html.includes('id="build-wifi"'), false);
  assert.equal(js.includes("get('build-wifi')"), false);
  assert.ok(css.includes('body.mirror-hidden #wrap'));
  assert.ok(css.includes('grid-template-columns:repeat(3,minmax(0,1fr))'));
  assert.ok(targetRow.includes('id="build-target"'));
  assert.doesNotMatch(targetRow, /id="build-(target-build|debug-mode)"/);
  assert.deepEqual([...execution.matchAll(/<button id="([^"]+)"/g)].map(match => match[1]), ['build-run', 'build-debug-launch', 'build-debug-attach', 'build-stop']);
  assert.ok(execution.includes('id="build-debug-launch-icon" class="codicon codicon-debug"'));
  assert.ok(execution.includes('id="build-debug-attach-image" class="build-debug-attach-image"'));
  const attachSvg = fs.readFileSync(path.join(__dirname, '../media/icons/debug-attach.svg'), 'utf8');
  assert.match(attachSvg, /viewBox="4 3 32 32"/);
  assert.match(attachSvg, /fill="currentColor"/);
  assert.match(attachSvg, /<path fill-opacity=/);
  assert.doesNotMatch(attachSvg, /<image|base64|<rect/);
  assert.deepEqual([...deviceRow.matchAll(/<button id="([^"]+)"/g)].map(match => match[1]), ['build-mirror', 'build-explorer', 'build-processes']);
  assert.equal(webview.html.includes('build-profiler'), false);
  assert.ok(webview.html.includes('class="build-view-separator"'));
  assert.ok(webview.html.includes('class="build-view-modes"'));
  assert.ok(webview.html.includes('id="build-explorer"'));
  assert.ok(webview.html.indexOf('build-panel.css') > webview.html.indexOf('</style>'));
  assert.match(css, /#tabs\{[^}]*padding:0 8px 8px/);
  assert.match(css, /\.build-surface\{[^}]*padding:10px 6px/);
  assert.ok(css.includes('min-width:0'));
});
// 功能点：构建栏与当前扩展异步激活入口的接线。
// 受影响对象：extension.activate/deactivate、构建控制器、Device Tools/Logcat动作与调试注册。
// 复现路径：使用当前导入路径的受控依赖，等待ADB初始化与activate完成，再投递两侧选择/运行/停止并等待停用。
// 测试范围：固定依赖注入、初始化顺序、双向动作快照、延迟包信息、错误传播及异步释放；不启动真实ADB。
// 执行入口：node --test --test-name-pattern="build panel integration" tests/build-panel-ui.test.js。
// 预期结果：两侧动作共用控制器，初始化和停用顺序准确，未知依赖不会加载真实模块。
// 判据：所有消息、参数、次数和Promise状态断言通过。
// 功能：执行真实异步扩展生命周期并检查共享面板接线。
// 输入：受控宿主、构建和ADB依赖；输出接线和清理顺序断言；验证：上述执行入口。
test('build panel integration owns controller and connects both directions', async () => {
  const calls = [], commandNames = [], module = { exports: {} }, subscriptions = [];
  class FixtureJdkError extends Error {}
  class FixtureCancelled extends Error {}
  let running, build, logcat, finishDisposal;
  class Running { constructor(ext, action) { running = this; this.action = action; } publishBuildState(m) { calls.push(m); } }
  // 模拟当前 Gradle 包信息和无项目根；调试读取保持延迟，本机事件不访问真实设置；本用例断言调用时序，文件分流由 mirror-configuration.test.js 覆盖。
  class Build {
    constructor(post, ext, cache) { build = this; this.post = post; this.cache = cache; }
    async initialize() { calls.push(['initialize']); }
    async handle(m, serial) { calls.push([m.action, serial]); if (this.actionError) throw this.actionError; }
    // 功能：提供尚未选择项目时的根；输入无；输出 undefined，不读取宿主配置；验证：本用例激活接线。
    currentProjectRoot() { return undefined; }
    // 功能：隔离未投递的文件事件；输入项目根；输出无副作用；验证：事件和错误分流由 mirror-configuration.test.js 覆盖。
    onProjectLocalConfigChanged() {}
    currentApplicationId() { return this.applicationId; }
    currentNativeDebugMetadata(workspaceRoot) { calls.push(['selected-package', workspaceRoot]); if (this.metadataError) throw this.metadataError; return this.applicationId ? { packageName: this.applicationId } : undefined; }
    dispose() {}
  }
  const jvmRegistrations = [], debuggingContexts = [], packageResolvers = [];
  const extensionContext = { extensionPath: 'extension-root', subscriptions, workspaceState: { get() {}, async update() {} } };
  // 返回可控释放结果；停用必须调用返回对象并等待其完成，不启动调试引擎。
  const debugging = { dispose() { calls.push(['dispose-debugging', this]); return new Promise(resolve => { finishDisposal = resolve; }); } };
  const vscode = { workspace: { getConfiguration: () => ({ get: (key, fallback) => fallback, inspect: () => undefined }), onDidChangeConfiguration: () => ({ dispose() {} }) }, commands: { registerCommand(name) { commandNames.push(name); } }, window: { registerWebviewViewProvider() {} } };
  Object.assign(vscode.workspace, { findFiles: async () => [], onDidCreateFiles: () => ({ dispose() {} }), onDidDeleteFiles: () => ({ dispose() {} }), onDidRenameFiles: () => ({ dispose() {} }), onDidChangeWorkspaceFolders: () => ({ dispose() {} }) });
  // 功能：隔离本机配置 watcher；输入精确文件 glob；输出可释放的三个订阅；验证：真实激活和资源接线用例，不读取宿主配置。
  vscode.workspace.createFileSystemWatcher = pattern => {
    assert.equal(pattern, '**/.vscode/android-ide.local.json');
    return { onDidCreate: () => ({ dispose() {} }), onDidChange: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }), dispose() {} };
  };
  vscode.commands.executeCommand = async () => {};
  const deps = { 'node:path': path, './androidSdkSetting': { async selectAndroidSdkRoot() {} }, './deviceExplorer': { DeviceExplorerController: class { async setContext() {} async handle() {} async dispose() {} } }, vscode, './android-compiler/androidBuild': { AndroidBuildController: Build, Cancelled: FixtureCancelled }, './runningDevices': { RunningDeviceView: Running }, './deviceManager': { registerDeviceManager() {} }, './logcat': { LogcatView: class { constructor(ext, selection, action) { logcat = this; this.action = action; } publishBuildState(message) { this.message = message; } } }, './extendedControls': {}, './android-debugger/debugging': { registerAndroidDebugging: (context, selectedPackage) => { debuggingContexts.push(context); packageResolvers.push(selectedPackage); return debugging; } }, './android-debugger/jvm-debugger/adapter': { registerJvmDebugger: context => { jvmRegistrations.push(context); } }, './android-compiler/gradleJavaHome': { ensureGradleJavaHome: async () => {}, selectGradleJavaHome: async () => {}, GradleJdkError: FixtureJdkError }, './adb-server/adb-server': { ensureAdbServer: async () => {}, stopAdbServer: async () => {} } };
  const source = fs.readFileSync(path.join(__dirname, '../src/extension.ts'), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, require: id => id === './runtimeContext' ? require('./runtime-context-loader.cjs')() : deps[id] });
  await module.exports.activate(extensionContext);
  assert.ok(subscriptions.includes(build));
  assert.equal(build.cache, extensionContext.workspaceState);
  assert.deepEqual(calls.filter(call => call[0] === 'initialize'), [['initialize']]);
  assert.equal(commandNames.includes('android-ide.openProfiler'), false);
  assert.ok(commandNames.includes('android-ide.showLogcat'));

  // 扩展只调用两个注册边界；公开配置与引擎工厂由调试模块自行管理。
  assert.deepEqual(debuggingContexts, [extensionContext]);
  assert.deepEqual(jvmRegistrations, [extensionContext]);
  assert.equal(packageResolvers.length, 1);
  assert.equal(typeof packageResolvers[0], 'function');
  assert.equal(calls.some(call => call[0] === 'selected-package'), false);
  build.applicationId = 'com.selected.gradle';
  assert.deepEqual(packageResolvers[0]({ uri: { fsPath: 'workspace-root' } }), { packageName: 'com.selected.gradle' });
  assert.deepEqual(calls.at(-1), ['selected-package', 'workspace-root']);
  build.applicationId = 'com.other.gradle';
  assert.deepEqual(packageResolvers[0]({ uri: { fsPath: 'other-root' } }), { packageName: 'com.other.gradle' });
  assert.deepEqual(calls.at(-1), ['selected-package', 'other-root']);
  const reads = calls.filter(call => call[0] === 'selected-package').length;
  assert.equal(packageResolvers[0](undefined), undefined);
  assert.equal(calls.filter(call => call[0] === 'selected-package').length, reads);
  build.applicationId = undefined;
  assert.equal(packageResolvers[0]({ uri: { fsPath: 'workspace-root' } }), undefined);
  build.metadataError = new Error('metadata unavailable');
  assert.throws(() => packageResolvers[0]({ uri: { fsPath: 'workspace-root' } }), error => error === build.metadataError);
  await running.action({ action: 'build' }, 'phone');
  assert.deepEqual(calls.at(-1), ['build', 'phone']);
  for (const side of [running, logcat]) {
    for (const [action, value] of [['target', ':app:Release'], ['runMode', 'debug-2'], ['run', 'debug-2'], ['stop', undefined], ['sync', undefined]]) {
      await side.action({ type: 'buildPanel', action, value }, 'phone');
      assert.deepEqual(calls.at(-1), [action, 'phone']);
      build.post({ type: 'buildState', target: ':app:Release', runMode: 'debug-2', busy: action === 'run', running: action === 'run', status: action });
      assert.equal(calls.at(-1).status, action);
      assert.equal(logcat.message, calls.at(-1));
    }
  }
  // 已记录的 JDK 失败不再走通用错误回包，否则会盖掉状态行按钮；普通错误仍向视图拒绝。
  build.actionError = new FixtureJdkError('Invalid JDK');
  await running.action({ type: 'buildPanel', action: 'refresh' });
  await logcat.action({ type: 'buildPanel', action: 'refresh' });
  build.actionError = new FixtureCancelled('Operation cancelled');
  for (const side of [running, logcat]) await side.action({ type: 'buildPanel', action: 'run' }, 'phone');
  const ordinary = new Error('Operation cancelled');
  build.actionError = ordinary;
  await assert.rejects(running.action({ type: 'buildPanel', action: 'refresh' }), error => error === ordinary);
  let deactivated = false;
  const closing = module.exports.deactivate().then(() => { deactivated = true; });
  assert.deepEqual(calls.at(-1), ['dispose-debugging', debugging]);
  await Promise.resolve();
  assert.equal(deactivated, false);
  finishDisposal();
  await closing;
  assert.equal(deactivated, true);
  await module.exports.deactivate();
  assert.equal(calls.filter(call => call[0] === 'dispose-debugging').length, 1);
});
// npm test：脚本尚未收到宿主消息时使用页面初始配置，隐藏状态不会在初始化期间错误显示选中。
test('build panel initial mirror state reflects restored markup before messages', () => {
  const f = fixture(false);
  assert.equal(f.get('build-mirror')['aria-pressed'], 'false');
  assert.equal(f.get('build-mirror').title, 'Show mirroring');
  assert.equal(f.sent.at(-1).type, 'getMirrorVisibility');
  f.receive({ type: 'mirrorVisibility', visible: true });
  assert.equal(f.get('build-mirror')['aria-pressed'], 'true');
});
