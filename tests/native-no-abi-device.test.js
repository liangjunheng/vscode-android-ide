const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

/**
 * 功能点：无 Native 库、无 APK ABI 的已安装 Kotlin 应用真实 Native/Dual 宿主验收。
 * 受影响对象：当前扩展构建产物、CodeLLDB、JVM JAR、测试应用的原 PID 和本次自有调试资源。
 * 复现路径：设置 ANDROID_NO_ABI_DEVICE_TEST=1、ANDROID_DEBUG_TEST_SERIAL、ANDROID_SDK_ROOT、ANDROID_NDK_ROOT、JAVA_HOME；已安装纯 Kotlin fixture，普通启动后测试。
 * 测试范围：确认 APK 无 lib/*.so；Native 和 Dual 连接；分别从两侧退出；不重装、不强停测试 App；转发/server/部署目录精确恢复。
 * 执行入口：ANDROID_NO_ABI_DEVICE_TEST=1 node --test tests/native-no-abi-device.test.js。
 * 预期结果：真实隔离宿主三轮均通过，原 PID 保持，其他调试资源不受影响。
 * 判据：实际结果 success=true 且宿主 exit=0；关键环境缺失、单侧连接、超时和资源差异均为失败。
 */
test('无 ABI 应用真实 Native 与 Dual 附加和精确回收', { skip: process.env.ANDROID_NO_ABI_DEVICE_TEST !== '1' && '需要显式授权真机测试', timeout: 300000 }, async () => {
  const root = path.resolve(__dirname, '..');
  const serial = process.env.ANDROID_DEBUG_TEST_SERIAL;
  const sdk = process.env.ANDROID_SDK_ROOT;
  const ndk = process.env.ANDROID_NDK_ROOT;
  const javaHome = process.env.JAVA_HOME;
  assert.ok(serial && sdk && ndk && javaHome, '必须指定设备、SDK、NDK 和 JDK');
  const adb = path.join(root, 'resources/platform-tools/win32-x64/adb.exe');
  const code = process.env.VSCODE_PATH || path.join(process.env.LOCALAPPDATA, 'Programs/Microsoft VS Code/Code.exe');
  const packageName = 'dev.androidtools.kotlindebugfixture';
  const directory = fs.mkdtempSync(path.join(root, '.test-artifacts/no-abi-host-'));
  const workspace = path.join(directory, 'workspace');
  const sources = path.join(workspace, 'src');
  fs.mkdirSync(sources, { recursive: true });
  fs.mkdirSync(path.join(workspace, '.vscode'));
  fs.copyFileSync(path.join(root, 'tests/fixtures/android-debugger/kotlin/app/src/main/java/dev/androidtools/kotlindebugfixture/DebugActivity.kt'), path.join(sources, 'DebugActivity.kt'));
  fs.writeFileSync(path.join(workspace, '.vscode/settings.json'), JSON.stringify({ 'android-ide.deviceViewMode': 'hidden', 'android-ide.mirrorVisible': false }));
  // 项目路径使用正式本机 JSON；隔离宿主不写旧 VS Code JDK 设置。
  fs.writeFileSync(path.join(workspace, '.vscode/android-ide.local.json'), JSON.stringify({ sdkPath: sdk, gradleJavaHome: javaHome, debugger: { ndkPath: ndk } }, null, 2));

  /** 功能：执行已授权设备命令；输入参数；输出原始文本，非零退出保留失败；验证：前置与后置断言。 */
  const text = args => execFileSync(adb, ['-s', serial, ...args], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
  assert.equal(text(['get-state']), 'device');
  const pid = Number(text(['shell', 'pidof', '-s', packageName]));
  assert.ok(Number.isSafeInteger(pid) && pid > 0, '测试应用必须已经普通启动');
  const packageInfo = text(['shell', 'dumpsys', 'package', packageName]);
  assert.match(packageInfo, /primaryCpuAbi=null/);
  assert.match(packageInfo, /secondaryCpuAbi=null/);
  const remoteApk = text(['shell', 'pm', 'path', packageName]).split(/\r?\n/);
  assert.equal(remoteApk.length, 1, 'fixture 必须为单一 APK');
  assert.ok(remoteApk[0].startsWith('package:'));
  const apk = path.join(directory, 'fixture.apk');
  text(['pull', remoteApk[0].slice('package:'.length), apk]);
  const jar = path.join(javaHome, 'bin', process.platform === 'win32' ? 'jar.exe' : 'jar');
  const entries = execFileSync(jar, ['tf', apk], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.ok(!entries.split(/\r?\n/).some(item => /^lib\/.*\.so$/.test(item)), 'APK 不得包含 Native 库');
  const baseline = text(['forward', '--list']);
  const spec = path.join(directory, 'spec.json');
  const result = path.join(directory, 'result.json');
  fs.writeFileSync(spec, JSON.stringify({ serial, sdk, ndk, adb, javaHome, packageName, pid, workspace, sources, userData: path.join(directory, 'user-data') }, null, 2));
  const env = { ...process.env, NO_ABI_SPEC: spec, NO_ABI_RESULT: result };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'VSCODE_IPC_HOOK_CLI', 'VSCODE_PID', 'VSCODE_CWD']) delete env[key];
  const child = spawn(code, ['--user-data-dir', path.join(directory, 'user-data'), '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--extensionDevelopmentPath', root, '--extensionTestsPath', path.join(root, 'tests/native-no-abi-host-runner.cjs'), workspace], { env, windowsHide: true });
  child.stdout.on('data', data => fs.appendFileSync(path.join(directory, 'stdout.log'), data));
  child.stderr.on('data', data => fs.appendFileSync(path.join(directory, 'stderr.log'), data));
  let timer;
  try {
    const exit = await new Promise((resolve, reject) => {
      timer = setTimeout(() => { child.kill(); reject(new Error('真实宿主超过 280 秒')); }, 280000);
      child.once('error', reject); child.once('close', resolve);
    });
    assert.ok(fs.existsSync(result), '宿主必须写入实际结果：' + directory);
    const outcome = JSON.parse(fs.readFileSync(result, 'utf8'));
    assert.equal(outcome.success, true, JSON.stringify({ directory, outcome }));
    assert.equal(exit, 0, '真实宿主必须正常退出');
    assert.equal(Number(text(['shell', 'pidof', '-s', packageName])), pid);
    assert.equal(text(['forward', '--list']), baseline);
    console.log('无 ABI 真机证据：' + result);
  } finally { clearTimeout(timer); if (child.exitCode === null) child.kill(); }
});
