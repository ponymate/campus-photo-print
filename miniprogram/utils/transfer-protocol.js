'use strict';
// 应用传输预算，不是微信硬上限，也不限制照片总大小。保留旧存储布局。
const CHUNK_SIZE = 64 * 1024;
const LEGACY_CHUNK_SIZE = 512 * 1024;
const MAX_JSON_BYTES = 96 * 1024;
function jsonBytes(value) {
  const text = JSON.stringify(value); let bytes = 0;
  for (const character of text) { const cp = character.codePointAt(0); bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4; }
  return bytes;
}
module.exports = { CHUNK_SIZE, LEGACY_CHUNK_SIZE, MAX_JSON_BYTES, jsonBytes };
