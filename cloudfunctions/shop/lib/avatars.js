'use strict';
const { PhotoTransfer } = require('./transfer');
// 同样的逐块会话/完整性校验，不与打印照片集合、原件路径或份数混用。
class AvatarTransfer extends PhotoTransfer {
  constructor(context, io) {
    super(context, io); this.collection = 'avatars'; this.partsCollection = 'avatarParts'; this.storageRoot = 'avatar-parts';
  }
  result(p) { const { photoId, ...meta } = super.result(p); return { avatarId: photoId, ...meta }; }
  invoke(action, input) { return super.invoke(action.replace(/^avatar\./, 'photo.'), { ...input, photoId: input.avatarId }); }
}
module.exports = { AvatarTransfer };
