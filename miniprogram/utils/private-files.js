// 只管理本应用创建的临时原图副本，不触碰手机相册。
const prefix = 'campus_private_';
function cleanup() {
  if (!wx.getFileSystemManager || !wx.env) return;
  const fs = wx.getFileSystemManager();
  try {
    for (const name of fs.readdirSync(wx.env.USER_DATA_PATH)) if (name.startsWith(prefix)) {
      try { fs.unlinkSync(`${wx.env.USER_DATA_PATH}/${name}`); } catch (_) { /* 下次启动/退出继续尝试 */ }
    }
  } catch (_) { /* 文件系统暂不可用时不阻止退出 */ }
}
function path(format) {
  const extension = /^[a-z0-9]{1,12}$/.test(format) ? format : 'image';
  return `${wx.env.USER_DATA_PATH}/${prefix}${Date.now()}_${Math.random().toString(36).slice(2)}.${extension}`;
}
function remove(file) { try { wx.getFileSystemManager().unlinkSync(file); } catch (_) {} }
module.exports = { cleanup, path, remove };
