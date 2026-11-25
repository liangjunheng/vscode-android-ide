/**
 * 功能点：扩展完整资源编译入口、构建前检查和各模式的许可汇总契约。
 * 受影响对象：esbuild.js、package scripts、第三方许可通知及正式 Android 调试清单。
 * 复现路径：Node>=22，VM 替换 esbuild/fs/资源检查，分别传入普通、watch、production 参数；不运行真实编译或资源程序。
 * 测试范围：compile/watch 聚合完整资源；各模式等待资源检查后安装许可插件；资源或许可缺失、构建失败严格阻断。
 * 执行入口：node --test tests/native-build.test.js；也由 npm test 发现。
 * 预期结果：全部编译模式检查完整资源并输出 Native/JVM/Gradle 许可，无业务工程解析。
 * 判据：资源检查未完成便编译、任一模式漏许可插件、缺资源仍编译或许可缺失伪成功均失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const root = path.resolve(__dirname, '..');

/** 功能：隔离加载调试清单导出；输入真实 TypeScript 声明与 startup 夹具；输出配置 API，未声明依赖立即失败；验证：下方既有清单断言，不启动调试。 */
function loadAndroidDebugConfigurations() {
  const module = { exports: {} };
  const startup = require('./debug-startup-loader.cjs')();
  const source = transformSync(fs.readFileSync(path.join(root, 'src/android-debugger/index.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  vm.runInNewContext(source, { module, exports: module.exports, AbortController, console, require(id) {
    if (id === './startup') return startup;
    if (id === 'vscode') return {
      workspace: { getConfiguration: () => ({ get: () => [] }) },
      window: { showQuickPick: async items => items[0] },
    };
    if (id === './autoConfig') return { omitAuto: config => ({ ...config }) };
    throw new Error('调试清单禁止加载额外依赖：' + id);
  } });
  return module.exports;
}

/** 功能：隔离 esbuild、许可与资源检查；输入缺失许可路径、参数、资源检查和构建故障替身；输出可结算的完成 Promise 与调用记录；验证：全部依赖替身化，不执行资源或编译进程。 */
function buildFixture(missingLicense = false, argv = ['--production'], verify = async () => {}, buildFailure) {
  const source = fs.readFileSync(path.join(root, 'esbuild.js'), 'utf8');
  const builds = [], contexts = [], writes = new Map(), checks = [], errors = [], exits = [];
  const native = fs.readFileSync(path.join(root, 'src/android-debugger/native-debugger/upstream/LICENSE'), 'utf8');
  const jvm = fs.readFileSync(path.join(root, 'src/android-debugger/jvm-debugger/upstream/LICENSE'), 'utf8');
  const completed = vm.runInNewContext(source, { process: { argv, cwd: () => root, exit(code) { exits.push(code); } }, console: { ...console, error(error) { errors.push(error); } }, require(id) {
    if (id === 'node:path') return path;
    if (id === 'esbuild') return {
      build(options) { builds.push(options); return buildFailure ? Promise.reject(buildFailure) : Promise.resolve(); },
      context(options) {
        const context = { options, watched: false };
        contexts.push(context);
        return Promise.resolve({ watch() { context.watched = true; return buildFailure ? Promise.reject(buildFailure) : Promise.resolve(); } });
      },
    };
    if (id === 'node:fs') return {
      readFileSync(file) {
        assert.ok([ 'src/android-debugger/native-debugger/upstream/LICENSE', 'src/android-debugger/jvm-debugger/upstream/LICENSE', 'resources/gradle-tooling-LICENSE.txt' ].includes(file), file);
        if (missingLicense === true || missingLicense === file) throw new Error('license missing: ' + file);
        if (file === 'resources/gradle-tooling-LICENSE.txt') return 'Gradle Tooling API license';
        return file.includes('jvm-debugger') ? jvm : native;
      },
      writeFileSync(file, content) { writes.set(file, content); },
    };
    if (id === './scripts/verify-extension-resources.cjs') return { async verifyExtensionResources(...args) { checks.push(args); await verify(); } };
    if (id === './scripts/build-notices.cjs') return { buildBundledNotices(cwd, metas) { assert.equal(cwd, root); assert.equal(metas.length, 1); return { text: 'runtime notices', packages: [] }; } };
    throw new Error('扩展编译禁止加载额外构建或项目依赖：' + id);
  } });
  return { builds, contexts, writes, native, jvm, checks, errors, exits, completed };
}

/** 功能：各模式必须等待资源检查并汇总完整许可；输入可控资源屏障；输出 bundle/watch 及许可；验证：不执行真实资源检查、构建或文件写入。 */
test('all compilation modes await resources and include debugger and Gradle licenses', async () => {
  for (const argv of [[], ['--watch'], ['--production']]) {
    let release;
    const ready = new Promise(resolve => { release = resolve; });
    const f = buildFixture(false, argv, () => ready);
    assert.equal(f.checks.length, 1);
    assert.deepEqual(Array.from(f.checks[0]), []);
    assert.equal(f.builds.length, 0);
    assert.equal(f.contexts.length, 0);
    release();
    await f.completed;
    const watching = argv.includes('--watch');
    const options = watching ? f.contexts[0].options : f.builds[0];
    assert.equal(f.builds.length, watching ? 0 : 1);
    assert.equal(f.contexts.length, watching ? 1 : 0);
    if (watching) assert.equal(f.contexts[0].watched, true);
    assert.deepEqual(Array.from(options.entryPoints), ['src/extension.ts']);
    assert.deepEqual(Array.from(options.external), ['vscode', 'sharp']);
    assert.equal(options.plugins.length, 1);
    assert.equal(options.metafile, true);
    assert.equal(options.minify, argv.includes('--production'));
    assert.equal(options.sourcemap, !argv.includes('--production'));
    assert.ok(f.jvm.includes('Copyright (c) 2026 Parth Kansara'));
    let complete;
    options.plugins[0].setup({ onEnd(callback) { complete = callback; } });
    complete({ errors: [], metafile: { inputs: {} } });
    assert.equal(f.writes.get(path.join('dist', 'THIRD_PARTY_NOTICES.txt')), 'runtime notices\n## Android Native Debugger\n\n' + f.native + '\n## Kotlin/Java JVM Debugger\n\n' + f.jvm + '\n## Gradle Tooling API\n\nGradle Tooling API license');
    assert.deepEqual(JSON.parse(f.writes.get(path.join('dist', 'runtime-js-dependencies.json'))), { schemaVersion: 1, packages: [] });
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.exits, []);
  }
});

/** 功能：资源检查失败阻断所有编译模式；输入原始检查错误；输出退出码 1 且无编译或写入；验证：错误不被转换或吞掉。 */
test('resource failures prevent bundles and watch contexts in every mode', async () => {
  for (const argv of [[], ['--watch'], ['--production']]) {
    const failure = new Error('resources incomplete');
    const f = buildFixture(false, argv, async () => { throw failure; });
    await f.completed;
    assert.equal(f.checks.length, 1);
    assert.equal(f.builds.length, 0);
    assert.equal(f.contexts.length, 0);
    assert.equal(f.writes.size, 0);
    assert.deepEqual(f.errors, [failure]);
    assert.deepEqual(f.exits, [1]);
  }
});

/** 功能：bundle 或 watch Promise 拒绝必须结算为失败；输入每种模式的原错误；输出错误与退出码且无许可写入，不遗留未结算 Promise。 */
test('bundle and watch failures preserve the original error and exit status', async () => {
  for (const argv of [[], ['--watch'], ['--production']]) {
    const failure = new Error('isolated esbuild failure');
    const f = buildFixture(false, argv, async () => {}, failure);
    await f.completed;
    assert.deepEqual(f.errors, [failure]);
    assert.deepEqual(f.exits, [1]);
    assert.equal(f.writes.size, 0);
    assert.equal(f.checks.length, 1);
    assert.equal(f.builds.length, argv.includes('--watch') ? 0 : 1);
    assert.equal(f.contexts.length, argv.includes('--watch') ? 1 : 0);
  }
});

/** 功能：全部模式的构建错误、metadata 和每份许可缺失均不得伪成功；输入回调故障；输出明确错误或零写入。 */
test('notices preserve strict build metadata and missing license failures in every mode', async () => {
  for (const argv of [[], ['--watch'], ['--production']]) {
    for (const missing of [false, 'src/android-debugger/native-debugger/upstream/LICENSE', 'src/android-debugger/jvm-debugger/upstream/LICENSE', 'resources/gradle-tooling-LICENSE.txt']) {
      const f = buildFixture(missing, argv);
      await f.completed;
      const options = argv.includes('--watch') ? f.contexts[0].options : f.builds[0];
      let complete;
      options.plugins[0].setup({ onEnd(callback) { complete = callback; } });
      complete({ errors: [new Error('bundle failed')] });
      assert.equal(f.writes.size, 0);
      assert.throws(() => complete({ errors: [] }), /Missing runtime dependency/);
      if (missing) {
        assert.throws(() => complete({ errors: [], metafile: {} }), /license missing/);
        assert.equal(f.writes.size, 0);
      }
    }
  }
});

/** 功能点：正式 Android 调试清单与资源构建入口契约。
 * 受影响对象：package.json、index.ts 内置配置与 JVM attach 描述。
 * 复现路径：读取清单并隔离加载配置 API，不启动编译、调试器或设备。
 * 测试范围：仅两个正式类型、六个模板、自动 PID/符号发现、canonical ABI 断言及无旧变量或本机 JVM launch 字段。
 * 执行入口：node --test tests/native-build.test.js；也由 npm test 发现。
 * 预期结果：资源脚本和强制 CodeLLDB 依赖不变，配置只暴露核心 JVM 主会话与 Native 子会话入口。
 * 判据：清单、运行时模板及以下字段全集断言一致，旧兼容入口不存在。
 */
test('manifest exposes only core Android debug configurations and real extension entry', () => {
  const p = require('../package.json');
  assert.equal(p.main, './dist/extension.js');
  assert.match(fs.readFileSync(path.join(root, 'src/extension.ts'), 'utf8'), /export function activate\(/);
  assert.equal(p.activationEvents.includes('*'), false);
  assert.equal(p.activationEvents.length, 10);
  assert.ok(p.activationEvents.includes('workspaceContains:settings.gradle'));
  for (const type of ['android-debug', 'android-jvm']) {
    assert.ok(p.activationEvents.includes('onDebugResolve:' + type));
    assert.ok(p.activationEvents.includes('onDebugDynamicConfigurations:' + type));
  }
  assert.ok(p.activationEvents.every(event => !/android-tools|lldb/.test(event)));
  assert.equal(p.contributes.viewsContainers.activitybar[0].when, undefined);
  assert.equal(p.contributes.viewsContainers.panel[0].when, undefined);
  assert.equal(p.contributes.views.androidTools[0].when, undefined);
  assert.equal(p.contributes.views.androidLogcat[0].when, undefined);
  assert.equal(p.contributes.menus.commandPalette, undefined);
  assert.deepEqual(p.contributes.debuggers.map(d => d.type), ['android-jvm', 'android-debug']);
  for (const contribution of p.contributes.debuggers) assert.equal(contribution.variables, undefined);
  assert.doesNotMatch(JSON.stringify(p.contributes), /android-tools\.|androidTarget|androidMode|androidAbiMap|command:(?:abi|mappedAbi|pickAndroidProcess)/);
  assert.deepEqual(p.extensionDependencies, ['vadimcn.vscode-lldb']);
  assert.equal(p.scripts['build:jvm'], 'node scripts/build-jvm-debugger.cjs');
  assert.equal(p.scripts['test:jvm'], 'node scripts/test-jvm-debugger.cjs');
  assert.equal(p.scripts['build:gradle-tooling'], 'node scripts/build-gradle-tooling.cjs');
  assert.equal(p.scripts['build:resources'], 'npm run build:jvm && npm run build:gradle-tooling && node scripts/verify-extension-resources.cjs');
  assert.equal(p.scripts.compile, 'npm run build:resources && node esbuild.js');
  assert.equal(p.scripts.build, 'npm run compile');
  assert.equal(p.scripts.watch, 'npm run build:resources && node esbuild.js --watch');
  assert.equal(p.scripts['vscode:prepublish'], 'npm run typecheck && npm run build:resources && node esbuild.js --production && node scripts/verify-core-runtime.cjs');
  const jvm = p.contributes.debuggers[0];
  assert.deepEqual(jvm.configurationSnippets, []);
  assert.equal(jvm.initialConfigurations, undefined);
  const parent = p.contributes.debuggers.find(debuggerContribution => debuggerContribution.type === 'android-debug');
  const names = [
    'Android: Native Debug Launch', 'Android: Native Debug Attach',
    'Android: JVM Debug Launch', 'Android: JVM Debug Attach',
    'Android: Dual(Native and JVM) Debug Launch', 'Android: Dual(Native and JVM) Debug Attach',
  ];
  assert.deepEqual(parent.initialConfigurations.map(config => config.name), names);
  assert.deepEqual(parent.configurationSnippets.map(snippet => snippet.label), names);
  const runtime = loadAndroidDebugConfigurations();
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.getAndroidDebugConfigurations().map(config => [config.name, config.mode, config.request]))), parent.initialConfigurations.map(config => [config.name, config.mode, config.request]));
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.getAndroidDebugConfigurations())), parent.initialConfigurations);
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.getAndroidDebugConfigurations().map(config => config.type))), parent.initialConfigurations.map(config => config.type));
  assert.equal(runtime.findAndroidDebugConfiguration().name, names[0]);
  assert.equal(runtime.findAndroidDebugConfiguration(undefined, true).name, names[0]);
  assert.equal(parent.variables, undefined);
  assert.deepEqual(Object.keys(jvm.configurationAttributes), ['attach']);
  const canonicalAbis = ['armeabi', 'armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64'];
  const localJvmLaunchFields = ['mainClass', 'classPaths', 'modulePaths', 'vmArgs', 'args', 'cwd', 'env'];
  for (const field of localJvmLaunchFields) assert.equal(jvm.configurationAttributes.attach.properties[field], undefined);
  for (const request of ['attach', 'launch']) {
    const properties = parent.configurationAttributes[request].properties;
    assert.deepEqual(properties.mode.enum, ['native', 'java', 'dual']);
    assert.deepEqual(Object.keys(properties.native.properties).sort(), ['sdkRoot', 'ndkRoot', 'abiSupported', 'abi', 'symbolSearchPaths'].sort());
    assert.deepEqual(properties.native.properties.abi.enum, ['auto', ...canonicalAbis]);
    assert.deepEqual(properties.native.properties.abiSupported.items.enum, canonicalAbis);
    assert.equal(properties.native.properties.abiSupported.minItems, 1);
    assert.equal(properties.native.properties.abiSupported.default, undefined);
    assert.equal(properties.native.properties.abiMap, undefined);
    for (const field of localJvmLaunchFields) assert.equal(properties.java.properties[field], undefined);
    assert.ok(properties.java.properties.type); assert.equal(properties.java.properties.type.const, 'android-jvm');
    for (const field of ['name', 'sourcePaths', 'projectRoot', 'hostName', 'port']) assert.ok(properties.java.properties[field]);
    assert.ok(properties.projectRoot);
    assert.ok(properties.sourcePaths);
    assert.ok(properties.resumeProcess);
  }
  const expectedModes = ['native', 'native', 'java', 'java', 'dual', 'dual'];
  const expectedRequests = ['launch', 'attach', 'launch', 'attach', 'launch', 'attach'];
  const expectedBodyNames = ['Native Debug Launch', 'Native Debug Attach', 'JVM Debug Launch', 'JVM Debug Attach', 'Dual Debug Launch', 'Dual Debug Attach'];
  parent.configurationSnippets.forEach((snippet, index) => {
    const body = snippet.body;
    assert.equal(body.type, 'android-debug'); assert.equal(body.mode, expectedModes[index]); assert.equal(body.request, expectedRequests[index]);
    assert.equal(body.name, expectedBodyNames[index]);
    assert.equal(body.target, 'select'); assert.ok(body.name); assert.equal(body.name.startsWith('Android:'), false);
    if (body.mode === 'native' || body.mode === 'dual') {
      assert.ok(body.native); assert.equal(body.native.abi, undefined); assert.deepEqual(body.native.symbolSearchPaths, []);
    }
    if (body.mode === 'java' || body.mode === 'dual') {
      assert.deepEqual(body.java.type, 'android-jvm'); assert.ok(body.java.name); assert.ok(body.java.sourcePaths?.length);
      assert.equal(body.java.port, undefined); assert.equal(body.java.hostName, undefined); assert.equal(body.java.preLaunchTask, undefined); assert.deepEqual(body.java.adapterJvmArgs, []);
    }
    if (body.request === 'launch') {
      assert.ok(body.apkPath); assert.ok(body.packageName); assert.ok(body.launchActivity);
    } else {
      assert.equal(body.apkPath, undefined); assert.equal(body.launchActivity, undefined);
      assert.equal(body.processId, undefined); assert.equal(body.pid, 'auto');
    }
  });
  const snippetText = JSON.stringify(parent.configurationSnippets);
  assert.doesNotMatch(snippetText, /\$\{command:|merged_native_libs|\$\{\d+\|/);
  for (const config of parent.initialConfigurations) {
    assert.equal(config.type, 'android-debug'); assert.equal(config.target, 'auto');
    assert.doesNotMatch(JSON.stringify(config), /\$\{command:|merged_native_libs/);
    if (config.native) assert.deepEqual(config.native.symbolSearchPaths, []);
    if (config.request === 'attach') { assert.equal(config.pid, 'auto'); assert.equal(config.processId, undefined); }
  }
  assert.match(snippetText, /\$\{\d+:app\}/); assert.ok(snippetText.includes('com.example.app'));
  for (const snippet of parent.configurationSnippets) {
    for (const value of [snippet.body.apkPath, ...(snippet.body.native?.symbolSearchPaths ?? []), ...(snippet.body.java?.sourcePaths ?? [])].filter(Boolean)) {
      assert.ok(value.startsWith('^"\\${workspaceFolder}/'), value);
      assert.equal(/\$\{\d+:\^/.test(value), false, value);
    }
  }
  assert.deepEqual(p.contributes.languages, [{ id: 'kotlin', aliases: ['Kotlin', 'kotlin'], extensions: ['.kt', '.kts'] }]);
  const launch = JSON.parse(fs.readFileSync(path.join(root, '.vscode/launch.json'), 'utf8'));
  assert.equal(launch.configurations[0].preLaunchTask, 'npm: compile'); assert.equal(p.scripts.compile, 'npm run build:resources && node esbuild.js');
  assert.equal(fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8').includes('kotlin-debug-adapter.jar'), false);
});

/** Git按现有opaque-payload规则保留锁定源码和许可证字节，不使用工作区换行伪装提交成功。 */
test('Git attributes preserve upstream source and supplemental license bytes', () => {
  const {execFileSync}=require('node:child_process');
  const paths=['resources/licenses/WTFPL-2.0/legalcode.txt','src/android-debugger/native-debugger/upstream/source/src/android.ts','src/android-debugger/native-debugger/upstream/LICENSE'];
  const output=execFileSync('git',['check-attr','text','--',...paths],{cwd:root,encoding:'utf8'});
  for(const file of paths) assert.ok(output.includes(file+': text: unset'),file);
});
