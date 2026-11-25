const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

/**
 * 功能点：无 Native 库且包 ABI 为 null 的应用在真实 VS Code 中附加和回收。
 * 受影响对象：生产 provider、CodeLLDB、JVM JAR、Dual 会话、测试包 PID 和自有资源。
 * 复现路径：由 native-no-abi-device.test.js 启动隔离宿主，测试包已普通启动，项目目录无 Native 编译产物。
 * 测试范围：Native 与 Dual 真实 attach/configurationDone、双侧退出、重复附加、同 PID、转发和部署目录恢复。
 * 执行入口：ANDROID_NO_ABI_DEVICE_TEST=1 node --test tests/native-no-abi-device.test.js。
 * 预期结果：各轮真实 DAP 成功且清理后目标存活，其他转发和远端部署不变。
 * 判据：所有断言通过才写入 success=true；超时、单边成功、资源差异和 PID 改变均失败。
 */
exports.run = async function run() {
  const vscode = require('vscode');
  const spec = JSON.parse(fs.readFileSync(process.env.NO_ABI_SPEC, 'utf8'));
  const output = process.env.NO_ABI_RESULT;
  const events = new EventEmitter();
  const sessions = new Map();
  const messages = [];
  const checks = [];
  const subscriptions = [];
  const log = fs.createWriteStream(output + '.dap.jsonl');
  const logDone = require('node:stream/promises').finished(log);
  let current;

  /** 功能：执行授权设备的有界命令；输入参数列表；输出文本或原始失败；验证：本文件全部设备快照。 */
  function adb(args) {
    return execFileSync(spec.adb, ['-s', spec.serial, ...args], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
  }

  /** 功能：读取原应用及调试资源；输入无；输出可与基线比较的快照；验证：每轮清理断言。 */
  function snapshot() {
    return {
      pid: Number(adb(['shell', 'pidof', '-s', spec.packageName])),
      tracer: adb(['shell', 'run-as', spec.packageName, 'sh', '-c', `'grep TracerPid /proc/${spec.pid}/status'`]),
      forwards: adb(['forward', '--list']).split(/\r?\n/).filter(Boolean).sort(),
      deployments: adb(['shell', 'run-as', spec.packageName, 'sh', '-c', "'if [ -d android-debug ]; then ls -1 android-debug; fi'"]).split(/\r?\n/).filter(Boolean).sort(),
      servers: adb(['shell', 'ps', '-A', '-o', 'PID,ARGS']).split(/\r?\n/).filter(row => row.includes('/' + spec.packageName + '/android-debug/') && /lldb-server/.test(row)).sort(),
    };
  }

  /** 功能：判断会话是否由本测试创建；输入宿主会话；输出精确名称归属；验证：不操作其他窗口或会话。 */
  function owned(session) {
    return session.configuration.name.startsWith('no-abi-') || session.parentSession?.configuration.name.startsWith('no-abi-');
  }

  /** 功能：保存真实协议并通知等待；输入会话、方向及报文；输出落盘诊断，不改写消息；验证：附加及退出证据。 */
  function record(session, direction, message) {
    const row = { at: new Date().toISOString(), session: session.id, type: session.type, name: session.name, direction, message };
    messages.push(row); log.write(JSON.stringify(row) + '\n'); events.emit('changed');
  }

  /** 功能：等待实际事件判据；输入判据和期限；输出满足的业务值或超时；验证：禁止用宿主 start 代替 DAP 连接。 */
  function wait(label, predicate, timeout = 70000) {
    return new Promise((resolve, reject) => {
      let timer;
      const finish = (error, value) => { clearTimeout(timer); events.off('changed', check); error ? reject(error) : resolve(value); };
      const check = () => { try { const value = predicate(); if (value) finish(undefined, value); } catch (error) { finish(error); } };
      events.on('changed', check);
      timer = setTimeout(() => finish(new Error(label + ' 超时')), timeout);
      check();
    });
  }

  /** 功能：读取本次隔离宿主的 Attach Output；输入无；输出完整文本与文件列表，不读取用户窗口；验证：每轮真实收尾日志。 */
  function attachLogs() {
    const captures = [];
    const visit = directory => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(file);
        else if (/Android Attach\.log$/.test(entry.name)) captures.push(fs.readFileSync(file, 'utf8'));
      }
    };
    visit(path.join(spec.userData, 'logs'));
    return captures.join('\n');
  }

  /** 功能：检查引擎真实成功响应；输入本轮起点和会话；输出附加及配置均成功；验证：双端屏障。 */
  function connected(from, session) {
    const incoming = messages.slice(from).filter(row => row.session === session.id && row.direction === 'adapter-to-client').map(row => row.message);
    const failed = incoming.find(message => message.type === 'response' && ['initialize', 'attach', 'configurationDone'].includes(message.command) && message.success === false);
    if (failed) throw new Error(session.type + ': ' + failed.message);
    return incoming.some(message => message.type === 'response' && message.command === 'attach' && message.success)
      && incoming.some(message => message.type === 'response' && message.command === 'configurationDone' && message.success);
  }

  /** 功能：仅提取当前轮的运行日志；输入配置名称；输出当前唯一运行号对应的全部行；验证：禁止旧轮成功或重复清理行替代当前结果。 */
  function roundLogs(check) {
    const lines = attachLogs().split(/\r?\n/);
    const identity = lines.find(line => line.includes(`配置：${check.name}；`));
    const id = identity && /\[运行 (\d+)\]/.exec(identity)?.[1];
    if (!id) return [];
    check.runId = Number(id);
    return lines.filter(line => line.includes(`[运行 ${id}]`));
  }

  /** 功能：等待生产清理实际完成；输入精确基线和本轮身份；输出最终快照；验证：同 PID、资源相等且当前轮清理日志唯一。 */
  async function released(baseline, check) {
    const end = Date.now() + 18000;
    let after;
    do {
      after = snapshot();
      assert.equal(after.pid, baseline.pid, '断开不能改变原应用 PID');
      const lines = roundLogs(check);
      const cleanupLines = lines.filter(line => line.includes('资源回收完成'));
      if (JSON.stringify(after) === JSON.stringify(baseline) && cleanupLines.length === 1) {
        assert.ok(lines.some(line => line.includes('[Native] ========== 附加成功')), check.name + ' 缺少 Native 成功');
        assert.ok(lines.some(line => line.includes('进程 ABI：arm64-v8a')), check.name + ' 缺少真实 ABI');
        assert.ok(!lines.some(line => line.includes('========== 调试失败 ==========')), check.name + ' 正常退出误报失败');
        if (check.mode === 'dual') {
          assert.ok(lines.some(line => line.includes('[JVM] ========== 附加成功')), check.name + ' 缺少 JVM 成功');
          assert.equal(lines.filter(line => line.includes('Native 和 JVM 均已连接，Dual 成功')).length, 1, check.name + ' Dual 成功标记必须唯一');
          assert.ok(lines.some(line => line.includes('Indexed ') || line.includes('Kotlin debugger')), check.name + ' 缺少 JVM 原始诊断');
        }
        return after;
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < end);
    assert.deepEqual(after, baseline, '生产清理后资源必须恢复原基线');
    throw new Error('远端资源虽恢复，但本轮清理完成日志缺失');
  }

  subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory('*', {
    createDebugAdapterTracker(session) {
      if (!owned(session)) return undefined;
      return {
        onWillReceiveMessage: message => record(session, 'client-to-adapter', message),
        onDidSendMessage: message => record(session, 'adapter-to-client', message),
        onError: error => record(session, 'error', { error: String(error) }),
        onExit: (code, signal) => record(session, 'exit', { code, signal }),
      };
    },
  }));
  subscriptions.push(vscode.debug.onDidStartDebugSession(session => { if (owned(session)) { sessions.set(session.id, session); events.emit('changed'); } }));
  subscriptions.push(vscode.debug.onDidTerminateDebugSession(session => { if (owned(session)) { sessions.delete(session.id); events.emit('changed'); } }));
  let failure;
  try {
    const extension = vscode.extensions.getExtension('liangjunheng.vscode-android-ide');
    assert.ok(extension); await extension.activate();
    const baseline = snapshot();
    const packageInfo = adb(['shell', 'dumpsys', 'package', spec.packageName]);
    assert.match(packageInfo, /primaryCpuAbi=null/);
    assert.match(packageInfo, /secondaryCpuAbi=null/);
    assert.equal(baseline.pid, spec.pid);
    for (const [mode, side] of [['native', 'root'], ['dual', 'root'], ['dual', 'child']]) {
      const name = `no-abi-${mode}-${side}`;
      const check = { name, mode, side, before: snapshot(), status: 'RUNNING', at: new Date().toISOString() };
      checks.push(check); current = check;
      const from = messages.length;
      const startedAt = Date.now();
      const starting = vscode.debug.startDebugging(vscode.workspace.workspaceFolders[0], {
        name, type: 'android-debug', request: 'attach', mode, serial: spec.serial, pid: spec.pid,
        packageName: spec.packageName, projectRoot: spec.workspace, androidProjectRoot: spec.workspace,
        native: { sdkRoot: spec.sdk, ndkRoot: spec.ndk },
        java: { projectRoot: spec.workspace, sourcePaths: [spec.sources] },
      });
      assert.equal(await Promise.race([starting, new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('startDebugging 超时')), 70000); t.unref(); })]), true);
      const root = await wait('主会话真实连接', () => [...sessions.values()].find(session => session.name === name && connected(from, session)));
      const child = mode === 'dual' ? await wait('JVM 子会话真实连接', () => [...sessions.values()].find(session => session.parentSession?.id === root.id && connected(from, session))) : undefined;
      check.attachedMs = Date.now() - startedAt;
      check.engines = [root, child].filter(Boolean).map(session => ({ id: session.id, type: session.type }));
      assert.deepEqual(check.engines.map(engine => engine.type).sort(), mode === 'dual' ? ['android-jvm', 'lldb'] : ['lldb']);
      check.during = snapshot();
      assert.equal(check.during.pid, spec.pid);
      const threads = await root.customRequest('threads');
      assert.ok(threads.threads.length, 'Native 必须可查询实际线程');
      if (child) assert.ok((await child.customRequest('threads')).threads.length, 'JVM 必须可查询实际线程');
      await (side === 'child' ? child : root).customRequest('disconnect', { terminateDebuggee: false });
      await wait('双端均结束', () => ![...sessions.values()].some(session => session.name === name || session.parentSession?.id === root.id), 20000);
      check.after = await released(baseline, check);
      check.status = 'PASS';
      fs.writeFileSync(output, JSON.stringify({ success: false, checks }, null, 2));
    }
  } catch (error) {
    failure = error;
    if (current) { current.status = 'FAIL'; current.error = String(error.stack || error); }
  } finally {
    for (const session of [...sessions.values()]) {
      try { await session.customRequest('disconnect', { terminateDebuggee: false }); }
      catch (error) { failure ??= error; }
    }
    try { await wait('清理测试会话', () => sessions.size === 0, 20000); }
    catch (error) { failure ??= error; }
    for (const subscription of subscriptions) subscription.dispose();
    log.end(); await logDone;
    try {
      const combined = attachLogs();
      fs.writeFileSync(output + '.attach.log', combined);
      assert.equal(new Set(checks.map(check => check.runId)).size, 3, '每轮必须对应不同的实际运行身份');
      for (const check of checks) assert.equal(roundLogs(check).filter(line => line.includes('资源回收完成')).length, 1, check.name + ' 缺少独立清理结果');
    } catch (error) { failure ??= error; }
    fs.writeFileSync(output, JSON.stringify({ success: !failure && checks.length === 3 && checks.every(item => item.status === 'PASS'), checks, error: failure && String(failure.stack || failure) }, null, 2));
  }
  if (failure) throw failure;
};
