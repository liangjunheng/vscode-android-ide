const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { transformSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const entry = path.join(root, 'src/android-debugger/native-debugger/upstream/src/android.ts');
const bounded = { timeout: 5000 };
const packageName = 'com.example.app';
const abi = 'arm64-v8a';

/**
 * 功能点：当前 Android Native 运行时的显式 ADB、APK 包名和独占 lldb-server 生命周期。
 * 受影响对象：getDeviceAdb、getPackageNameFromApk、startLldbServer 及其 ADB/SubProcess 边界。
 * 复现路径：内存转换并执行完整生产模块，注入设备、工具链、分片 PID 回执及部署/停止/删除错误。
 * 测试范围：单次传输、随机独占路径、完整行回执、earlyExit、精确 PID 归属、实际退出屏障、幂等回收和错误保留。
 * 执行入口：Node.js >= 22 执行 node --test tests/native-runtime.test.js；每例五秒，模拟启动最多一秒。
 * 预期结果：不运行外部进程、不编译设备程序、不连接设备；PID 回执仅证明进程创建，连接成功由后续 CodeLLDB 确认。
 * 判据：断言真实导出结果、完整命令、错误身份和资源顺序；取消由 adapter 层负责，不重复覆盖，未执行不视为通过。
 */

/**
 * 功能：加载真实生产模块，仅模拟模块外部边界，不改写被测函数。
 * 输入：当前测试上下文，用于登记模拟启动计时器的收尾；每例独立持有设备和资源状态。
 * 输出：真实 API、显式工具链及可控 ADB 状态；未知依赖直接报错，禁止落入真实设备或进程实现。
 * 验证：本文件全部运行时用例；transformSync 和 VM 均只操作内存，不生成构建文件。
 */
function loadAndroidRuntime(t) {
  const state = {
    clients: [], calls: [], hooks: {}, messages: [], warnings: [], processes: [],
    files: new Set(), directories: new Set(), remoteProcesses: new Map(),
    started: Promise.withResolvers(), autoReceipt: true, autoExitOnTerm: true,
    sdkAdb: 'sdk/platform-tools/adb', sdkError: undefined,
    apkInfo: { name: packageName }, apkError: undefined, findError: undefined,
    startError: undefined, ownershipError: new Error('Native process ownership changed'),
  };
  const toolchain = { sdkRoot: 'explicit-sdk', ndkRoot: 'explicit-ndk', adb: 'explicit-adb' };
  const device = { udid: 'exact-serial', state: 'device' };

  /**
   * 功能：模拟唯一一个 ADB 请求及其独立退出事件，绝不创建宿主进程。
   * 输入：生产传入的 shell 参数；输出可分片馈送的启动检测器、运行状态及显式退出控制。
   * 验证：完整行回执、earlyExit、未获回执的自有 stop 和收到回执后的实际退出屏障用例。
   */
  class MemorySubProcess extends EventEmitter {
    constructor(args, backend) {
      super();
      this.args = args;
      this.backend = backend;
      this.pid = 4101 + state.processes.length;
      this.isRunning = false;
      this.startup = Promise.withResolvers();
      this.startupSettled = false;
      this.stopCalls = 0;
      this.command = args[1];
      this.identity = /ANDROID_LLDB_PROCESS_([0-9a-f]{32})/.exec(this.command)?.[1];
      this.serverPath = /; exec ([^ ]+) platform /.exec(this.command)?.[1];
      this.marker = 'ANDROID_LLDB_PROCESS_' + this.identity;
      state.processes.push(this);
    }

    /** 功能：启动内存检测器；输入生产检测器和期限；输出有界启动等待，不模拟监听或附加成功；验证：全部启动用例。 */
    start(detector, timeout) {
      state.calls.push(['start', this, timeout]);
      this.detector = detector;
      this.isRunning = true;
      state.remoteProcesses.set(this.pid, { commandLine: this.command, process: this });
      this.timer = setTimeout(() => this.finishStartup(new Error('内存 SubProcess 等待 PID 回执超时')), 1000);
      state.started.resolve(this);
      Promise.resolve().then(async () => {
        if (state.startError) throw state.startError;
        await state.hooks.start?.(this);
        if (state.autoReceipt && this.isRunning) this.feed(`${this.marker}\t${this.pid}\n`);
      }).catch(error => this.finishStartup(error));
      return this.startup.promise;
    }

    /** 功能：一次性结算模拟启动并释放期限；输入可选原始错误；输出启动承诺；验证：启动成功、失败与无回执边界。 */
    finishStartup(error) {
      if (this.startupSettled) return;
      this.startupSettled = true;
      clearTimeout(this.timer);
      if (error) this.startup.reject(error);
      else this.startup.resolve();
    }

    /** 功能：向真实检测器馈送一片输出；输入 stdout/stderr；输出检测结果，检测异常原样拒绝启动；验证：回执分片及 stderr 用例。 */
    feed(stdout, stderr = '') {
      this.emit('output', stdout, stderr);
      if (this.startupSettled) return false;
      try {
        const accepted = this.detector(stdout, stderr);
        if (accepted) this.finishStartup();
        return accepted;
      } catch (error) {
        this.finishStartup(error);
        return false;
      }
    }

    /** 功能：显式发出实际退出边界；输入退出码；输出运行状态与 exit 事件，不用 stop 请求代替退出；验证：earlyExit 和停止屏障。 */
    exit(code = 0) {
      if (!this.isRunning) return;
      this.isRunning = false;
      state.remoteProcesses.delete(this.pid);
      clearTimeout(this.timer);
      state.calls.push(['exit', this, code]);
      this.emit('exit', code, null);
    }

    /** 功能：只停止本实例拥有的 ADB 请求；输入无；输出退出或原始停止错误；验证：未获 PID 回执及启动清理多错用例。 */
    async stop() {
      this.stopCalls++;
      state.calls.push(['stop', this]);
      await state.hooks.stop?.(this);
      this.exit();
    }
  }

  /** 功能：提供生产实际调用的 ADB 边界；输入显式构造参数；输出独立客户端，不提供旧枚举/准备接口；验证：本文件全部 API 用例。 */
  class MemoryAdb {
    constructor(options) {
      this.options = options;
      state.clients.push(this);
    }

    /** 功能：记录生产选择的确切设备；输入设备对象；输出本客户端绑定状态；验证：getDeviceAdb 用例。 */
    setDevice(selected) { this.device = selected; }

    /** 功能：模拟 APK 元数据边界；输入原样路径；输出配置元数据或原始错误；验证：包名解析用例。 */
    async getApkInfo(apk) {
      state.calls.push(['apk', apk, this]);
      if (state.apkError) throw state.apkError;
      return state.apkInfo;
    }

    /** 功能：模拟单文件传输及部分失败产物；输入源/目标；输出传输结算记录；验证：部署顺序及 push 回滚用例。 */
    async push(source, target) {
      state.calls.push(['push', source, target, this]);
      state.files.add(target);
      await state.hooks.push?.(source, target);
      state.calls.push(['pushDone', target]);
    }

    /**
     * 功能：模拟生产部署、归属检查/TERM 和精确目录删除三种 shell 边界。
     * 输入：生产完整命令；输出独占资源变化或原始边界错误；未知命令直接失败，不执行 shell。
     * 验证：部署由 assertNativeDeployment 精确断言；停止用例独立断言完整归属命令及退出后删除顺序。
     */
    async shell(command) {
      state.calls.push(['shell', command, this]);
      if (command.includes('mkdir -p')) {
        const directory = /mkdir -p ([^ ]+)/.exec(command)[1];
        const target = /cat > ([^ ]+)/.exec(command)[1];
        const temporary = /&& cat ([^ ]+) \|/.exec(command)[1];
        state.directories.add(directory);
        state.files.add(target);
        await state.hooks.copy?.(command);
        state.files.delete(temporary);
        state.calls.push(['copyDone', directory]);
        return '';
      }
      if (command.includes('if [ -e ')) {
        if (state.hooks.ready) return state.hooks.ready(command);
        const process = state.processes.find(process => command.includes(process.serverPath.slice(0, -'/lldb-server'.length)));
        return /--listen unix-abstract:\/\/([^ ]+)/.exec(process.command)[1];
      }
      if (command.includes('kill -TERM')) {
        const pid = Number(/kill -TERM (\d+)/.exec(command)[1]);
        const serverPath = /case "\$command" in \*([^*]+)\*\)/.exec(command)[1];
        const remote = state.remoteProcesses.get(pid);
        // 模拟 PID 被复用后的拒绝；真正的归属约束另由完整生产命令断言，不由 mock 自证。
        if (remote && !remote.commandLine.includes(serverPath)) throw state.ownershipError;
        await state.hooks.terminate?.(pid, command);
        state.calls.push(['termDone', pid]);
        if (state.autoExitOnTerm && remote) remote.process.exit();
        return '';
      }
      if (command.includes('rm -rf')) {
        await state.hooks.remove?.(command);
        const directory = /rm -rf ([^ ]+)/.exec(command)[1];
        const temporary = /rm -f ([^ ]+)/.exec(command)[1];
        state.directories.delete(directory);
        for (const file of state.files) if (file.startsWith(directory + '/') || file === temporary) state.files.delete(file);
        state.calls.push(['removeDone', directory]);
        return '';
      }
      throw new Error('禁止未声明的内存 ADB 命令：' + command);
    }

    /** 功能：建立内存 SubProcess；输入生产参数；输出受本客户端拥有的实例；验证：只创建一次 shell 请求。 */
    createSubProcess(args) {
      state.calls.push(['createSubProcess', Array.from(args), this]);
      return new MemorySubProcess(args, this);
    }
  }

  const module = { exports: {} };
  const code = transformSync(fs.readFileSync(entry, 'utf8'), { loader: 'ts', format: 'cjs', sourcefile: entry }).code;
  vm.runInNewContext(code, {
    module, exports: module.exports, AggregateError,
    setTimeout(callback, delay) {
      if (delay === 30000) { state.expireListening = callback; return undefined; }
      return setTimeout(callback, delay);
    }, clearTimeout,
    console: { warn: (...values) => state.warnings.push(values) },
    require(id) {
      if (id === 'node:crypto') return require('node:crypto');
      if (id === 'node:timers/promises') return require(id);
      if (id === 'appium-adb') return { ADB: MemoryAdb };
      if (id === '../../../../sdk') return {
        adbPath() {
          state.calls.push(['adbPath']);
          if (state.sdkError) throw state.sdkError;
          return state.sdkAdb;
        },
      };
      if (id === '../../nativeToolchain') return {
        findLldbServer(ndk, selectedAbi) {
          state.calls.push(['findLldbServer', ndk, selectedAbi]);
          if (state.findError) throw state.findError;
          return 'ndk/lldb-server';
        },
      };
      throw new Error('禁止加载未声明的运行时依赖：' + id);
    },
  }, { filename: entry, timeout: 1000 });
  t.after(() => {
    // 即使用例断言失败或提前退出，也不得遗留模拟启动计时器拖住测试脚本。
    for (const process of state.processes) clearTimeout(process.timer);
  });
  return { api: module.exports, state, toolchain, device };
}

/** 功能：通过现役六参数 API 启动；输入独立运行时、诊断与取消信号；输出原生监听回执确认后的句柄；验证：全部 Native 生命周期用例。 */
function startNative(runtime, diagnostic = message => runtime.state.messages.push(message), signal = new AbortController().signal) {
  runtime.backend ??= runtime.api.getDeviceAdb(runtime.device, runtime.toolchain);
  return runtime.api.startLldbServer(runtime.backend, packageName, abi, runtime.toolchain, diagnostic, signal);
}

/** 功能：让当前微任务及边界回调完成；输入无；输出一次事件循环让步，不用睡眠推测完成；验证：部署/退出屏障和分片回执用例。 */
function flushBoundary() {
  return new Promise(resolve => setImmediate(resolve));
}

/** 功能：记录承诺是否结算；输入待观察承诺；输出时机状态，不替换其结果；验证：全部门闩未释放断言。 */
function observe(promise) {
  const result = { settled: false };
  promise.then(() => { result.settled = true; }, () => { result.settled = true; });
  return result;
}

/** 功能：提取嵌套聚合错误的原始对象；输入生产错误；输出保序叶子列表；验证：部署、启动、停止和删除多错身份断言。 */
function leafErrors(error) {
  return error instanceof AggregateError ? Array.from(error.errors).flatMap(leafErrors) : [error];
}

/** 功能：读取本轮精确删除命令；输入独占部署记录；输出不可波及其他运行的命令；验证：全部成功及失败回收用例。 */
function removalCommand(deployment) {
  return `run-as ${packageName} rm -rf ${deployment.directory} && rm -f ${deployment.temporary}`;
}

/** 功能：构造预期完整归属检查及 TERM 命令；输入进程与独占路径；输出仅命中精确 PID 的命令；验证：停止、PID 复用及隔离用例。 */
function terminationCommand(process) {
  return `run-as ${packageName} sh -c 'if [ -d /proc/${process.pid} ]; then command=$(tr "\\000" " " < /proc/${process.pid}/cmdline) || exit; case "$command" in *${process.serverPath}*) kill -TERM ${process.pid} ;; *) printf "Native process ownership changed: ${process.pid}\\n" >&2; exit 1 ;; esac; fi'`;
}

/**
 * 功能：校验一次成功部署的完整命令、单次传输和先后依赖，不假定随机 identity 的具体值。
 * 输入：本次启动的调用切片；输出独占目录、暂存路径、socket 和进程。
 * 验证：单次部署、回执语义、停止屏障及两个存活会话隔离用例。
 */
function assertNativeDeployment(calls) {
  const pushes = calls.filter(call => call[0] === 'push');
  assert.equal(pushes.length, 1);
  const push = pushes[0];
  assert.equal(push[1], 'ndk/lldb-server');
  const identity = /^\/data\/local\/tmp\/android-debug-([0-9a-f]{32})$/.exec(push[2])?.[1];
  assert.ok(identity, '部署必须使用独占的随机 identity');
  const temporary = push[2];
  const directory = `/data/data/${packageName}/android-debug/${identity}`;
  const serverPath = directory + '/lldb-server';
  const socket = `/${packageName}/platform-${identity}.sock`;
  const shells = calls.filter(call => call[0] === 'shell');
  assert.ok(shells.length >= 2, '必须在部署后检查原生监听回执');
  assert.equal(shells[0][1], `run-as ${packageName} mkdir -p ${directory} && cat ${temporary} | run-as ${packageName} sh -c 'cat > ${serverPath} && chmod 700 ${serverPath}' && rm -f ${temporary}`);
  const starts = calls.filter(call => call[0] === 'start');
  assert.equal(starts.length, 1);
  const process = starts[0][1];
  assert.equal(starts[0][2], 30000);
  assert.equal(process.backend, push[3]);
  assert.equal(process.identity, identity);
  assert.equal(process.serverPath, serverPath);
  assert.equal(process.args[0], 'shell');
  assert.equal(process.command, `run-as ${packageName} sh -c 'printf "ANDROID_LLDB_PROCESS_${identity}\\t%d\\n" "$$"; exec ${serverPath} platform --listen unix-abstract://${socket} --socket-file ${directory}/listening'`);
  const pushed = calls.find(call => call[0] === 'pushDone');
  const copied = calls.find(call => call[0] === 'copyDone');
  assert.ok(pushed); assert.ok(copied);
  assert.ok(calls.indexOf(push) < calls.indexOf(pushed));
  assert.ok(calls.indexOf(pushed) < calls.indexOf(shells[0]));
  assert.ok(calls.indexOf(shells[0]) < calls.indexOf(copied));
  assert.ok(calls.indexOf(copied) < calls.indexOf(starts[0]));
  return { identity, temporary, directory, serverPath, socket, process };
}

/** 功能：确认清理完全释放本内存设备；输入边界状态；输出空资源断言；验证：成功清理用例，清理失败不使用此判据。 */
function assertReleased(state) {
  assert.equal(state.files.size, 0);
  assert.equal(state.directories.size, 0);
  assert.equal(state.remoteProcesses.size, 0);
}

// 功能：显式设备和工具链不得触发枚举、缓存或二次启动 ADB；验证：对象身份、构造选项与零额外边界调用。
test('getDeviceAdb 仅使用本轮工具链绑定确切设备且每次独立', bounded, t => {
  const { api, state, device, toolchain } = loadAndroidRuntime(t);
  const first = api.getDeviceAdb(device, toolchain);
  const secondToolchain = { sdkRoot: 'other-sdk', ndkRoot: 'other-ndk', adb: 'other-adb' };
  const secondDevice = { udid: 'other-exact-serial', state: 'device' };
  const second = api.getDeviceAdb(secondDevice, secondToolchain);
  const again = api.getDeviceAdb(device, toolchain);
  assert.notEqual(first, second); assert.notEqual(first, again);
  assert.equal(first.device, device); assert.equal(second.device, secondDevice);
  assert.equal(first.options.sdkRoot, toolchain.sdkRoot);
  assert.equal(first.options.executable.path, toolchain.adb);
  assert.deepEqual(Array.from(first.options.executable.defaultArgs), []);
  assert.equal(second.options.sdkRoot, secondToolchain.sdkRoot);
  assert.equal(second.options.executable.path, secondToolchain.adb);
  assert.equal(state.clients.length, 3);
  assert.deepEqual(state.calls, []);
});

// 功能：APK 查询只依赖 SDK ADB；验证：原样路径、真实返回值、每次新建客户端且不查找 NDK。
test('getPackageNameFromApk 原样查询显式路径且不要求 NDK', bounded, async t => {
  const { api, state } = loadAndroidRuntime(t);
  assert.equal(await api.getPackageNameFromApk('app with space.apk'), packageName);
  assert.equal(state.clients[0].options.executable.path, state.sdkAdb);
  assert.equal(state.clients[0].options.sdkRoot, undefined);
  assert.deepEqual(Array.from(state.clients[0].options.executable.defaultArgs), []);
  assert.deepEqual(state.calls.map(call => call.slice(0, 2)), [['adbPath'], ['apk', 'app with space.apk']]);
  state.apkInfo = { name: 'com.other.app' };
  assert.equal(await api.getPackageNameFromApk('other.apk'), 'com.other.app');
  assert.equal(state.clients.length, 2);
  assert.notEqual(state.clients[0], state.clients[1]);
  assert.equal(state.calls.some(call => call[0] === 'findLldbServer'), false);
});

// 功能：包名缺失/类型错误不得变成成功空值；验证：缺失错误含路径，SDK 和解析原始错误不被覆盖。
test('APK 元数据缺失及 SDK 解析错误按现役契约传播', bounded, async t => {
  const { api, state } = loadAndroidRuntime(t);
  for (const info of [{}, { name: undefined }, { name: null }, { name: 42 }]) {
    state.apkInfo = info;
    await assert.rejects(api.getPackageNameFromApk('missing.apk'), /APK package name is missing: missing\.apk/);
  }
  // 生产只约束 name 为字符串，不额外引入测试专属的非空名称规则。
  state.apkInfo = { name: '' };
  assert.equal(await api.getPackageNameFromApk('empty-name.apk'), '');
  const apkError = new Error('APK inspection failed');
  state.apkError = apkError;
  await assert.rejects(api.getPackageNameFromApk(''), error => error === apkError);
  assert.equal(state.calls.at(-1)[1], '', '空路径同样交给现役 APK 解析边界，不调用旧短路接口');
  const sdkError = new Error('SDK ADB unavailable');
  state.sdkError = sdkError;
  const clientsBefore = state.clients.length;
  await assert.rejects(api.getPackageNameFromApk('broken.apk'), error => error === sdkError);
  assert.equal(state.clients.length, clientsBefore);
});

// 功能：包名必须先通过 shell 安全校验；验证：非法输入不查找服务文件、不传输、不创建进程。
test('Native 拒绝不合法包名且没有设备副作用', bounded, async t => {
  const runtime = loadAndroidRuntime(t);
  const backend = runtime.api.getDeviceAdb(runtime.device, runtime.toolchain);
  for (const name of ['com.app;id', 'com.app\nother', '', 'com.app/other', 'single', 'com..app']) {
    await assert.rejects(runtime.api.startLldbServer(backend, name, abi, runtime.toolchain, () => {}, new AbortController().signal), /valid package name/);
  }
  assert.deepEqual(runtime.state.calls, []);
});

// 功能：本地 lldb-server 选择失败不应分配远端资源；验证：原始异常和显式 NDK/ABI 参数。
test('Native 使用传入 NDK 和 ABI 且保留本地查找失败', bounded, async t => {
  const runtime = loadAndroidRuntime(t);
  const failure = new Error('NDK server unavailable');
  runtime.state.findError = failure;
  await assert.rejects(startNative(runtime), error => error === failure);
  assert.deepEqual(runtime.state.calls, [['findLldbServer', runtime.toolchain.ndkRoot, abi]]);
  assertReleased(runtime.state);
});

// 功能：单次 push 完成才能复制，复制完成才能启动；验证：两个独立门闩与完整命令，不再断言二次传输。
test('Native 单次传输和复制严格结算后才启动', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  const push = Promise.withResolvers(), copy = Promise.withResolvers();
  const pushing = Promise.withResolvers(), copying = Promise.withResolvers();
  state.hooks.push = async () => { pushing.resolve(); await push.promise; };
  state.hooks.copy = async () => { copying.resolve(); await copy.promise; };
  const pending = startNative(runtime), observed = observe(pending);
  await pushing.promise;
  assert.equal(observed.settled, false);
  assert.equal(state.calls.some(call => call[0] === 'shell' || call[0] === 'start'), false);
  push.resolve(); await copying.promise;
  assert.equal(observed.settled, false);
  assert.equal(state.processes.length, 0);
  assert.equal(state.files.size, 2, '复制未结算时保留暂存文件和部分目标文件');
  copy.resolve();
  const server = await pending;
  const deployment = assertNativeDeployment(state.calls);
  assert.equal(server.socket, deployment.socket);
  assert.deepEqual(Array.from(state.files), [deployment.serverPath]);
  await server.stop();
  assertReleased(state);
});

// 功能：回执按完整行解析，身份不符和未结束行均不得通过；验证：逐片等待，完整 CRLF 才返回句柄，不称为连接成功。
test('Native PID 回执分片必须完整成行且仅表示进程已创建', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  state.autoReceipt = false;
  const pending = startNative(runtime), observed = observe(pending);
  const process = await state.started.promise;
  assert.equal(process.feed('普通输出\nANDROID_LLDB_PROCESS_other\t999\n'), false);
  const receipt = `${process.marker}\t${process.pid}`;
  const split = Math.floor(process.marker.length / 2);
  assert.equal(process.feed(receipt.slice(0, split)), false);
  assert.equal(process.feed(receipt.slice(split, -1)), false);
  await flushBoundary(); assert.equal(observed.settled, false);
  assert.equal(process.feed(receipt.slice(-1)), false);
  assert.equal(process.feed('\r'), false);
  await flushBoundary(); assert.equal(observed.settled, false);
  assert.equal(process.feed('\n'), true);
  const server = await pending;
  const deployment = assertNativeDeployment(state.calls);
  assert.equal(server.socket, deployment.socket);
  assert.deepEqual(Object.keys(server).sort(), ['socket', 'stop']);
  assert.ok(state.messages.some(message => message.includes(`监听已就绪：PID=${process.pid}；socket=${server.socket}`)));
  assert.equal(state.messages.some(message => /附加成功|连接成功/.test(message)), false);
  await server.stop();
  assert.ok(state.calls.some(call => call[0] === 'shell' && call[1] === terminationCommand(process)));
  assert.equal(process.stopCalls, 0);
  assertReleased(state);
});

/**
 * 功能点：PID 与监听屏障严格分离；仅原生 socket-file 匹配才交付配置。
 * 受影响对象：startLldbServer、prepareNativeConnection 及本轮 server 回收。
 * 复现路径：先交付完整 PID，挂起真实回执读取；分别释放匹配/错误回执、取消或提前退出。
 * 测试范围：PID不就绪、错socket、读取错误、取消、退出与精确TERM/删除；不执行调试连接重试。
 * 执行入口：node --test tests/native-runtime.test.js。
 * 预期结果：监听未确认时Promise不完成，失败保留首因且本轮资源回收。
 * 判据：门闩前后结算状态、日志、错误身份、退出和删除顺序符合断言。
 */
for (const ending of ['ready', 'wrong', 'read-error', 'cancel', 'exit', 'timeout']) test('Native PID 后等待原生监听回执：' + ending, bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  const gate = Promise.withResolvers(), reading = Promise.withResolvers();
  const controller = new AbortController();
  const reason = new Error('用户取消监听等待');
  const readError = new Error('原生回执读取拒绝');
  state.hooks.ready = async command => { reading.resolve(); return gate.promise; };
  const pending = startNative(runtime, message => state.messages.push(message), controller.signal), observed = observe(pending);
  const rejected = ending === 'ready' ? undefined : assert.rejects(pending, error => {
    if (ending === 'read-error') assert.equal(error, readError);
    else if (ending === 'cancel') assert.equal(error, reason);
    else if (ending === 'timeout') assert.match(error.message, /did not publish.*30000ms/);
    else assert.match(error.message, ending === 'wrong' ? /Invalid Native listening receipt/ : /Native server exited/);
    return true;
  });
  await reading.promise; await flushBoundary();
  assert.equal(observed.settled, false, '完整PID不能充当监听回执');
  const process = state.processes[0];
  if (ending === 'ready') {
    gate.resolve(/--listen unix-abstract:\/\/([^ ]+)/.exec(process.command)[1]);
    const server = await pending;
    assert.ok(state.messages.some(message => message.includes('监听已就绪')));
    await server.stop();
  } else {
    if (ending === 'wrong') gate.resolve('/another-run/socket');
    if (ending === 'read-error') gate.reject(readError);
    if (ending === 'cancel') controller.abort(reason);
    if (ending === 'exit') process.exit(17);
    if (ending === 'timeout') state.expireListening();
    await rejected;
    gate.resolve('');
  }
  assertReleased(state);
});

// 功能：本轮完整但无效的 PID 回执必须拒绝；验证：空值、非整数、非正值及溢出，只停止自有 ADB 请求后回滚。
test('Native 非法完整 PID 回执拒绝且不猜测设备 PID', bounded, async t => {
  for (const value of ['', '0', '-1', '1.5', '42suffix', '9007199254740992']) {
    const runtime = loadAndroidRuntime(t), { state } = runtime;
    state.autoReceipt = false;
    const pending = startNative(runtime);
    const rejected = assert.rejects(pending, /Invalid Native process ownership receipt/);
    const process = await state.started.promise;
    process.feed(`${process.marker}\t${value}\n`);
    await rejected;
    assert.equal(process.stopCalls, 1);
    assert.equal(state.calls.some(call => call[0] === 'termDone'), false);
    assertReleased(state);
  }
});

// 功能：stderr 使启动失败，但清理方式取决于是否已读到完整 PID；验证：有回执精确 TERM，无回执仅自有 stop。
test('Native 启动 stderr 保留错误并按回执选择自有停止方式', bounded, async t => {
  for (const hasReceipt of [false, true]) {
    const runtime = loadAndroidRuntime(t), { state } = runtime;
    state.autoReceipt = false;
    const pending = startNative(runtime);
    const rejected = assert.rejects(pending, /Native server startup failed: permission denied/);
    const process = await state.started.promise;
    process.feed(hasReceipt ? `${process.marker}\t${process.pid}\n` : '', 'permission denied');
    await rejected;
    assert.equal(process.stopCalls, hasReceipt ? 0 : 1);
    assert.equal(state.calls.filter(call => call[0] === 'termDone').length, hasReceipt ? 1 : 0);
    if (hasReceipt) assert.ok(state.calls.some(call => call[0] === 'shell' && call[1] === terminationCommand(process)));
    assertReleased(state);
  }
});

// 功能：提前 exit 中断未完成的启动等待；验证：无回执、半行回执都不重复 stop 已退出进程，直接清理独占目录。
test('Native 无回执或半行回执时 earlyExit 立即拒绝并清理', bounded, async t => {
  for (const partial of [false, true]) {
    const runtime = loadAndroidRuntime(t), { state } = runtime;
    state.autoReceipt = false;
    const pending = startNative(runtime);
    const rejected = assert.rejects(pending, /Native server exited: 7/);
    const process = await state.started.promise;
    if (partial) process.feed(`${process.marker}\t${process.pid}`);
    process.exit(7);
    await rejected;
    assert.equal(process.stopCalls, 0);
    assert.equal(state.calls.some(call => call[0] === 'termDone'), false);
    assertReleased(state);
  }
});

// 功能：完整回执先结算而紧接着 exit，不能返回已退出服务；验证：同轮回执/退出竞态和回滚，不伪造监听成功。
test('Native 收到完整 PID 后立即退出仍拒绝启动', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  state.autoReceipt = false;
  const pending = startNative(runtime);
  // 跨 VM 的承诺调度可能由 earlyExit 或启动后的 exited 检查先观察到退出，两条路径都必须拒绝。
  const rejected = assert.rejects(pending, /Native server exited(?:: 9| before debugger connection)/);
  const process = await state.started.promise;
  process.feed(`${process.marker}\t${process.pid}\n`);
  process.exit(9);
  await rejected;
  assert.equal(process.stopCalls, 0);
  assertReleased(state);
});

// 功能：传输和复制错误保留原始对象，删除再失败时聚合两错；验证：部分产物回滚、无进程创建，清理失败不假报释放。
test('Native push 或 copy 失败及 remove 双错均完整保留', bounded, async t => {
  for (const stage of ['push', 'copy']) {
    for (const failRemove of [false, true]) {
      const runtime = loadAndroidRuntime(t), { state } = runtime;
      const primary = new Error(stage + ' failed'), cleanup = new Error('remove failed');
      state.hooks[stage] = async () => { throw primary; };
      if (failRemove) state.hooks.remove = async () => { throw cleanup; };
      await assert.rejects(startNative(runtime), error => {
        if (failRemove) assert.deepEqual(leafErrors(error), [primary, cleanup]);
        else assert.equal(error, primary);
        return true;
      });
      const push = state.calls.find(call => call[0] === 'push');
      const identity = push[2].slice('/data/local/tmp/android-debug-'.length);
      const deployment = { temporary: push[2], directory: `/data/data/${packageName}/android-debug/${identity}` };
      assert.equal(state.calls.filter(call => call[0] === 'shell' && call[1] === removalCommand(deployment)).length, 1);
      assert.equal(state.processes.length, 0);
      if (failRemove) assert.ok(state.files.size > 0);
      else assertReleased(state);
    }
  }
});

// 功能：未获回执的启动拒绝只停止自有 SubProcess；验证：单错、stop 双错、remove 双错的原始身份及安全清理边界。
test('Native 无回执启动失败保留 start stop remove 错误且不扫描其他进程', bounded, async t => {
  for (const cleanupStage of ['none', 'stop', 'remove']) {
    const runtime = loadAndroidRuntime(t), { state } = runtime;
    const primary = new Error('start failed'), cleanup = new Error(cleanupStage + ' failed');
    state.startError = primary;
    if (cleanupStage !== 'none') state.hooks[cleanupStage] = async () => { throw cleanup; };
    await assert.rejects(startNative(runtime), error => {
      if (cleanupStage === 'none') assert.equal(error, primary);
      else assert.deepEqual(leafErrors(error), [primary, cleanup]);
      return true;
    });
    const process = state.processes[0];
    assert.equal(process.stopCalls, 1);
    assert.equal(state.calls.some(call => call[0] === 'termDone'), false);
    const removals = state.calls.filter(call => call[0] === 'shell' && call[1].includes('rm -rf'));
    assert.equal(removals.length, cleanupStage === 'stop' ? 0 : 1, '停止失败不得删除仍可能在运行的文件');
    if (cleanupStage === 'none') assertReleased(state);
    else assert.ok(state.files.has(process.serverPath));
  }
});

// 功能：未获回执时，自有 stop 未结算不得删除；验证：门闩期间仍等待，停止完成后删除错误与启动错误均保留。
test('Native 无回执回滚等待自有 stop 结算并保留后续删除错误', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  const primary = new Error('start failed before receipt'), cleanup = new Error('remove failed after stop');
  const stopGate = Promise.withResolvers(), stopping = Promise.withResolvers();
  state.startError = primary;
  state.hooks.stop = async () => { stopping.resolve(); await stopGate.promise; };
  state.hooks.remove = async () => { throw cleanup; };
  const pending = startNative(runtime), observed = observe(pending);
  const rejected = assert.rejects(pending, error => {
    assert.deepEqual(leafErrors(error), [primary, cleanup]);
    return true;
  });
  await stopping.promise; await flushBoundary();
  assert.equal(observed.settled, false);
  assert.equal(state.processes[0].isRunning, true);
  assert.equal(state.calls.some(call => call[0] === 'shell' && call[1].includes('rm -rf')), false);
  stopGate.resolve(); await rejected;
  assert.equal(state.processes[0].stopCalls, 1);
  assert.equal(state.processes[0].isRunning, false);
  const exitIndex = state.calls.findIndex(call => call[0] === 'exit');
  const removeIndex = state.calls.findIndex(call => call[0] === 'shell' && call[1].includes('rm -rf'));
  assert.ok(exitIndex >= 0 && removeIndex > exitIndex);
  assert.ok(state.files.has(state.processes[0].serverPath));
});

// 功能：已记录 PID 后的启动错误再遇 TERM 错误，必须保留两错且不删文件；验证：不回落到自有 stop，不掩盖权限错误。
test('Native 回执后启动失败与精确 TERM 失败均保留', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  state.autoReceipt = false;
  const terminateError = new Error('TERM permission failed');
  state.hooks.terminate = async () => { throw terminateError; };
  const pending = startNative(runtime);
  const rejected = assert.rejects(pending, error => {
    const errors = leafErrors(error);
    assert.equal(errors.length, 2);
    assert.match(errors[0].message, /Native server startup failed: failed to exec/);
    assert.equal(errors[1], terminateError);
    return true;
  });
  const process = await state.started.promise;
  process.feed(`${process.marker}\t${process.pid}\n`, 'failed to exec');
  await rejected;
  assert.equal(process.stopCalls, 0);
  assert.equal(state.calls.some(call => call[0] === 'shell' && call[1].includes('rm -rf')), false);
  assert.ok(state.files.has(process.serverPath));
});

// 功能：TERM 请求成功不等于实际 exit；验证：完整 cmdline 唯一路径核对、精确 PID、退出屏障、并发/重复 stop 共享同一承诺。
test('Native stop 核对唯一 serverPath 并等待实际 exit 后才删除', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  state.autoExitOnTerm = false;
  const terminated = Promise.withResolvers();
  state.hooks.terminate = async () => { terminated.resolve(); };
  const server = await startNative(runtime);
  const deployment = assertNativeDeployment(state.calls);
  const stopping = server.stop(), observed = observe(stopping);
  assert.equal(server.stop(), stopping);
  await terminated.promise; await flushBoundary();
  assert.equal(observed.settled, false);
  assert.equal(deployment.process.isRunning, true);
  assert.ok(state.files.has(deployment.serverPath));
  assert.equal(state.calls.some(call => call[0] === 'shell' && call[1].includes('rm -rf')), false);
  assert.ok(state.calls.some(call => call[0] === 'shell' && call[1] === terminationCommand(deployment.process)));
  assert.equal(deployment.process.stopCalls, 0);
  deployment.process.exit();
  await stopping;
  assert.equal(server.stop(), stopping);
  const exitIndex = state.calls.findIndex(call => call[0] === 'exit');
  const removeIndex = state.calls.findIndex(call => call[0] === 'shell' && call[1] === removalCommand(deployment));
  assert.ok(exitIndex < removeIndex);
  assert.equal(state.calls.filter(call => call[0] === 'termDone').length, 1);
  assert.equal(state.calls.filter(call => call[0] === 'removeDone').length, 1);
  assertReleased(state);
});

// 功能：PID 被其他命令复用时拒绝终止和删除；验证：原始归属错误、未发 TERM、无回落 stop 及幂等失败。
test('Native stop 拒绝归属变化的 PID 并保留独占文件', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  const server = await startNative(runtime);
  const deployment = assertNativeDeployment(state.calls);
  state.remoteProcesses.get(deployment.process.pid).commandLine = '/data/data/com.other.app/other/lldb-server';
  const stopping = server.stop();
  await assert.rejects(stopping, error => {
    assert.deepEqual(leafErrors(error), [state.ownershipError]);
    return true;
  });
  assert.equal(server.stop(), stopping);
  assert.ok(state.calls.some(call => call[0] === 'shell' && call[1] === terminationCommand(deployment.process)));
  assert.equal(state.calls.some(call => call[0] === 'termDone' || call[0] === 'removeDone'), false);
  assert.equal(deployment.process.stopCalls, 0);
  assert.ok(state.files.has(deployment.serverPath));
  assert.equal(state.remoteProcesses.size, 1);
});

// 功能：成功启动后已自然 exit 的服务只删本轮文件；验证：不再次 TERM、不自有 stop，earlyExit 拒绝已由启动 race 观察。
test('Native 已自然退出的服务 stop 不重复终止进程', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  const server = await startNative(runtime);
  const deployment = assertNativeDeployment(state.calls);
  deployment.process.exit(0);
  await server.stop();
  assert.equal(deployment.process.stopCalls, 0);
  assert.equal(state.calls.some(call => call[0] === 'termDone'), false);
  assertReleased(state);
});

// 功能：停止权限错误或退出后删除错误不可吞掉；验证：错误身份、停止失败不删文件、失败承诺幂等而不隐式重试。
test('Native stop 与 remove 各自失败时保持错误及资源状态', bounded, async t => {
  for (const stage of ['terminate', 'remove']) {
    const runtime = loadAndroidRuntime(t), { state } = runtime;
    const server = await startNative(runtime);
    const deployment = assertNativeDeployment(state.calls);
    const failure = new Error(stage + ' failed');
    state.hooks[stage] = async () => { throw failure; };
    const stopping = server.stop();
    await assert.rejects(stopping, error => {
      assert.deepEqual(leafErrors(error), [failure]);
      return true;
    });
    assert.equal(server.stop(), stopping);
    assert.equal(deployment.process.stopCalls, 0);
    assert.ok(state.files.has(deployment.serverPath));
    assert.equal(deployment.process.isRunning, stage === 'terminate');
    assert.equal(state.calls.filter(call => call[0] === 'shell' && call[1] === removalCommand(deployment)).length, stage === 'remove' ? 1 : 0);
  }
});

// 功能：诊断输出错误只产生 W 日志，不影响资源状态；验证：部署、启动、stdout/stderr、停止及原始诊断错误。
test('Native 诊断回调异常不阻断启动和资源回收', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  const failure = new Error('模拟 Output 不可用');
  const server = await startNative(runtime, () => { throw failure; });
  const deployment = assertNativeDeployment(state.calls);
  deployment.process.emit('output', '服务 stdout', '服务 stderr');
  await server.stop();
  assert.ok(state.warnings.length >= 6);
  assert.ok(state.warnings.every(values => String(values[0]).startsWith('W:') && values[1] === failure));
  assertReleased(state);
});

// 功能：同设备同包两个存活运行使用随机独占目录/socket；验证：各自单次部署，停止第二个不影响首个进程和文件。
test('Native 连续启动使用独占随机 identity 且只回收自己的运行', bounded, async t => {
  const runtime = loadAndroidRuntime(t), { state } = runtime;
  const first = await startNative(runtime);
  const firstDeployment = assertNativeDeployment(state.calls);
  const boundary = state.calls.length;
  const second = await startNative(runtime);
  const secondDeployment = assertNativeDeployment(state.calls.slice(boundary));
  assert.notEqual(firstDeployment.identity, secondDeployment.identity);
  assert.notEqual(firstDeployment.temporary, secondDeployment.temporary);
  assert.notEqual(firstDeployment.directory, secondDeployment.directory);
  assert.notEqual(first.socket, second.socket);
  assert.equal(state.clients.length, 1, 'startLldbServer 必须复用调用方传入的 backend');
  assert.equal(state.files.size, 2);
  assert.equal(state.directories.size, 2);
  assert.equal(state.remoteProcesses.size, 2);
  await second.stop();
  assert.equal(state.files.size, 1);
  assert.ok(state.files.has(firstDeployment.serverPath));
  assert.equal(firstDeployment.process.isRunning, true);
  assert.equal(secondDeployment.process.isRunning, false);
  assert.equal(state.remoteProcesses.size, 1);
  const removals = state.calls.filter(call => call[0] === 'shell' && call[1].includes('rm -rf'));
  assert.deepEqual(removals.map(call => call[1]), [removalCommand(secondDeployment)]);
  assert.ok(state.calls.some(call => call[0] === 'shell' && call[1] === terminationCommand(secondDeployment.process)));
  await first.stop();
  assert.equal(firstDeployment.process.stopCalls, 0);
  assert.equal(secondDeployment.process.stopCalls, 0);
  assert.equal(state.calls.filter(call => call[0] === 'termDone').length, 2);
  assertReleased(state);
});
