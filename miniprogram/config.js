// 填非秘密的云环境ID后使用 cloud 模式；本地验证改 mode 为 local。
// 不在小程序端放商户密钥、AppSecret或管理员名单。
module.exports = { mode: 'local', directUpload: true, binaryDownload: true,
  binaryDownloadUrl: 'https://example-env.ap-shanghai.app.tcloudbase.com/photo-download-v1',
  cloudEnv: 'example-env', localBaseUrl: 'http://127.0.0.1:8787', developmentUser: 'demo_user' };
