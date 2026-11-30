const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

const source = transformSync(fs.readFileSync(path.join(__dirname, '../src/scrcpy/mirrorController.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;

// 功能：在隔离环境执行真实投屏控制器，不复制其逻辑。
// 输入：测试替换的 VS Code、传输及可选计时器；输出：控制器模块的导出。
// 验证：node --test tests/view-idle.test.js tests/mirror-interaction.test.js tests/device-view-mode.test.js。
module.exports = function loadMirrorController(deps) {
  const module = { exports: {} };
  const imports = {
    vscode: deps.vscode,
    '../sdk': deps['./sdk'],
    './scrcpy': deps['./scrcpy/scrcpy'],
    './emulatorGrpc': deps['./scrcpy/emulatorGrpc'],
    './skin': deps['./scrcpy/skin'],
  };
  vm.runInNewContext(source, {
    process, console, Buffer, AbortController, Uint8Array, setTimeout, clearTimeout, setInterval, clearInterval,
    ...deps,
    module, exports: module.exports,
    require: id => Object.hasOwn(imports, id) ? imports[id] : Object.hasOwn(deps, id) ? deps[id] : id === './captureClipboard' ? {} : require(id),
  });
  return module.exports;
};
