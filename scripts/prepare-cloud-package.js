'use strict';
// 生成可审阅的Linux部署产物，不部署、不读取凭证、不删除任何目录。
const fs = require('node:fs'); const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const build = path.join(root, '.local', `cloud-package-${Date.now()}`); const dest = path.join(build, 'shop');
fs.mkdirSync(dest, { recursive: true });
for (const name of ['index.js', 'package.json', 'package-lock.json', 'lib', 'vendor']) fs.cpSync(path.join(root, 'cloudfunctions/shop', name), path.join(dest, name), { recursive: true });
// npm_execpath is supplied by `npm run cloud:prepare`; invoke its JS entry without shell quoting.
if (!process.env.npm_execpath) throw new Error('请从项目根目录执行 npm run cloud:prepare');
const install = spawnSync(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts',
  '--os=linux', '--cpu=x64', '--libc=glibc', '--registry=https://registry.npmjs.org'], { cwd: dest, stdio: 'inherit' });
if (install.status !== 0) throw new Error('Linux依赖安装失败，未生成部署配置');
const audit = spawnSync(process.execPath, [process.env.npm_execpath, 'audit', '--omit=dev', '--audit-level=high',
  '--registry=https://registry.npmjs.org'], { cwd: dest, stdio: 'inherit' });
if (audit.status !== 0) throw new Error('依赖审计未通过，未生成部署配置');
const sharpLib = path.join(dest, 'node_modules/@img/sharp-linux-x64/lib');
if (!fs.existsSync(sharpLib) || !fs.readdirSync(sharpLib).some(name => name.endsWith('.node'))) {
  throw new Error('缺少Linux sharp二进制，未生成部署配置');
}
const config = JSON.parse(fs.readFileSync(path.join(root, 'cloudbaserc.json')));
config.functionRoot = path.relative(root, build).replace(/\\/g, '/');
config.functions[0].installDependency = false; config.functions[0].ignore = [];
fs.writeFileSync(path.join(build, 'cloudbaserc.json'), JSON.stringify(config, null, 2));
fs.writeFileSync(path.join(root, '.local', 'cloud-package-path.txt'), build);
console.log(build);
console.log('已生成Linux部署产物；尚未部署。使用此目录中的cloudbaserc.json审阅和部署。');
