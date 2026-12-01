/*
 * 功能点：渲染 Android Studio CPU 结果页的时间轴、调用树和搜索交互。
 * 受影响对象：官方 Profiler result JSON、Call Chart/Flame Chart/Top Down/Bottom Up、详情面板和键盘/鼠标导航。
 * 复现路径：完成一次 ART 或 simpleperf 采样，在 Profiler Home 结果区域打开结果页；切换视图、搜索节点、滚轮缩放并拖动时间轴。
 * 测试范围：空线程、嵌套调用、大小写/正则搜索、非法正则、前后匹配、缩放平移、官方时间字段和 HTML 转义。
 * 执行入口：node --test tests/profiler-result.test.js；浏览器入口为 Profiler 完成采样后的 result 页面。
 * 预期结果：所有图形和表格均由 result JSON 的线程、节点和时间字段生成，不包含静态占位图；交互不修改原始结果。
 * 判据：纯函数测试全部通过，结果页存在四种视图并能响应搜索、W/S、A/D、方向键、wheel 和 drag。
 */
(function (global) {
  'use strict';

  /** 功能：把官方结果字段转换为有限数字。输入：任意 JSON 字段；输出：有限数字或默认值；验证：profiler-result.test.js。 */
  /** 功能：把官方 JSON 的数字或数字字符串转换为有限数字。输入：Bridge 时间字段和统计字段；输出：有限数字或默认值；验证：结果页时间字段回归。 */
  function number(value, fallback) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
  }

  /** 功能：获取节点的可搜索名称。输入：官方调用节点；输出：完整名优先的文本；验证：搜索纯函数测试。 */
  function nodeLabel(node) {
    return String(node && (node.fullName || node.name || node.id || node.tag || 'Unknown'));
  }

  /** 功能：建立节点和线程的统一搜索文本。输入：规范化节点与线程索引；输出：包含方法名、标签、线程名和线程 ID 的文本；验证：线程搜索回归。 */
  function searchLabel(item, threadNames) {
    const thread = threadNames.get(item.threadId);
    return `${item.label} ${item.node.name || ''} ${item.node.tag || ''} ${thread?.name || ''} Thread ${item.threadId ?? ''}`;
  }

  /** 功能：展平官方调用树并保留父子路径。输入：树根集合；输出：按官方 children 顺序的节点数组；验证：树视图测试。 */
  function flattenTrees(trees) {
    const flat = [];
    function visit(node, parent, path, inheritedThread, depth) {
      if (!node || typeof node !== 'object') return;
      const current = {
        node,
        parent,
        path,
        threadId: Number.isSafeInteger(node.threadId) ? node.threadId : inheritedThread,
        depth: Number.isFinite(node.depth) ? node.depth : depth,
        start: number(node.start, number(node.startGlobalNs, 0)),
        end: number(node.end, number(node.endGlobalNs, 0)),
        label: nodeLabel(node),
      };
      if (current.end < current.start) current.end = current.start;
      flat.push(current);
      const children = Array.isArray(node.children) ? node.children : [];
      children.forEach((child, index) => visit(child, current, path.concat(index), current.threadId, depth + 1));
    }
    (Array.isArray(trees) ? trees : []).forEach((tree, index) => visit(tree, null, [index], tree && tree.threadId, 0));
    return flat;
  }

  /** 功能：规范化官方 CPU result JSON。输入：Bridge 返回的成功结果；输出：只读式绘图模型；验证：结果字段与边界测试。 */
  function normalizeResult(value) {
    const source = value && typeof value === 'object' ? value : {};
    const nodes = flattenTrees(source.trees);
    const nodeStart = nodes.length ? Math.min(...nodes.map(item => item.start)) : 0;
    const nodeEnd = nodes.length ? Math.max(...nodes.map(item => item.end)) : 1;
    const start = number(source.start, nodeStart);
    const duration = Math.max(number(source.duration, nodeEnd - start), 0.000001);
    const threads = (Array.isArray(source.threads) ? source.threads : []).map(thread => ({
      id: Number.isSafeInteger(thread && thread.id) ? thread.id : 0,
      name: String(thread && (thread.name || `Thread ${thread.id ?? ''}`)),
      main: thread && thread.main === true,
    }));
    const known = new Set(threads.map(thread => thread.id));
    for (const item of nodes) if (Number.isSafeInteger(item.threadId) && !known.has(item.threadId)) {
      threads.push({ id: item.threadId, name: `Thread ${item.threadId}`, main: false });
      known.add(item.threadId);
    }
    return {
      source,
      nodes,
      threads,
      start,
      end: start + duration,
      duration,
      samples: Math.max(0, number(source.samples, 0)),
      lostSamples: Math.max(0, number(source.lostSamples, 0)),
      type: String(source.type || 'art'),
    };
  }

  /** 功能：按搜索选项查找调用节点。输入：规范化模型、查询、大小写和正则选项；输出：匹配节点与错误文本；验证：case/regex/非法正则测试。 */
  function searchNodes(model, query, options) {
    const text = String(query || '');
    if (!text) return { matches: [], error: '' };
    const settings = options || {};
    let matcher;
    try {
      matcher = settings.regex
        ? new RegExp(text, settings.caseSensitive ? '' : 'i')
        : null;
    } catch (error) {
      return { matches: [], error: String(error && error.message || error) };
    }
    const threadNames = new Map(model.threads.map(thread => [thread.id, thread]));
    const needle = settings.caseSensitive ? text : text.toLocaleLowerCase();
    const matches = model.nodes.filter(item => {
      const haystack = searchLabel(item, threadNames);
      const comparable = settings.caseSensitive ? haystack : haystack.toLocaleLowerCase();
      return matcher ? matcher.test(haystack) : comparable.includes(needle);
    });
    return { matches, error: '' };
  }

  /** 功能：计算节点总耗时和自身耗时。输入：展平节点及其直接子节点；输出：非负微秒值；验证：Top Down/Bottom Up 聚合测试。 */
  function nodeTimes(item) {
    const total = Math.max(0, item.end - item.start);
    const childTime = item.node.children?.reduce((sum, child) => {
      const childStart = number(child.start, number(child.startGlobalNs, item.start));
      const childEnd = number(child.end, number(child.endGlobalNs, childStart));
      return sum + Math.max(0, Math.min(item.end, childEnd) - Math.max(item.start, childStart));
    }, 0) ?? 0;
    return { total, self: Math.max(0, total - childTime) };
  }

  /** 功能：建立 Android Studio 风格的 Top Down 或 Bottom Up 调用聚合树。输入：展平节点和聚合方向；输出：含层级、总耗时、自身耗时及调用次数的稳定行；验证：profiler-result.test.js。 */
  function aggregateNodes(nodes, bottomUp) {
    const roots = new Map();
    for (const item of nodes) {
      const path = [];
      for (let current = item; current; current = current.parent) path.push(current);
      if (!bottomUp) path.reverse();
      let level = roots;
      const times = nodeTimes(item);
      for (let index = 0; index < path.length; index++) {
        const part = path[index];
        let row = level.get(part.label);
        if (!row) {
          row = { name: part.label, total: 0, self: 0, calls: 0, depth: index, node: part, children: new Map() };
          level.set(part.label, row);
        }
        if ((bottomUp && index <= path.length - 1) || (!bottomUp && index === path.length - 1)) {
          row.total += times.total;
          row.self += times.self;
          row.calls += 1;
        }
        level = row.children;
      }
    }
    const rows = [];
    const append = (level, depth) => {
      const sorted = [...level.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
      for (const row of sorted) {
        row.depth = depth;
        rows.push(row);
        append(row.children, depth + 1);
      }
    };
    append(roots, 0);
    return rows;
  }

  /** 功能：限制时间轴范围。输入：候选起止时间和完整范围；输出：合法区间；验证：缩放和平移边界测试。 */
  function clampWindow(start, end, fullStart, fullEnd) {
    const span = Math.min(Math.max(end - start, (fullEnd - fullStart) / 100000), fullEnd - fullStart);
    let left = start;
    let right = left + span;
    if (left < fullStart) { left = fullStart; right = left + span; }
    if (right > fullEnd) { right = fullEnd; left = right - span; }
    return { start: left, end: right };
  }

  /** 功能：建立不依赖浏览器的结果页模型。输入：官方 result JSON；输出：供页面和 Node 测试复用的统计模型；验证：profiler-result.test.js。 */
  function createResultModel(value) {
    const model = normalizeResult(value);
    return {
      type: model.type,
      samples: model.samples,
      lostSamples: model.lostSamples,
      duration: model.duration,
      threads: model.threads,
      nodes: model.nodes,
      topDown: aggregateNodes(model.nodes, false),
      bottomUp: aggregateNodes(model.nodes, true),
      search: (query, options) => searchNodes(model, query, options),
      window: (start, end) => clampWindow(start, end, model.start, model.end),
    };
  }

  function el(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }

  function svgEl(tag, attributes) {
    const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes || {})) item.setAttribute(key, String(value));
    return item;
  }

  /** 功能：挂载完整 CPU 结果页。输入：容器、官方 result JSON、返回 Home 回调和受控节点跳转回调；输出：可销毁页面句柄；验证：Edge 页面与 Node 结果页测试。 */
  function mount(container, value, onHome, onJumpToSource) {
    if (!container || typeof document === 'undefined') throw new Error('Profiler result page requires a document');
    const model = normalizeResult(value);
    const state = { tab: 'call', selected: null, hovered: null, matchIndex: -1, query: '', caseSensitive: false, regex: false, matches: [], window: { start: model.start, end: model.end }, dragging: false, dragX: 0, dragWindow: null };
    container.replaceChildren();
    const page = el('section', 'result-page');
    const header = el('header', 'result-header');
    const home = el('button', 'result-home', '‹ 返回 Home');
    home.type = 'button';
    home.title = '返回 Profiler Home';
    header.append(home, el('strong', 'result-title', 'CPU 分析结果'));
    const meta = el('span', 'result-meta', `${model.type === 'simpleperf' ? 'Callstack Sample' : 'Method Recording'} · ${model.threads.length} 个线程`);
    header.append(meta);
    const searchBar = el('div', 'result-search');
    const searchInput = el('input', 'result-search-input');
    searchInput.type = 'search'; searchInput.placeholder = '搜索方法或线程'; searchInput.setAttribute('aria-label', '搜索方法或线程');
    const caseLabel = el('label', 'result-check'); const caseBox = document.createElement('input'); caseBox.type = 'checkbox'; caseLabel.append(caseBox, document.createTextNode('区分大小写'));
    const regexLabel = el('label', 'result-check'); const regexBox = document.createElement('input'); regexBox.type = 'checkbox'; regexLabel.append(regexBox, document.createTextNode('正则'));
    const previous = el('button', 'result-search-button', '上一个'); previous.type = 'button';
    const next = el('button', 'result-search-button', '下一个'); next.type = 'button';
    const searchStatus = el('span', 'result-search-status');
    const download = el('button', 'result-search-button', '导出 Raw Trace'); download.type = 'button'; download.dataset.download = 'raw'; download.title = '保存原始采样文件';
    searchBar.append(searchInput, caseLabel, regexLabel, previous, next, searchStatus, download);
    header.append(searchBar); page.append(header);

    const summary = el('div', 'result-summary');
    const captureLabel = el('strong', 'result-capture-label', model.type === 'simpleperf' ? 'Callstack Sample' : 'Java/Kotlin Method Recording');
    summary.append(captureLabel, el('span', '', `Samples ${model.samples}`), el('span', '', `Lost samples ${model.lostSamples}`), el('span', '', `Duration ${formatDuration(model.duration)}`));
    page.append(summary);
    const toolbar = el('div', 'result-toolbar');
    const tabs = [['call', '调用图 Call Chart'], ['flame', '火焰图 Flame Chart'], ['top', '自顶向下 Top Down'], ['bottom', '自底向上 Bottom Up']];
    for (const [id, label] of tabs) { const button = el('button', 'result-tab', label); button.type = 'button'; button.dataset.tab = id; toolbar.append(button); }
    const zoomOut = el('button', 'result-tool', '−'); zoomOut.type = 'button'; zoomOut.title = '缩小（S）';
    const zoomIn = el('button', 'result-tool', '+'); zoomIn.type = 'button'; zoomIn.title = '放大（W）';
    const fit = el('button', 'result-tool', '适合窗口'); fit.type = 'button'; fit.title = '重置时间范围';
    toolbar.append(el('span', 'result-toolbar-spacer'), zoomOut, zoomIn, fit); page.append(toolbar);

    const chartPanel = el('div', 'result-chart-panel');
    const ruler = el('div', 'result-ruler');
    const chartArea = el('div', 'result-chart-area');
    chartPanel.append(ruler, chartArea); page.append(chartPanel);
    const content = el('div', 'result-content');
    content.append(chartPanel);
    const details = el('aside', 'result-details');
    details.append(el('h2', '', 'Details'));
    const detailsBody = el('div', 'result-details-body', 'Select a method in the timeline.'); details.append(detailsBody);
    content.append(details); page.append(content);
    const tooltip = el('div', 'result-tooltip'); tooltip.hidden = true; page.append(tooltip);
    container.append(page);

    function formatTime(value) { return formatDuration(value - model.start); }
    function viewX(time, width) { return ((time - state.window.start) / (state.window.end - state.window.start)) * width; }
    function updateSearch() {
      state.query = searchInput.value; state.caseSensitive = caseBox.checked; state.regex = regexBox.checked;
      const result = searchNodes(model, state.query, { caseSensitive: state.caseSensitive, regex: state.regex });
      state.matches = result.matches; state.matchIndex = state.matches.length ? Math.min(Math.max(state.matchIndex, 0), state.matches.length - 1) : -1;
      if (state.matches[state.matchIndex]) state.selected = state.matches[state.matchIndex];
      searchStatus.textContent = result.error ? `正则错误：${result.error}` : (state.query ? `${state.matches.length ? state.matchIndex + 1 : 0}/${state.matches.length}` : '');
      draw();
    }
    function selectNext(direction) {
      if (!state.matches.length) return;
      state.matchIndex = (state.matchIndex + direction + state.matches.length) % state.matches.length;
      state.selected = state.matches[state.matchIndex];
      searchStatus.textContent = `${state.matchIndex + 1}/${state.matches.length}`;
      const item = state.selected;
      if (item.end > state.window.end || item.start < state.window.start) state.window = clampWindow(item.start, Math.max(item.end, item.start + model.duration / 100), model.start, model.end);
      draw();
    }
    function drawRuler() {
      ruler.replaceChildren(); const svg = svgEl('svg', { viewBox: '0 0 1000 28', preserveAspectRatio: 'none' });
      const count = 10; const span = state.window.end - state.window.start;
      for (let index = 0; index <= count; index++) { const time = state.window.start + span * index / count; const x = index * 100; svg.append(svgEl('line', { x1: x, x2: x, y1: 16, y2: 28, class: 'ruler-tick' })); const label = svgEl('text', { x: x + (index === count ? -2 : 2), y: 12, 'text-anchor': index === count ? 'end' : 'start' }); label.textContent = formatTime(time); svg.append(label); }
      ruler.append(svg);
    }
    function nodeClass(item) { return state.matches.includes(item) ? 'result-node search-hit' : 'result-node'; }
    function drawTimeline(flame) {
      const width = 1000; const rowHeight = 25;
      const threadLayout = new Map(); let laneOffset = 0;
      for (const thread of model.threads) {
        const threadNodes = model.nodes.filter(item => item.threadId === thread.id);
        const depthCount = Math.max(1, ...threadNodes.map(item => item.depth + 1));
        threadLayout.set(thread.id, { offset: laneOffset, depthCount });
        laneOffset += depthCount + 1;
      }
      const lanes = Math.max(1, laneOffset);
      const height = Math.max(80, lanes * rowHeight + 8); const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', tabindex: '0' });
      model.threads.forEach(thread => {
        const layout = threadLayout.get(thread.id); if (!layout) return;
        const label = el('span', 'result-lane-label', `${thread.main ? '● ' : ''}${thread.name} (${thread.id})`); label.style.top = `${layout.offset * rowHeight + 3}px`; chartArea.append(label);
        const separatorY = (layout.offset + layout.depthCount) * rowHeight;
        svg.append(svgEl('line', { x1: 0, x2: width, y1: separatorY, y2: separatorY, class: 'result-thread-separator' }));
      });
      for (const item of model.nodes) {
        const layout = threadLayout.get(item.threadId) || { offset: 0, depthCount: 1 };
        const depth = Math.min(Math.max(0, item.depth), layout.depthCount - 1);
        const lane = flame ? layout.offset + layout.depthCount - depth - 1 : layout.offset + depth;
        const x = viewX(item.start, width); const end = viewX(item.end, width); const nodeWidth = Math.max(1.5, end - x); const y = lane * rowHeight + 3;
        if (end < 0 || x > width) continue;
        const group = svgEl('g', { class: `${nodeClass(item)}${state.selected === item ? ' selected' : ''}`, 'data-node': model.nodes.indexOf(item), tabindex: '0' });
        const rect = svgEl('rect', { x: Math.max(0, x), y, width: Math.min(width, Math.max(1.5, nodeWidth)), height: rowHeight - 6 });
        const text = svgEl('text', { x: Math.max(3, x + 4), y: y + rowHeight / 2 + 4 }); text.textContent = item.label;
        group.append(rect, text);
        group.addEventListener('click', () => { state.selected = item; draw(); });
        group.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); state.selected = item; draw(); } });
        group.addEventListener('pointermove', event => showTooltip(event, item));
        group.addEventListener('pointerleave', hideTooltip);
        svg.append(group);
      }
      chartArea.append(svg); chartArea.style.minHeight = `${height}px`;
    }
    function drawTable(bottomUp) {
      const rows = aggregateNodes(model.nodes, bottomUp); const table = el('table', 'result-table'); const head = el('tr'); ['Method', 'Total', 'Self', 'Calls'].forEach(text => head.append(el('th', '', text))); const thead = el('thead'); thead.append(head); table.append(thead); const body = el('tbody');
      for (const row of rows) {
        const tr = el('tr'); tr.className = state.selected === row.node ? 'selected' : '';
        const method = el('td', 'result-method-cell'); method.style.setProperty('--tree-depth', String(row.depth)); method.textContent = row.name;
        tr.append(method, el('td', '', formatDuration(row.total)), el('td', '', formatDuration(row.self)), el('td', '', String(row.calls)));
        tr.addEventListener('click', () => { state.selected = row.node; draw(); }); body.append(tr);
      }
      table.append(body); chartArea.append(table); chartArea.style.minHeight = '120px';
    }
    function drawDetails() {
      detailsBody.replaceChildren(); const item = state.selected;
      if (!item) { detailsBody.textContent = 'Select a method in the timeline.'; return; }
      const values = [['Method', item.label], ['Thread', String(item.threadId ?? 'Unknown')], ['Start', formatTime(item.start)], ['End', formatTime(item.end)], ['Total', formatDuration(item.end - item.start)], ['Self', formatDuration(nodeTimes(item).self)]];
      for (const [name, value] of values) { const row = el('div', 'result-detail-row'); row.append(el('span', '', name), el('strong', '', value)); detailsBody.append(row); }
      if (item.node.location && typeof item.node.id === 'string') {
        const jump = el('button', 'result-jump-source', 'Jump to Source'); jump.type = 'button';
        jump.addEventListener('click', () => { if (typeof onJumpToSource === 'function') onJumpToSource(item.node.id); });
        detailsBody.append(jump);
      }
    }
    function showTooltip(event, item) {
      tooltip.replaceChildren(el('strong', '', item.label), el('span', '', `${formatDuration(item.end - item.start)} · Thread ${item.threadId ?? 'Unknown'}`));
      const pageRect = page.getBoundingClientRect(); tooltip.style.left = `${event.clientX - pageRect.left + 12}px`; tooltip.style.top = `${event.clientY - pageRect.top + 12}px`; tooltip.hidden = false;
    }
    function hideTooltip() { tooltip.hidden = true; }
    function draw() {
      for (const tab of toolbar.querySelectorAll('[data-tab]')) tab.setAttribute('aria-pressed', String(tab.dataset.tab === state.tab));
      drawRuler(); chartArea.replaceChildren();
      if (state.tab === 'top') drawTable(false); else if (state.tab === 'bottom') drawTable(true); else drawTimeline(state.tab === 'flame');
      drawDetails();
    }
    function zoom(factor, center) {
      const current = state.window; const anchor = center === undefined ? (current.start + current.end) / 2 : center; const span = (current.end - current.start) * factor; state.window = clampWindow(anchor - (anchor - current.start) * factor, anchor + (current.end - anchor) * factor, model.start, model.end); if (span < state.window.end - state.window.start) state.window = clampWindow(anchor - span / 2, anchor + span / 2, model.start, model.end); draw();
    }
    function pan(direction) { const delta = (state.window.end - state.window.start) * 0.2 * direction; state.window = clampWindow(state.window.start + delta, state.window.end + delta, model.start, model.end); draw(); }
    function onKey(event) {
      if (event.target && /INPUT|TEXTAREA|SELECT/.test(event.target.tagName)) return;
      const key = String(event.key).toLowerCase(); if (key === 'w') { event.preventDefault(); zoom(0.8); } else if (key === 's') { event.preventDefault(); zoom(1.25); } else if (key === 'a' || key === 'arrowleft') { event.preventDefault(); pan(-1); } else if (key === 'd' || key === 'arrowright') { event.preventDefault(); pan(1); }
    }
    function onWheel(event) { if (!event.target.closest('.result-chart-area, .result-ruler')) return; event.preventDefault(); const rect = chartArea.getBoundingClientRect(); const ratio = rect.width ? (event.clientX - rect.left) / rect.width : .5; const center = state.window.start + (state.window.end - state.window.start) * ratio; zoom(event.deltaY < 0 ? .8 : 1.25, center); }
    function onPointerDown(event) { if (!event.target.closest('.result-chart-area')) return; state.dragging = true; state.dragX = event.clientX; state.dragWindow = { ...state.window }; chartArea.setPointerCapture?.(event.pointerId); }
    function onPointerMove(event) { if (!state.dragging || !state.dragWindow) return; const width = Math.max(1, chartArea.getBoundingClientRect().width); const delta = (event.clientX - state.dragX) / width * (state.dragWindow.end - state.dragWindow.start); state.window = clampWindow(state.dragWindow.start - delta, state.dragWindow.end - delta, model.start, model.end); draw(); }
    function onPointerUp() { state.dragging = false; state.dragWindow = null; }
    home.addEventListener('click', () => { destroy(); if (typeof onHome === 'function') onHome(); });
    searchInput.addEventListener('input', () => { state.matchIndex = 0; updateSearch(); }); caseBox.addEventListener('change', updateSearch); regexBox.addEventListener('change', updateSearch); previous.addEventListener('click', () => selectNext(-1)); next.addEventListener('click', () => selectNext(1));
    toolbar.addEventListener('click', event => { const tab = event.target.closest('[data-tab]'); if (tab) { state.tab = tab.dataset.tab; draw(); } }); zoomOut.addEventListener('click', () => zoom(1.25)); zoomIn.addEventListener('click', () => zoom(.8)); fit.addEventListener('click', () => { state.window = { start: model.start, end: model.end }; draw(); });
    page.addEventListener('keydown', onKey); page.addEventListener('wheel', onWheel, { passive: false }); chartArea.addEventListener('pointerdown', onPointerDown); chartArea.addEventListener('pointermove', onPointerMove); chartArea.addEventListener('pointerup', onPointerUp); chartArea.addEventListener('pointercancel', onPointerUp);
    function destroy() { hideTooltip(); page.remove(); }
    draw();
    return { destroy, model, state };
  }

  function formatDuration(value) {
    const duration = Math.max(0, number(value, 0));
    if (duration >= 1000000) return `${(duration / 1000000).toFixed(2)} s`;
    if (duration >= 1000) return `${(duration / 1000).toFixed(2)} ms`;
    return `${duration.toFixed(duration < 10 ? 2 : 0)} µs`;
  }

  const api = { flattenTrees, normalizeResult, searchNodes, aggregateNodes, clampWindow, createResultModel, formatDuration, mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.ProfilerResult = api;
})(typeof window !== 'undefined' ? window : globalThis);
