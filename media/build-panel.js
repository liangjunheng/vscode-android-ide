// 功能：初始化两侧共用构建控件，仅在 Device Tools 的变体原生弹窗内插入搜索。
// 输入：宿主消息出口 send；前置条件是当前面板 DOM 已加载。
// 输出：绑定状态同步与用户动作，搜索仅过滤显示，不改变选择或发送宿主动作。
// 验证：node --test tests/build-panel-ui.test.js；LOGCAT_BROWSER=1 node --test tests/logcat-browser.test.js（variants search 与 run mode 场景）。
function initBuildPanel(send) {
  const get = (id) => document.getElementById(id);
  const project = get('build-project'), target = get('build-target');
  const status = get('build-status'), editConfig = get('build-edit-config'), run = get('build-run'), runMode = get('build-run-mode');
  const debugLaunch = get('build-debug-launch'), debugAttach = get('build-debug-attach'), stop = get('build-stop'), cleanProject = get('build-clean-project');
  const deviceTools = !!get('build-mirror');
  const capabilities = [
    { key: 'debuggable', label: 'Debuggable', icon: 'debug' },
    { key: 'installable', label: 'Installable', icon: 'cloud-download' },
    { key: 'buildable', label: 'Buildable', icon: 'tools' },
  ];
  const variantMetadata = new WeakMap();
  let state = { busy: false, deviceLoading: true, targets: [], runModes: [] }, serial = '';
  let viewMode = document.body.dataset.deviceViewMode || (document.body.dataset.mirrorVisible === 'false' ? 'hidden' : 'mirror');

  // 功能：为原生变体 select 一次性创建搜索、能力筛选与空结果提示，并管理键盘和开合。
  // 输入：Device Tools 的 select；前置条件是按钮已存在、内核支持项目使用的 base-select。
  // 输出：返回更新和关闭接口；保留全部 option 与选值，不发送 target 消息。
  // 验证：tests/build-panel-ui.test.js 覆盖 label/id、空白、无结果及消息；tests/logcat-browser.test.js 覆盖真实开合、焦点、输入法、键盘和主题。
  function initVariantSearch(select) {
    const box = document.createElement('div');
    box.setAttribute('data-variant-search', '');
    const input = document.createElement('input');
    input.id = 'build-target-search';
    input.type = 'search';
    input.placeholder = 'Search variants';
    input.setAttribute('aria-label', 'Search variants');
    input.autocomplete = 'off';
    input.spellcheck = false;
    const empty = document.createElement('div');
    empty.id = 'build-target-search-empty';
    empty.textContent = 'No matching variants';
    empty.setAttribute('role', 'status');
    empty.hidden = true;
    box.appendChild(input);
    const filters = document.createElement('span');
    filters.className = 'variant-capability-filters';
    filters.setAttribute('role', 'group');
    filters.setAttribute('aria-label', 'Filter variant capabilities');
    const enabled = new Set();
    const filterButtons = new Map();
    for (const capability of capabilities) {
      const button = document.createElement('button');
      button.id = 'build-target-filter-' + capability.key;
      button.type = 'button';
      button.title = 'Filter ' + capability.key;
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-pressed', 'false');
      const icon = document.createElement('i');
      icon.className = 'codicon codicon-' + capability.icon;
      icon.setAttribute('aria-hidden', 'true');
      button.appendChild(icon);
      // 功能：切换单项能力筛选，与其他能力及关键词取交集，不提交变体。
      // 输入：当前按钮的 click 或 Space/Enter；前置条件是搜索节点已创建。
      // 输出：更新能力集合、aria-pressed 和选项可见性，保持选择与 picker。
      // 验证：tests/build-panel-ui.test.js、tests/logcat-browser.test.js：能力组合、键盘单次切换及零 target 消息。
      function toggleCapability() {
        if (enabled.has(capability.key)) enabled.delete(capability.key);
        else enabled.add(capability.key);
        button.setAttribute('aria-pressed', String(enabled.has(capability.key)));
        filter();
      }
      // 功能：隔离筛选按钮点击，阻止原生 picker 把按钮点击解释为选项选择。
      // 输入：筛选按钮 click，包括辅助技术触发的点击。
      // 输出：阻止默认选择与冒泡，切换一次筛选，不发送宿主消息。
      // 验证：tests/build-panel-ui.test.js、tests/logcat-browser.test.js：鼠标点击、当前项隐藏和 picker 保持打开。
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleCapability();
      });
      // 功能：隔离筛选键盘，保留 Tab 导航并支持 Escape 关闭。
      // 输入：筛选按钮 keydown；组合输入不触发能力切换。
      // 输出：Space/Enter 阻止原生选择且切换一次，Escape 关闭并归还焦点。
      // 验证：tests/build-panel-ui.test.js、tests/logcat-browser.test.js：Tab、Space、Enter、Escape 和零 target 消息。
      button.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.isComposing) return;
        if (event.key === 'Escape') { event.preventDefault(); close(true); }
        else if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault();
          if (!event.repeat) toggleCapability();
        }
      });
      // 功能：隔离按钮按键释放，阻止 Space 默认点击再次切换或落到原生选项。
      // 输入：筛选按钮 keyup；前置条件是 keydown 已处理激活与 Escape。
      // 输出：停止冒泡，Space/Enter 阻止默认行为，其余键保持浏览器导航。
      // 验证：tests/build-panel-ui.test.js、tests/logcat-browser.test.js：完整按下释放仅切换一次，不选择变体。
      button.addEventListener('keyup', (event) => {
        event.stopPropagation();
        if (!event.isComposing && (event.key === ' ' || event.key === 'Enter')) event.preventDefault();
      });
      button.addEventListener('change', stopSearchEvent);
      filterButtons.set(capability.key, button);
      filters.appendChild(button);
    }
    box.appendChild(filters);
    select.insertBefore(box, select.querySelector('button').nextSibling);
    select.insertBefore(empty, box.nextSibling);
    let projectId;

    // 功能：以当前输入过滤完整的变体选项，保持原始顺序、节点及选择。
    // 输入：搜索输入值、启用的能力集合和选项元数据；仅 label/id 匹配关键词，能力严格按 true 取交集。
    // 输出：仅更新 option.hidden 与非 option 空结果提示，不改变 select.value 或发送 target。
    // 验证：tests/build-panel-ui.test.js；tests/logcat-browser.test.js：label/id、大小写、空白、特殊字符、无结果及当前项被隐藏。
    function filter() {
      const query = input.value.trim().toLowerCase();
      let visible = false;
      for (const option of select.options) {
        const metadata = variantMetadata.get(option);
        const matchesQuery = !query || (metadata ? metadata.label : option.textContent).toLowerCase().includes(query) || option.value.toLowerCase().includes(query);
        const matchesCapabilities = Array.from(enabled).every(key => metadata && metadata[key] === true);
        option.hidden = !matchesQuery || !matchesCapabilities;
        if (!option.hidden && !option.disabled && option.value) visible = true;
      }
      empty.hidden = (!query && !enabled.size) || visible;
    }

    // 功能：清空关键词及能力筛选并恢复完整列表，不改变选值。
    // 输入：当前搜索节点、能力按钮与选项；前置条件是搜索已初始化。
    // 输出：清空 input.value、能力集合和 aria-pressed，隐藏空结果提示并取消过滤。
    // 验证：tests/build-panel-ui.test.js；tests/logcat-browser.test.js：首次打开、重开、外点关闭、项目切换和禁用。
    function reset() {
      input.value = '';
      enabled.clear();
      for (const button of filterButtons.values()) button.setAttribute('aria-pressed', 'false');
      filter();
    }

    // 功能：关闭原生 picker 并清查询，按用户键盘操作要求归还焦点。
    // 输入：是否返回 select 焦点；前置条件是 select 仍挂载在原父节点。
    // 输出：仅在展开时原位重新插入同一 select；节点、选值与监听器不变，不派发选择事件。
    // 验证：tests/logcat-browser.test.js：Edge 原位重插关闭接口、Escape 一次关闭、项目切换及禁用不发 target。
    function close(returnFocus = false) {
      if (select.matches(':open')) select.parentNode.insertBefore(select, select.nextSibling);
      reset();
      if (returnFocus && !select.disabled) select.focus();
    }

    // 功能：按宿主项目快照重置搜索，或对同项目更新后的完整列表重新过滤。
    // 输入：宿主 project id；前置条件是本轮 option 更新已完成。
    // 输出：项目改变或 select 禁用时关闭；同项目更新保留输入节点、焦点与查询。
    // 验证：tests/build-panel-ui.test.js；tests/logcat-browser.test.js：同项目连续快照、目标增删、空列表、busy 与 stopping。
    function update(nextProjectId) {
      if (projectId !== nextProjectId || select.disabled) close();
      else filter();
      projectId = nextProjectId;
    }

    // 功能：响应原生 picker 的开合 CSS 状态通知；不处理后代元素的动画。
    // 输入：select 的零时长 animationstart；前置条件是 :open 样式已生效。
    // 输出：开合均清查询，打开时焦点进入搜索；不使用延时或轮询。
    // 验证：tests/logcat-browser.test.js：鼠标及键盘打开、外点关闭与重开；Edge 158 不派发 select toggle，使用原生 :open 动画通知。
    function pickerStateChanged(event) {
      if (event.target !== select || !['variant-search-open', 'variant-search-closed'].includes(event.animationName)) return;
      reset();
      if (select.matches(':open') && !select.disabled) input.focus();
    }

    // 功能：隔离搜索输入内部事件，避免文本编辑被原生 select 当作选择操作。
    // 输入：搜索框 click/change 事件；前置条件是事件来自搜索节点。
    // 输出：停止冒泡，保留输入、清除按钮、文本选择及输入法的默认行为。
    // 验证：tests/build-panel-ui.test.js；tests/logcat-browser.test.js：点击、清除、Enter change 不发送 target。
    function stopSearchEvent(event) { event.stopPropagation(); }

    // 功能：隔离搜索键盘，支持上下键进入可见选项及 Escape 关闭而不提交。
    // 输入：搜索框 keydown；输入法组合期间保留浏览器默认编辑。
    // 输出：方向键聚焦首个或末个可见可用选项；Enter 不提交；option 后续 Enter 仍由原生 select 提交一次。
    // 验证：tests/logcat-browser.test.js：Space、输入法、ArrowDown/ArrowUp、Enter、无结果和 Escape 返回焦点。
    function searchKeydown(event) {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === 'Escape') { event.preventDefault(); close(true); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const visible = Array.from(select.options).filter(option => !option.hidden && !option.disabled && option.value);
        const option = event.key === 'ArrowDown' ? visible[0] : visible[visible.length - 1];
        if (option) option.focus();
      } else if (event.key === 'Enter') event.preventDefault();
    }

    // 功能：处理选项焦点下的 Escape，阻止关闭操作提交当前或高亮选项。
    // 输入：select 冒泡的 keydown；搜索框键盘已在自身隔离。
    // 输出：Escape 关闭 picker、清查询并归还 select 焦点，其余键保持原生行为。
    // 验证：tests/logcat-browser.test.js：方向键进入选项后 Escape 与 Enter 选择消息的区别。
    function selectKeydown(event) {
      if (event.key === 'Escape' && !event.isComposing && select.matches(':open')) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    }

    input.addEventListener('input', filter);
    input.addEventListener('click', stopSearchEvent);
    input.addEventListener('change', stopSearchEvent);
    input.addEventListener('keydown', searchKeydown);
    select.addEventListener('keydown', selectKeydown);
    select.addEventListener('animationstart', pickerStateChanged);
    return { update, close };
  }
  const variantSearch = deviceTools ? initVariantSearch(target) : null;

  // 功能：刷新宿主下拉选项，变体只移除旧 option，保持搜索输入节点及焦点。
  // 输入：select、宿主 id/label 列表、选择值和空态文字；文本均以 textContent 写入。
  // 输出：替换选项并回显宿主选择；变体能力图标携带固定列标识，与搜索区对应按钮中心对齐；搜索与提示不重建，其余下拉保留原按钮。
  // 验证：tests/build-panel-ui.test.js；tests/logcat-browser.test.js：转义、空列表、同项目快照输入不中断、三列能力图标对齐及其他下拉回归。
  function options(select, items, value, empty) {
    if (select.querySelector('[data-variant-search]')) {
      for (const option of Array.from(select.options)) option.remove();
    } else select.replaceChildren(select.querySelector('button'));
    if (!items.length) { const option = document.createElement('option'); option.value = ''; option.textContent = empty; select.appendChild(option); }
    for (const item of items) {
      const option = document.createElement('option');
      option.value = item.id;
      if (select === target) {
        const metadata = {
          label: item.label,
          buildable: item.buildable === true,
          installable: item.kind !== 'library' && item.installable === true,
          debuggable: item.kind !== 'library' && item.debuggable === true,
        };
        variantMetadata.set(option, metadata);
        option.setAttribute('role', 'option');
        const label = document.createElement('span');
        label.className = 'variant-option-label';
        label.textContent = item.label;
        const badges = document.createElement('span');
        badges.className = 'variant-option-capabilities';
        const supported = [];
        for (const capability of capabilities) {
          if (!metadata[capability.key]) continue;
          supported.push(capability.label);
          const icon = document.createElement('i');
          icon.className = 'codicon codicon-' + capability.icon;
          icon.dataset.capability = capability.key;
          icon.title = capability.label;
          icon.setAttribute('aria-hidden', 'true');
          badges.appendChild(icon);
        }
        option.title = item.label + (supported.length ? ' — ' + supported.join(', ') : '');
        option.setAttribute('aria-label', option.title);
        option.appendChild(label);
        option.appendChild(badges);
      } else option.textContent = item.label;
      select.appendChild(option);
    }
    select.value = value || '';
  }

  // 功能：根据宿主快照更新设备工具栏动作及 Logcat 原有运行控件。
  // 输入：项目/变体真实选择、操作归属、忙碌与清理状态、设备及 AGP 能力；前置条件是共享控件已初始化。
  // 输出：Clean Project 只依赖已选择项目，执行期间与其他操作互斥；运行按钮按原矩阵启用，Logcat 行为不变。
  // 验证：node --test tests/build-panel-ui.test.js；LOGCAT_BROWSER=1 node --test tests/logcat-browser.test.js。
  function render() {
    const stoppable = state.busy || state.running || state.stopping;
    const projectReady = deviceTools && (state.projects || []).some(item => item.id === state.project);
    const selectedMode = runMode ? (state.runModes || []).find(mode => mode.id === (runMode.value || state.runMode)) || { action: 'run' } : { action: 'run' };
    const modeAction = selectedMode.action;
    const activeAction = deviceTools ? state.toolbarAction : (state.activeAction || (stoppable ? 'run' : undefined));
    const activeRun = activeAction === (deviceTools ? 'runApp' : 'run');
    const activeLaunch = activeAction === 'debugLaunch';
    const activeAttach = activeAction === 'debugAttach';
    const debugVariant = state.targetDebuggable === true;
    const selectedRunIsDebug = runMode && modeAction === 'debug';
    const toolbarReady = !deviceTools || (state.projects || []).some(item => item.id === state.project)
      && (state.targets || []).some(item => item.id === state.target);
    if (runMode) runMode.disabled = stoppable;
    if (cleanProject) cleanProject.disabled = !projectReady || !!stoppable;
    const blocked = deviceTools && (!toolbarReady || state.stopping || !serial || (state.running && !activeAction) || (state.busy && (!activeAction || state.operationAction !== activeAction)));
    if (deviceTools) {
      run.disabled = !!(blocked || !state.target || !state.targetInstallable || (state.busy && !activeRun));
      debugLaunch.disabled = !!(blocked || !state.target || !debugVariant || !state.targetInstallable || (state.busy && !activeLaunch));
      debugAttach.disabled = !!(blocked || !state.target || !debugVariant || activeLaunch || (state.busy && !activeAttach));
    } else {
      run.disabled = !!(stoppable ? !activeRun : !serial || !state.target || (selectedRunIsDebug ? !debugVariant : !state.targetInstallable));
    }
    run.title = deviceTools ? (activeRun && stoppable ? 'Run again' : 'Run app') : (activeRun && stoppable ? 'Stop task or app' : 'Build, install and run');
    run.setAttribute('aria-label', !deviceTools && !stoppable ? 'Run app' : run.title);
    run.setAttribute('data-mode', activeRun && stoppable ? (deviceTools ? 'repeat' : 'stop') : 'run');
    get('build-run-icon').className = 'codicon codicon-' + (deviceTools ? 'play' : activeRun && stoppable ? 'debug-pause' : selectedRunIsDebug ? 'debug-alt' : 'play');
    const stopReady = state.stopping || !deviceTools || (projectReady && (state.operationAction === 'cleanProject' || toolbarReady));
    if (stop) {
      stop.disabled = !stoppable || !stopReady;
      stop.classList.toggle('active', stoppable && stopReady);
      stop.title = state.stopping ? 'Force reset controls' : 'Stop';
      stop.setAttribute('aria-label', stop.title);
    }
    if (!deviceTools && state.stopping) {
      run.title = 'Force reset controls';
      run.setAttribute('aria-label', run.title);
    }
    run.classList.toggle('active', activeRun && stoppable);
    if (debugLaunch) { debugLaunch.title = activeLaunch && stoppable ? 'Debug Launch again' : 'Debug Launch'; debugLaunch.setAttribute('aria-label', debugLaunch.title); debugLaunch.setAttribute('data-mode', activeLaunch && stoppable ? 'repeat' : 'debugLaunch'); debugLaunch.classList.toggle('active', activeLaunch && stoppable); }
    if (debugAttach) { debugAttach.title = activeAttach && stoppable ? 'Debug Attach again' : 'Debug Attach'; debugAttach.setAttribute('aria-label', debugAttach.title); debugAttach.setAttribute('data-mode', activeAttach && stoppable ? 'repeat' : 'debugAttach'); debugAttach.classList.toggle('active', activeAttach && stoppable); }
    if (deviceTools) {
      for (const [button, active] of [[run, activeRun], [debugLaunch, activeLaunch], [debugAttach, activeAttach]]) {
        if (!state.stopping || !active) {
          const loading = active && state.busy && state.operationAction === activeAction;
          const failed = state.status === 'Failed' || state.status === 'Cancelled';
          button.setAttribute('data-activity', failed ? 'idle' : loading ? 'loading' : active && state.running ? 'running' : 'idle');
          button.setAttribute('aria-busy', String(!!loading));
        }
      }
      project.disabled = state.busy || state.stopping;
      target.disabled = state.busy || state.stopping || !state.targets.length;
      variantSearch.update(state.project);
      const gradleLoading = state.gradleLoading ?? (state.busy && !state.running);
      get('build-project-loading').hidden = !gradleLoading;
      get('build-target-loading').hidden = !gradleLoading;
      get('build-device-loading').hidden = !state.deviceLoading;
      const mirrorVisible = viewMode === 'mirror';
      get('build-mirror').setAttribute('aria-pressed', String(mirrorVisible));
      get('build-explorer').setAttribute('aria-pressed', String(viewMode === 'explorer'));
      get('build-explorer').title = viewMode === 'explorer' ? 'Hide Device Explorer' : 'Show Device Explorer';
      get('build-explorer').setAttribute('aria-label', get('build-explorer').title);
      get('build-processes').setAttribute('aria-pressed', String(viewMode === 'processes'));
      get('build-processes').title = viewMode === 'processes' ? 'Hide Processes' : 'Show Processes';
      get('build-processes').setAttribute('aria-label', get('build-processes').title);
      get('device-explorer').hidden = viewMode !== 'explorer' && viewMode !== 'processes';
      document.body.dataset.deviceViewMode = viewMode;
      get('build-mirror').title = mirrorVisible ? 'Hide mirroring' : 'Show mirroring';
      get('build-mirror').setAttribute('aria-label', get('build-mirror').title);
      document.body.classList.toggle('mirror-hidden', !mirrorVisible);
      get('build-root-count').textContent = (state.projects || []).length + ' Gradle roots';
      status.textContent = state.error || state.status || 'No Gradle project';
      status.title = status.textContent;
      status.classList.toggle('failed', !!state.error);
      editConfig.hidden = !state.error || state.canEditGradleJavaHome !== true;
      get('build-progress').classList.toggle('codicon-modifier-spin', !!state.busy);
      get('build-progress').classList.toggle('codicon-loading', !!state.busy);
    }
  }

  // 只发送已知动作与宿主返回的选择值，后端再次校验；npm test UI 回归执行每个控件并断言消息。
  function action(name, value) { send({ type: 'buildPanel', action: name, value }); }
  // 功能：路由 Run 点击；输入：已同步禁用态的控件和宿主快照。
  // 输出：设备栏发送 runApp；Logcat 停止时再点击发送强制重置。
  // 验证：tests/build-panel-ui.test.js、tests/logcat-browser.test.js。
  run.onclick = () => {
    if (run.disabled) return;
    if (!deviceTools && state.stopping) action('stop', 'force');
    else action(deviceTools ? 'runApp' : (state.busy || state.running ? 'stop' : runMode ? 'run' : 'runApp'), runMode?.value);
  };
  // 功能：回传 Logcat 选择的运行配置；输入 select 值；输出 runMode 消息；验证：tests/build-panel-ui.test.js。
  if (runMode) runMode.onchange = () => { state.runMode = runMode.value; render(); action('runMode', runMode.value); };
  // 功能：处理设备栏调试与停止点击；输入宿主同步的可用性；输出固定动作；验证：tests/build-panel-ui.test.js、tests/logcat-browser.test.js。
  if (debugLaunch) debugLaunch.onclick = () => { if (!debugLaunch.disabled) action('debugLaunch'); };
  if (debugAttach) debugAttach.onclick = () => { if (!debugAttach.disabled) action('debugAttach'); };
  if (stop) stop.onclick = () => { if (!stop.disabled) action('stop', state.stopping ? 'force' : undefined); };
  // 功能：清理所选 Gradle 根的全部构建输出，不依赖变体或设备。
  // 输入：已同步项目选择且当前无其他操作；输出：固定 cleanProject 消息。
  // 验证：node --test tests/build-panel-ui.test.js。
  if (cleanProject) cleanProject.onclick = () => { if (!cleanProject.disabled) action('cleanProject'); };
  // Device Tools 仅绑定设备视图与构建动作；Logcat 入口由 VS Code 视图标题栏命令提供。
  if (deviceTools) {
    // 功能：在用户切换项目时先关闭旧项目变体搜索，再发送原有项目动作。
    // 输入：项目 select 的 change 事件；前置条件是 Device Tools 已初始化。
    // 输出：清理旧查询并发送一次 project，不额外发送 target。
    // 验证：tests/build-panel-ui.test.js；tests/logcat-browser.test.js：项目变更、异步宿主快照及搜索重置。
    project.onchange = () => { variantSearch.close(); action('project', project.value); };
    // 功能：仅转发变体 select 自身的真实选择变化，隔离搜索框 change。
    // 输入：DOM change 事件；前置条件是 event.target 为 target select。
    // 输出：仅发送一次既有 target 动作，搜索和清查询均不发送。
    // 验证：tests/build-panel-ui.test.js；tests/logcat-browser.test.js：搜索 Enter/失焦无动作、鼠标及原生 option Enter 单次动作。
    target.onchange = (event) => { if (event.target === target) action('target', target.value); };
    // 功能：从状态行打开 JDK 配置；输入宿主已标记的 JDK 失败；输出固定消息，不拼接错误中的命令；验证：tests/build-panel-ui.test.js。
    editConfig.onclick = () => { if (!editConfig.hidden) send({ type: 'editGradleConfig' }); };
    // 设备选择框后的三个按钮共用唯一模式，重复点击选中项隐藏；device-view-mode及build-panel-ui回归断言互斥和消息。
    get('build-mirror').onclick = () => send({ type: 'setDeviceViewMode', mode: viewMode === 'mirror' ? 'hidden' : 'mirror' });
    get('build-explorer').onclick = () => send({ type: 'setDeviceViewMode', mode: viewMode === 'explorer' ? 'hidden' : 'explorer' });
    get('build-processes').onclick = () => send({ type: 'setDeviceViewMode', mode: viewMode === 'processes' ? 'hidden' : 'processes' });
  }
  // 功能：接收宿主快照并刷新完整列表，随后由 render 同步变体搜索生命周期。
  // 输入：宿主 buildState、设备及视图消息；前置条件是控件和搜索已初始化。
  // 输出：保留同项目搜索节点及查询，回显宿主选择，项目变化或禁用时关闭搜索。
  // 验证：tests/build-panel-ui.test.js；tests/logcat-browser.test.js：快照重入、焦点保留、项目切换、空态与 Logcat 回归。
  addEventListener('message', ({ data: message }) => {
    if (message.type === 'buildState') {
      state = { ...message, deviceLoading: message.deviceLoading ?? state.deviceLoading };
      if (deviceTools) {
        options(project, message.projects || [], message.project, 'No Gradle project');
        options(target, message.targets || [], message.target, 'No Android variants');
      }
      if (runMode) {
        options(runMode, message.runModes || [{ id: 'run', label: 'Application', action: 'run' }], message.runMode || runMode.value || 'run', 'No run mode');
        state.runMode = runMode.value;
      }
      render();
    } else if (message.type === 'deviceViewMode') { viewMode = message.mode; render();
    } else if (message.type === 'mirrorVisibility') { viewMode = message.mode || (message.visible ? 'mirror' : 'hidden'); render();
    } else if (message.type === 'devices') { serial = message.serial || ''; state.deviceLoading = false; render(); }
    else if (message.type === 'deviceLoading') { state.deviceLoading = message.loading; render(); }
    else if (message.type === 'error') {
      // 普通设备或宿主错误不得继承先前 Gradle 失败的可编辑标记。
      state = { ...state, error: message.text, canEditGradleJavaHome: false }; render();
    }
  });
  render();
  action('sync');
  // 脚本监听注册后确认持久化状态；npm test UI preference 回归验证请求，避免 ready 回包先到。
  if (deviceTools) send({ type: 'getMirrorVisibility' });
}
