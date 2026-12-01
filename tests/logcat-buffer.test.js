/**
 * 功能点：Logcat 有界缓冲在高日志量下保持最新记录、可见行和暂停队列一致。
 * 受影响对象：media/logcat/main.js 的 ingest/trimEntries/pushRows/displayLineCount、media/logcat/buffer.js 的 trimOldest。
 * 复现路径：Node>=22 执行 npm test；构造默认 1 MiB、524288 条短记录后继续追加 6000 条，并缩小预算触发隐藏、多行、尾部换行和 age: 动态筛选记录淘汰。
 * 测试范围：正常接收、满缓冲淘汰、暂停队列、超长消息、隐藏记录、多行/终止换行、UTF-8、age: 动态可见性和行身份保持。
 * 执行入口：node --test tests/logcat-buffer.test.js；完整回归使用 npm test。
 * 预期结果：只保留字节预算内的最新后缀，行与记录顺序一致，不逐项 shift；静态筛选不重建存活行，age: 动态筛选保留原求值语义。
 * 判据：内容、字节数、行数和行身份严格匹配；出现旧实现式逐项 shift、超限、丢行或顺序错误即失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const LogcatBuffer = require('../media/logcat/buffer.js');
const vm = require('node:vm');
const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
const main = fs.readFileSync(path.join(__dirname, '../media/logcat/main.js'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, '../src/logcat.ts'), 'utf8');

// 回归 Android Studio 默认容量和 VS Code 配置边界；npm test 无设备依赖，断言当前清单与后端初始化契约。
test('Logcat uses a bounded configurable buffer matching Android Studio by default', () => {
  const setting = packageJson.contributes.configuration.properties['android-ide.logcat.maxBytes'];
  assert.equal(setting.default, 1024 * 1024);
  assert.equal(setting.minimum, 64 * 1024);
  assert.equal(setting.maximum, 64 * 1024 * 1024);
  assert.match(setting.description, /Android Studio/);
  assert.match(source, /logcat\.maxBytes/);
  assert.match(source, /DEFAULT_LOGCAT_MAX_BYTES = 1024 \* 1024/);
  assert.match(main, /maxBytes = Number\.isFinite\(m\.maxBytes\)/);
});

// 执行后端配置读取函数；断言默认、无效数字、负数、超大值和小数的实际输出。
test('backend clamps configuration to finite integer bounds', () => {
  const start = source.indexOf('  private maxBytes() {');
  const end = source.indexOf('\n  private icons()', start);
  assert.ok(start >= 0 && end > start);
  const method = source.slice(start, end).replace('private maxBytes()', 'function maxBytes()');
  const constants = source.slice(source.indexOf('const DEFAULT_LOGCAT_MAX_BYTES'), source.indexOf('interface Item'));
  const ctx = vm.createContext({ configured: undefined, assert });
  vm.runInContext(constants + "const vscode = {workspace:{getConfiguration: section => { assert.equal(section, 'android-ide'); return ({get: (key, fallback) => configured === undefined ? fallback : configured}); }}};" + method, ctx);
  for (const [input, expected] of [[undefined, 1048576], [NaN, 1048576], [Infinity, 1048576], [-1, 65536], [0, 65536], [1e20, 67108864], [70000.9, 70000]]) {
    ctx.configured = input;
    assert.equal(vm.runInContext('maxBytes()', ctx), expected);
  }
});

// 回归 UTF-8 计量与超长消息；成功条件是多字节文本截断后仍不超过配置字节数。
test('Logcat buffer measures UTF-8 and truncates oversized messages', () => {
  const text = '日志'.repeat(100);
  const clipped = LogcatBuffer.truncateUtf8(text, 17);
  assert.ok(LogcatBuffer.utf8Bytes(clipped) <= 17);
  assert.equal(LogcatBuffer.truncateUtf8('abc', 3), 'abc');
});

// 回归循环淘汰；输入按时间顺序排列，成功条件是旧项淘汰、最新项保留且总量受限。
test('Logcat buffer evicts oldest entries at the byte limit', () => {
  const items = [{ id: 1, size: 4 }, { id: 2, size: 4 }, { id: 3, size: 4 }];
  const total = LogcatBuffer.trimOldest(items, 8, (item) => item.size);
  assert.deepEqual(items.map((item) => item.id), [2, 3]);
  assert.equal(total, 8);
  const oversized = [{ id: 1, size: 4 }, { id: 2, size: 16 }];
  assert.equal(LogcatBuffer.trimOldest(oversized, 8, (item) => item.size), 0);
  assert.deepEqual(oversized, []);
});

// 输入隐藏、多行和终止换行记录，输出仅删除旧前缀对应行；存活行对象与过滤结果必须保持稳定。
test('Logcat prefix eviction updates visible rows incrementally without re-filtering survivors', () => {
  const data = main.slice(main.indexOf('  const itemBytes ='), main.indexOf('  function recompile()'));
  let filterCalls = 0;
  const ctx = vm.createContext({
    LogcatBuffer, LogFilter: require('../media/logcat/filter.js'),
    compiled: { test: entry => { filterCalls++; return entry.tag !== 'hide'; } },
  });
  vm.runInContext("let entries=[],rows=[],maxBytes=100,entriesBytes=0,pending=[],pendingBytes=0,pkgMap={};const S={dirty:false};\n" + data, ctx);
  ctx.initial = [
    { msg: 'hidden\ncontinued', ts: '1', pid: 1, tid: 1, lv: 'I', tag: 'hide' },
    { msg: 'kept\ncontinued', ts: '2', pid: 2, tid: 1, lv: 'I', tag: 'keep' },
    { msg: 'tail\n', ts: '3', pid: 3, tid: 1, lv: 'I', tag: 'tail' },
  ];
  vm.runInContext('ingest(initial)', ctx);
  const originalRows = Array.from(vm.runInContext('rows', ctx));
  assert.equal(originalRows.length, 3);
  filterCalls = 0;
  vm.runInContext('maxBytes=6;trimEntries()', ctx);
  assert.equal(filterCalls, 0, 'surviving records must not be filtered or rebuilt');
  assert.equal(vm.runInContext('entriesBytes', ctx), 6);
  assert.deepEqual(Array.from(vm.runInContext('entries.map(e=>e.tag)', ctx)), ['tail']);
  const rows = Array.from(vm.runInContext('rows', ctx));
  assert.equal(rows.length, 1);
  assert.equal(rows[0], originalRows[2], 'the surviving tail row keeps its identity');
  assert.equal(vm.runInContext('S.dirty', ctx), true);
});

// 年龄筛选随时间双向变化；缓冲淘汰后必须重新求值存活项，同时保持最新后缀和字节预算。
test('Logcat eviction refreshes positive and negative age filters', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const data = main.slice(main.indexOf('  const itemBytes ='), main.indexOf('  function recompile()'));
  for (const [query, expected] of [['age:1s', ['c']], ['-age:1s', ['b']]]) {
    const filter = require('../media/logcat/filter.js').compile(query, () => ({ mine: [], matchCase: false }));
    assert.equal(filter.error, undefined);
    const ctx = vm.createContext({ LogcatBuffer, LogFilter: require('../media/logcat/filter.js'), compiledFilter: { test: filter.test, toks: filter.toks } });
    vm.runInContext("let entries=[],rows=[],maxBytes=65536,entriesBytes=0,pending=[],pendingBytes=0,pkgMap={};const S={dirty:false};const compiled=compiledFilter;\n" + data, ctx);
    now = 1000;
    ctx.initial = [
      { msg: '', ts: '1', pid: 1, tid: 1, lv: 'I', tag: 'empty', rx: now },
      { msg: 'b'.repeat(32767), ts: '2', pid: 2, tid: 1, lv: 'I', tag: 'b', rx: now },
    ];
    vm.runInContext('ingest(initial)', ctx);
    now = 3000;
    ctx.next = { msg: 'c'.repeat(32767), ts: '3', pid: 3, tid: 1, lv: 'I', tag: 'c', rx: now };
    vm.runInContext('ingest([next])', ctx);
    assert.equal(vm.runInContext('entriesBytes', ctx), 65536);
    assert.deepEqual(Array.from(vm.runInContext('entries.map(e=>e.tag)', ctx)), ['b', 'c']);
    assert.deepEqual(Array.from(vm.runInContext('rows.map(r=>r.e.tag)', ctx)), expected);
  }
});

// 默认容量达到 524288 条后继续追加；禁用逐项 shift，真实 ingest 与暂停淘汰都必须在一次前缀移动内完成。
test('Logcat default-capacity turnover avoids per-entry front shifts', () => {
  const data = main.slice(main.indexOf('  const itemBytes ='), main.indexOf('  function recompile()'));
  const ctx = vm.createContext({ LogcatBuffer, LogFilter: require('../media/logcat/filter.js') });
  vm.runInContext("let entries=[],rows=[],maxBytes=1048576,entriesBytes=0,pending=[],pendingBytes=0,pkgMap={};const S={};const compiled={test:()=>true};\n" + data, ctx);
  vm.runInContext(`
    entries=Array.from({length:524288},(_,pid)=>({ts:'1',pid,tid:1,lv:'I',tag:'t',pkg:'',lines:['x'],bytes:2,rx:pid,vis:true}));
    rows=entries.map(e=>({e,i:0}));
    entriesBytes=entries.length*2;
    Array.prototype.shift=function(){throw new Error('per-entry shift is forbidden');};
  `, ctx);
  ctx.batch = Array.from({ length: 6000 }, (_, i) => ({ msg: 'x', ts: '1', pid: 524288 + i, tid: 1, lv: 'I', tag: 't', rx: i }));
  vm.runInContext('ingest(batch)', ctx);
  assert.equal(vm.runInContext('entries.length', ctx), 524288);
  assert.equal(vm.runInContext('entriesBytes', ctx), 1048576);
  assert.equal(vm.runInContext('entries[0].pid', ctx), 6000);
  assert.equal(vm.runInContext('entries.at(-1).pid', ctx), 530287);
  assert.equal(vm.runInContext('rows.length', ctx), 524288);
  assert.equal(vm.runInContext('rows.every((row,i)=>row.e===entries[i]&&row.i===0)', ctx), true);
  vm.runInContext(`
    pending=Array.from({length:530288},(_,pid)=>({msg:'x',pid}));
    pendingBytes=pending.length*2;
    trimPending();
  `, ctx);
  assert.equal(vm.runInContext('pending.length', ctx), 524288);
  assert.equal(vm.runInContext('pendingBytes', ctx), 1048576);
  assert.equal(vm.runInContext('pending[0].pid', ctx), 6000);
  assert.equal(vm.runInContext('pending.at(-1).pid', ctx), 530287);
});

// 执行生产 ingest/trimEntries/trimPending；输入批量、多行和超长消息，断言实际保留的最新内容。
test('actual ingestion and paused queues remain bounded', () => {
  const start = main.indexOf('  const itemBytes =');
  const end = main.indexOf('  function recompile()', start);
  const ctx = vm.createContext({ LogcatBuffer, LogFilter: require('../media/logcat/filter.js') });
  vm.runInContext("let entries = [], rows = [], maxBytes = 12, entriesBytes = 0, pending = [], pendingBytes = 0, pkgMap = {}; const S = {}; const compiled = {test: () => true};\n" + main.slice(start, end), ctx);
  vm.runInContext("ingest([{msg:'aaaa', ts:'1', pid:1, tid:1, lv:'I', tag:'t'}, {msg:'bbbb', ts:'2', pid:1, tid:1, lv:'I', tag:'t'}, {msg:'cccc', ts:'3', pid:1, tid:1, lv:'I', tag:'t'}])", ctx);
  assert.equal(vm.runInContext('entriesBytes', ctx), 10);
  assert.equal(vm.runInContext("entries.map(e => e.lines.join('')).join(',')", ctx), 'bbbb,cccc');
  vm.runInContext("entries=[]; rows=[]; entriesBytes=0; ingest(Array.from({length:20}, () => ({msg:'abc', ts:'1', pid:1, tid:1, lv:'I', tag:'t'})))", ctx);
  assert.equal(vm.runInContext('entriesBytes', ctx), 12);
  assert.equal(vm.runInContext('entries.length', ctx), 3);
  assert.equal(vm.runInContext('entries[0].lines.length', ctx), 1);
  assert.equal(vm.runInContext('rows.length', ctx), 3);
  vm.runInContext("pending = [{msg:'aaaa'}, {msg:'bbbb'}, {msg:'cccc'}]; trimPending()", ctx);
  assert.equal(vm.runInContext('pendingBytes', ctx), 10);
  assert.equal(vm.runInContext("pending.map(i => i.msg).join(',')", ctx), 'bbbb,cccc');
  vm.runInContext("ingest([{msg:'x'.repeat(100), ts:'9', pid:2, tid:2, lv:'E', tag:'t'}])", ctx);
  assert.equal(vm.runInContext('entriesBytes', ctx), 12);
  assert.equal(vm.runInContext('entries[0].lines[0].length', ctx), 11);
});

// 终止换行只影响显示行，不改变原始消息；内部空行仍显示为续行，复制消息仍保留尾部换行。
test('terminal newline does not render an extra blank Logcat row', () => {
  const data = main.slice(main.indexOf('  const itemBytes ='), main.indexOf('  function recompile()'));
  const ctx = vm.createContext({ LogcatBuffer, LogFilter: require('../media/logcat/filter.js') });
  vm.runInContext("let entries=[],rows=[],maxBytes=10000,entriesBytes=0,pending=[],pendingBytes=0,pkgMap={}; const compiled={test:()=>true}; const S={dirty:false};\n" + data, ctx);
  vm.runInContext("ingest([{msg: String.fromCharCode(111,110,101,10)}, {msg: String.fromCharCode(116,119,111,10,10,116,104,114,101,101,10)}])", ctx);
  assert.equal(vm.runInContext('JSON.stringify(entries.map(e=>e.lines))', ctx), JSON.stringify([['one',''],['two','','three','']]));
  assert.equal(vm.runInContext('JSON.stringify(rows.map(r=>r.e.lines[r.i]))', ctx), JSON.stringify(['one','two','','three']));
});

/**
 * 功能点：日志接收到渲染时保留独立记录边界。
 * 受影响对象：日志缓冲区、rowHtml 与 rowFields。
 * 复现路径：用 Node 注入同毫秒、同进程、同 Tag 的独立日志及一条多行日志，再切换两种格式。
 * 测试范围：记录与字节计数、首行字段和分隔符、续行的渲染与字段。
 * 执行入口：node --test tests/logcat-buffer.test.js。
 * 预期结果：独立首行保留元数据；Compact 各列使用单空格，Standard 分隔符不变；续行无元数据文本。
 * 判据：数量、字节、首行及续行断言全部通过。
 */
test('identical headers stay independent through ingestion rendering and search', () => {
  const data = main.slice(main.indexOf('  const itemBytes ='), main.indexOf('  function recompile()'));
  const rendering = main.slice(main.indexOf('  function rowHtml(i) {'), main.indexOf('  function buildRe()'));
  const ctx = vm.createContext({LogcatBuffer, LogFilter:require('../media/logcat/filter.js')});
  vm.runInContext("let entries=[],rows=[],maxBytes=10000,entriesBytes=0,pending=[],pendingBytes=0,pkgMap={}; const compiled={test:()=>true}; const S={cur:-1,re:null}; const st={fmt:'standard',wrap:false}; const H=24; const esc=s=>s; const tagColor=()=> 'red';\n" + data + rendering, ctx);
  const header = {ts:'2026-11-16 18:00:00.001',pid:123,tid:456,lv:'I',tag:'SharedTag',pkg:'com.app',rx:1};
  ctx.batch = [{...header,msg:'first'}, {...header,msg:'second'}];
  vm.runInContext('ingest(batch)', ctx);
  ctx.batch = [{...header,msg:'third'}, {...header,msg:'multi\ncontinued'}];
  vm.runInContext('ingest(batch)', ctx);
  assert.equal(vm.runInContext('entries.length', ctx), 4);
  assert.equal(vm.runInContext('rows.length', ctx), 5);
  assert.equal(vm.runInContext('entriesBytes', ctx), ['first','second','third','multi\ncontinued'].reduce((n,s)=>n+Buffer.byteLength(s)+1,0));
  for (const fmt of ['standard','compact']) {
    vm.runInContext('st.fmt=' + JSON.stringify(fmt), ctx);
    for (const [i,msg] of ['first','second','third','multi'].entries()) {
      const text = vm.runInContext('rowHtml(' + i + ')',ctx).replace(/<[^>]*>/g,'');
      assert.equal(text, fmt === 'standard' ? `${header.ts}\t123-456\t${header.tag}\t${header.pkg} I ${msg}` : `${header.ts.slice(11)} 456 I ${header.tag} ${msg}`);
      assert.ok(vm.runInContext('rowFields(' + i + ')',ctx).includes(header.tag));
    }
    const continuation = vm.runInContext('rowHtml(4)',ctx).replace(/<[^>]*>/g,'');
    assert.equal(continuation, fmt === 'standard' ? '\t\t\t  continued' : '    continued');
    assert.equal(vm.runInContext('rowFields(4).join()',ctx),'continued');
  }
});

// 回归暂停队列接入；正常和暂停路径必须引用同一上限与淘汰函数，避免暂停时无限增长。
test('Logcat applies the byte cap to normal and paused ingestion paths', () => {
  assert.match(main, /if \(entriesBytes > maxBytes\) \{ trimEntries\(\); \}/);
  assert.match(main, /pendingBytes \+= batch\.reduce/);
  assert.match(main, /pendingBytes = LogcatBuffer\.trimOldest\(pending, maxBytes, itemBytes\)/);
  assert.match(main, /entriesBytes = 0; pendingBytes = 0/);
});

// 自有日志 fixture 覆盖真实 ingest/render 的系统行：过滤不匹配仍可见，顺序、UTF-8 预算和字段结构保持。
test('system process rows remain visible and metadata-free', () => {
  const data = main.slice(main.indexOf('  const itemBytes ='), main.indexOf('  function recompile()'));
  const rendering = main.slice(main.indexOf('  function rowHtml(i) {'), main.indexOf('  function buildRe()'));
  const ctx = vm.createContext({ LogcatBuffer, LogFilter: require('../media/logcat/filter.js') });
  vm.runInContext("let entries=[],rows=[],maxBytes=1000,entriesBytes=0,pending=[],pendingBytes=0,pkgMap={}; const compiled={test:()=>false}; const S={cur:-1,re:null}; const st={fmt:'standard',wrap:false}; const H=24; const esc=s=>s; const tagColor=()=> 'red';\n" + data + rendering, ctx);
  const start = '---------------------------- PROCESS STARTED (25219) for package dev.androidtools.logfixture ----------------------------';
  const end = '---------------------------- PROCESS ENDED (25219) for package dev.androidtools.logfixture ----------------------------';
  vm.runInContext("ingest(" + JSON.stringify([{system:true,msg:start,ts:'x',pid:1,tid:2,lv:'I',tag:'sys',pkg:'hidden'},{msg:'ordinary hidden',ts:'x',pid:1,tid:2,lv:'I',tag:'hidden'},{system:true,msg:end,ts:'x',pid:1,tid:2,lv:'I',tag:'sys',pkg:'hidden'}]) + ")", ctx);
  assert.equal(vm.runInContext('entries.length', ctx), 3); assert.equal(vm.runInContext('rows.length', ctx), 2);
  assert.deepEqual(Array.from(vm.runInContext('rows.map(r=>r.e.lines[0])', ctx)), [start,end]);
  assert.equal(vm.runInContext('entries.some(e=>e.local)',ctx),false);
  assert.equal(vm.runInContext('entriesBytes',ctx),[start,'ordinary hidden',end].reduce((n,s)=>n+Buffer.byteLength(s)+1,0));
  for (const fmt of ['standard','compact']) {
    vm.runInContext('st.fmt=' + JSON.stringify(fmt), ctx);
    for(const [i,msg] of [start,end].entries()) {
      const html=vm.runInContext('rowHtml('+i+')',ctx);
      assert.equal(html,'<div class="row system" data-i="'+i+'" style="height:24px"><span class="m">'+msg+'</span></div>');
      assert.deepEqual(Array.from(vm.runInContext('rowFields('+i+')',ctx)),[msg]);
    }
  }
  vm.runInContext('maxBytes='+ (Buffer.byteLength(end)+1+7)+';trimEntries();ingest([{msg:"日志",ts:"x",pid:1,tid:2,lv:"I",tag:"hidden"}])',ctx);
  assert.equal(vm.runInContext('entriesBytes',ctx),Buffer.byteLength(end)+1+7);
  assert.deepEqual(Array.from(vm.runInContext('entries.map(e=>e.lines[0])',ctx)),[end,'日志']);
  assert.deepEqual(Array.from(vm.runInContext('rows.map(r=>r.e.lines[0])',ctx)),[end]);
});
