// 功能点：同步 Profiler Home 左侧设备及进程和右侧任务选择。
// 受影响对象：设备目录、任务卡、开始位置、录制状态和结果区域。
// 复现路径：打开 Home，选择设备进程、任务和开始位置，点击 Start 或 Stop。
// 测试范围：首次加载、跨设备切换、空目录、双任务、重复启动和结果显示。
// 执行入口：node --test tests/profiler-ui.test.js。
// 预期结果：只允许当前设备上选定的合格进程启动，录制期间锁定选择。
// 判据：录制参数与当前选择一致，旧目录不能提交，状态与错误可见。
const vscode = acquireVsCodeApi();
const device = document.getElementById('dev');
const deviceSelector = initDeviceSelector(document.getElementById('tab'), message => {
  if (message.type === 'select') loadCatalog(message);
  else vscode.postMessage(message);
});
const processList = document.getElementById('process-list');
const refresh = document.getElementById('refresh');
const origin = document.getElementById('recording-origin');
const start = document.getElementById('start');
const stop = document.getElementById('stop');
const status = document.getElementById('status');
const error = document.getElementById('error');
const result = document.getElementById('result');
const cards = [...document.querySelectorAll('[data-task]')];
const resultDataFields = ['samples', 'lostSamples'];
const profilerHeader = document.querySelector('.profiler-header');
const profilerHome = document.querySelector('.profiler-home');
let resultPage;

/** 功能：在 Home 结果区域挂载独立 CPU 结果页；输入官方 result JSON；输出可返回 Home 的页面句柄；验证：profiler-result.test.js 与 profiler-ui.test.js。 */
function showResultPage(value) {
  resultPage?.destroy();
  resultPage = window.ProfilerResult.mount(result, value, () => {
    resultPage = undefined;
    result.hidden = true;
    result.replaceChildren();
    profilerHome.hidden = false;
    profilerHeader.hidden = false;
  }, nodeId => {
    vscode.postMessage({ type: 'profilerJumpToSource', nodeId });
  });
  profilerHome.hidden = true;
  profilerHeader.hidden = true;
  result.hidden = false;
}
let task = cards[0].dataset.task;
let selected;
let loading = false;
let phase = 'idle';

// 功能：计算当前任务能否用该进程启动；输入当前选择；输出布尔值；验证：Home 双任务测试。
function canStart() {
  if (loading || phase !== 'idle' || origin.value !== 'running' || selected?.serial !== device.value) return false;
  const configuration = selected?.manifestConfiguration;
  return task === 'method-recording' ? configuration === 'Debuggable'
    : task === 'callstack-sample' && (configuration === 'Debuggable' || configuration === 'Profileable');
}

// 功能：同步全部控件可用性；输入当前 Home 状态；输出按钮禁用态；验证：Home 启停测试。
function updateControls() {
  const locked = loading || phase !== 'idle';
  deviceSelector.setLocked(phase !== 'idle');
  refresh.disabled = locked;
  origin.disabled = locked;
  for (const card of cards) card.disabled = phase !== 'idle';
  for (const row of processList.querySelectorAll('button')) row.disabled = locked;
  start.disabled = !canStart();
  stop.hidden = phase === 'idle';
  stop.disabled = phase !== 'recording';
}

// 功能：发起一轮目录查询并立即清空旧目标；输入刷新或指定设备请求；验证：Home 跨设备测试。
function loadCatalog(message) {
  loading = true;
  selected = undefined;
  processList.replaceChildren();
  status.textContent = 'Loading…';
  error.textContent = '';
  updateControls();
  vscode.postMessage(message);
}

// 功能：用文本节点填入设备数据；输入当前设备进程列表；输出可选择的表格行；验证：Home 行选择与文本转义测试。
function renderProcesses(rows) {
  processList.replaceChildren();
  for (const entry of rows) {
    const row = document.createElement('div');
    row.className = 'process-row';
    row.setAttribute('role', 'row');
    row.setAttribute('aria-selected', 'false');
    const name = document.createElement('button');
    name.type = 'button';
    name.textContent = entry.name || entry.packageName;
    name.title = entry.name || entry.packageName;
    const select = () => {
      if (loading || phase !== 'idle') return;
      for (const previous of processList.querySelectorAll('[aria-selected="true"]')) previous.setAttribute('aria-selected', 'false');
      row.setAttribute('aria-selected', 'true');
      selected = entry;
      updateControls();
    };
    row.addEventListener('click', select);
    const nameCell = document.createElement('span');
    nameCell.setAttribute('role', 'cell');
    nameCell.appendChild(name);
    row.appendChild(nameCell);
    for (const value of [entry.pid, entry.manifestConfiguration ?? 'Unknown']) {
      const cell = document.createElement('span');
      cell.setAttribute('role', 'cell');
      cell.textContent = String(value);
      row.appendChild(cell);
    }
    processList.appendChild(row);
  }
}

refresh.addEventListener('click', () => loadCatalog({ type: 'profilerRefresh' }));
origin.addEventListener('change', updateControls);
start.addEventListener('click', () => {
  if (!canStart()) return;
  phase = 'preparing';
  result.hidden = true;
  result.replaceChildren();
  error.textContent = '';
  updateControls();
  vscode.postMessage({ type: 'profilerStart', task, origin: origin.value, serial: selected.serial, pid: selected.pid, packageName: selected.packageName });
});
stop.addEventListener('click', () => {
  if (phase !== 'recording') return;
  phase = 'stopping';
  updateControls();
  vscode.postMessage({ type: 'profilerStop' });
});
for (const card of cards) {
  card.addEventListener('click', () => {
    if (card.getAttribute('aria-disabled') === 'true' || phase !== 'idle') return;
    task = card.dataset.task;
    for (const entry of cards) entry.setAttribute('aria-pressed', String(entry === card));
    updateControls();
  });
}
result.addEventListener('click', event => {
  if (!event.target.closest('[data-download="raw"]')) return;
  event.preventDefault();
  vscode.postMessage({ type: 'profilerDownloadRaw' });
});

// 功能：接收宿主目录与采集快照；输入受约束消息；输出表格、状态或结果；验证：Home 消息测试。
window.addEventListener('message', ({ data: message }) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'deviceLoading') {
    deviceSelector.setLoading(message.loading);
  } else if (message.type === 'devices') {
    const previous = device.value;
    deviceSelector.render(message);
    if (message.reload || previous !== device.value) {
      selected = undefined;
      processList.replaceChildren();
      if (phase === 'idle') {
        if (device.value) loadCatalog({ type: 'profilerProcesses', serial: device.value });
        else { loading = false; status.textContent = ''; }
      }
    }
  } else if (message.type === 'profilerProcessesLoading' && message.serial === device.value) {
    loading = true;
    selected = undefined;
    processList.replaceChildren();
    status.textContent = 'Loading processes…';
  } else if (message.type === 'profilerProcesses' && message.serial === device.value) {
    renderProcesses(message.processes);
    loading = false;
    status.textContent = message.processes.length ? '' : 'No running app processes';
  } else if (message.type === 'profilerState') {
    const snapshot = message.snapshot;
    phase = ['completed', 'failed', 'cancelled'].includes(snapshot.state) ? 'idle' : snapshot.state;
    status.textContent = snapshot.state;
    error.textContent = snapshot.error ?? '';
    if (snapshot.result) showResultPage(snapshot.result);
  } else if (message.type === 'profilerError') {
    if (message.operation === 'profilerRefresh' || message.operation === 'select' || message.operation === 'profilerProcesses') {
      loading = false;
      status.textContent = '';
    }
    if (message.operation === 'profilerStart' || message.operation === 'profilerStop') phase = 'idle';
    error.textContent = message.error;
  }
  updateControls();
});

loadCatalog({ type: 'profilerRefresh' });
