'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../miniprogram');
const app = JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8'));

test('按需注入的各页面有显式配置，依赖能在冷加载时同步注册Page且不依赖网络或登录', () => {
  assert.equal(app.lazyCodeLoading, 'requiredComponents');
  assert.equal(app.entryPagePath, app.pages[0]);
  assert.equal(new Set(app.pages).size, app.pages.length);
  for (const route of app.pages) {
    const config = JSON.parse(fs.readFileSync(path.join(root, route + '.json'), 'utf8'));
    assert.deepEqual(config.usingComponents, {}, route);
    assert.notEqual(config.component, true, route);
    const definitions = [], cache = new Map();
    const context = vm.createContext({
      Page: definition => definitions.push(definition),
      wx: new Proxy({}, { get: (_target, key) => { throw Error(`页面注册阶段调用了wx.${String(key)}`); } })
    });
    function load(file) {
      assert(file.startsWith(root + path.sep), '依赖不能离开小程序源码目录');
      if (cache.has(file)) return cache.get(file).exports;
      const module = { exports: {} }; cache.set(file, module);
      const factory = vm.runInContext(`(function(require,module,exports){${fs.readFileSync(file, 'utf8')}\n})`, context, { filename: file });
      factory(request => {
        assert(request.startsWith('.'), `非本地依赖：${request}`);
        return load(path.resolve(path.dirname(file), request + '.js'));
      }, module, module.exports);
      return module.exports;
    }
    load(path.join(root, route + '.js'));
    assert.equal(definitions.length, 1, route + '必须同步注册且只注册一次');
    assert.equal(typeof definitions[0], 'object');
    assert.ok(fs.readFileSync(path.join(root, route + '.wxml'), 'utf8').includes('<view'));
  }
});
