'use strict';
// 微信setData支持数组下标/对象路径，并同步更新this.data。
module.exports = (data, patch) => {
  for (const [path, value] of Object.entries(patch)) {
    const keys = path.replace(/\[(\d+)\]/g, '.$1').split('.'); let target = data;
    for (let i = 0; i < keys.length - 1; i++) target = target[keys[i]] ||= /^\d+$/.test(keys[i + 1]) ? [] : {};
    target[keys.at(-1)] = value;
  }
};
