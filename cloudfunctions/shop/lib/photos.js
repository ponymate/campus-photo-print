'use strict';
const crypto = require('node:crypto');
const { requireThat: check, BusinessError } = require('./domain');

async function inspectPhoto(buffer) {
  const sharp = require('sharp');
  try {
    // 全像素解码到空设备，跳过订单不使用的stats熵/锐度等计算。
    // 该输出立即丢弃；返回的metadata/hash以及封存内容仍来自原始字节。
    const decoder = sharp(buffer, { failOn: 'error' });
    const metadata = await decoder.metadata();
    try {
      await decoder.png({ compressionLevel: 0, adaptiveFiltering: false }).toFile(require('node:os').devNull);
    } catch (_) {
      // 保留原解码能力：输出转换或空设备受限时仍须通过原完整解码。
      await sharp(buffer, { failOn: 'error' }).stats();
    }
    check(metadata.width > 0 && metadata.height > 0, 'UNREADABLE_PHOTO', '无法读取照片尺寸');
    const hash = crypto.createHash('sha256');
    if (typeof buffer === 'string') for await (const chunk of require('node:fs').createReadStream(buffer)) hash.update(chunk);
    else hash.update(buffer);
    return { readable: true, width: metadata.width, height: metadata.height, format: metadata.format, hash: hash.digest('hex') };
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    throw new BusinessError('UNREADABLE_PHOTO', '当前图片读取能力无法处理此照片（可能损坏、格式或资源限制），请更换或联系商家');
  }
}
module.exports = { inspectPhoto };
