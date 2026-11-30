const messages = {
  DOWNLOAD_DOMAIN: '下载域名尚未生效，请退出后打开最新版本；仍失败请联系店铺。',
  DOWNLOAD_UNAVAILABLE: '原图下载通道暂未就绪，请稍后重试。',
  DOWNLOAD_DENIED: '本次读取验证未通过，请重新打开订单后重试。',
  DOWNLOAD_EXPIRED: '本次读取授权已到期，请重试；原图未被修改。',
  SESSION_INVALID: '登录已失效，请重新登录。',
  DIRECT_EXPIRED: '本次上传授权已到期，请点击重新上传，原图无需压缩。',
  DIRECT_AUTH: '本次上传授权未通过，请点击重新上传；若仍失败请联系商家。',
  DIRECT_DOMAIN: '上传域名校验未通过，请退出后扫码打开最新预览；仍失败请联系商家。',
  TRANSFER_LIMIT: '当前微信的传输通道未能接收分段，请重新打开新版小程序后重试，无需压缩原图。',
  FILE_RANGE: '未能按原始字节完整读取照片，请重新选择后重试；无需压缩原图。',
  FILE_IO: '本机处理照片失败，请重试；原图仍在，可将下面的步骤和代码反馈给店铺。',
  FILE_TIMEOUT: '本机处理照片超时，请保持小程序在前台后重试。',
  FILE_STORAGE: '触及微信本机文件空间或单文件限制，请退出后重新打开再试；原图未被修改。',
  FILE_API_UNAVAILABLE: '当前微信暂不支持所需文件读取能力，请升级微信后重试，无需压缩原图。',
  NETWORK_ERROR: '网络连接未完成，请检查网络后重试。',
  CLOUD_ERROR: '上传或读取服务暂不可用，请稍后重试。',
  DOWNLOAD_INTEGRITY: '照片传输未完整，请重试；已保存的原图不会被修改。'
};
function failure(code, action, counts = {}) {
  const error = new Error(messages[code] || messages.CLOUD_ERROR); error.code = code;
  // 只保留动作/规范错误码/长度，不记录SDK原文、文件路径、身份、凭证或内容。
  const diagnostic = { action: /^[a-zA-Z.]{1,40}$/.test(action) ? action : 'unknown', code };
  for (const key of ['expectedBytes', 'actualBytes', 'requestBytes', 'platformCode']) if (Number.isSafeInteger(counts[key])) diagnostic[key] = counts[key];
  error.details = diagnostic;
  if (typeof console !== 'undefined' && console.warn) console.warn('[transfer]', diagnostic);
  return error;
}
function cloudFailure(error, action, requestBytes) {
  const raw = String(error?.errMsg || error?.message || '');
  return failure(/data exceed max size|exceed.*size|payload.*large/i.test(raw) ? 'TRANSFER_LIMIT'
    : /timeout|network|连接|超时/i.test(raw) ? 'NETWORK_ERROR' : 'CLOUD_ERROR', action, { requestBytes });
}
function fileFailure(error, action) {
  const platformCode = Number(error?.errCode);
  const raw = String(error?.errMsg || error?.message || '');
  const storage = platformCode === 1300202 || /maximum size of the file storage limit is exceeded|no space left on device|file storage quota exceeded/i.test(raw);
  return failure(storage ? 'FILE_STORAGE' : 'FILE_IO', action, { platformCode });
}
function message(error) {
  if (['FILE_IO', 'FILE_TIMEOUT', 'FILE_STORAGE', 'FILE_API_UNAVAILABLE'].includes(error?.code)) {
    const steps = { writeFile: 'W1', appendFile: 'W2', stat: 'S1', readFile: 'R1', open: 'O1', read: 'R2', write: 'W3', close: 'C1', getFileInfo: 'S2' };
    const step = steps[error.details?.action], code = error.details?.platformCode;
    return messages[error.code] + (step ? `（步骤 ${step}${Number.isSafeInteger(code) ? `，代码 ${code}` : ''}）` : '');
  }
  if (messages[error?.code]) return messages[error.code];
  const raw = String(error?.message || error?.errMsg || '');
  if (/data exceed max size|payload.*large/i.test(raw)) return messages.TRANSFER_LIMIT;
  if (/callId|trace:|cloud\.|:fail|requestID/i.test(raw)) return messages.CLOUD_ERROR;
  return raw || '操作失败，请重试';
}
module.exports = { failure, cloudFailure, fileFailure, message };
