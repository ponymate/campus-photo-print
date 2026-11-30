'use strict';
const fs = require('node:fs'); const path = require('node:path'); const cp = require('node:child_process');
const root = path.resolve(__dirname, '..'); const issues = []; let count = 0;
function walk(dir) { return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => ['node_modules', '.git', '.local'].includes(e.name) ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]); }
for (const file of walk(root)) {
  if (file.endsWith('.js')) { count++; const result = cp.spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' }); if (result.status) issues.push(result.stderr); }
  if (file.endsWith('.json')) { try { JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { issues.push(`无效JSON: ${file}`); } }
  if (file.endsWith('.wxml') && /wx:(?:if|elif|for)="(?!\{\{)/.test(fs.readFileSync(file, 'utf8'))) issues.push(`动态模板条件缺少数据绑定: ${file}`);
}
const config = JSON.parse(fs.readFileSync(path.join(root, 'miniprogram/app.json')));
for (const page of config.pages) for (const ext of ['.js', '.json', '.wxml']) if (!fs.existsSync(path.join(root, 'miniprogram', page + ext))) issues.push(`页面缺失: ${page}${ext}`);
if (!config.pages.includes(config.entryPagePath)) issues.push('启动页面未在pages中注册');
if (fs.readFileSync(path.join(root, 'cloudfunctions/shop/lib/domain.js'), 'utf8') !== fs.readFileSync(path.join(root, 'miniprogram/utils/domain.js'), 'utf8')) issues.push('共享份数与金额模块不一致，请运行 npm run sync');
if (fs.readFileSync(path.join(root, 'cloudfunctions/shop/lib/transfer-protocol.js'), 'utf8') !== fs.readFileSync(path.join(root, 'miniprogram/utils/transfer-protocol.js'), 'utf8')) issues.push('共享传输预算模块不一致，请运行 npm run sync');
console.log(`检查${count}个JavaScript文件和${config.pages.length}个原生页面；问题${issues.length}项。`);
if (issues.length) { console.error(issues.join('\n')); process.exitCode = 1; }
