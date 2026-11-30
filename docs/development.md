# 开发与部署

## 示例配置

`project.config.json` 的 AppID、`cloudbaserc.json` 的环境 ID 和 `miniprogram/config.js` 的环境及 HTTP 地址均为占位内容。部署前替换为自己的配置，建议将真实配置留在私有工作副本，不要推送到公共仓库。

本地模拟模式使用 `demo_user`，商家模拟身份为 `demo_admin`；这只用于回环开发服务，不能用来赋予云端权限。云端依据可信微信上下文识别身份。

## 云部署清单

1. 准备自己的微信小程序和云开发环境，并配置真实 AppID 与云环境关联。
2. 创建所需集合：settings、photos、orders、receipts、users、sessions、photoParts、avatars、avatarParts。数据库及存储使用 ADMINONLY，避免客户端绕过业务服务。
3. 在服务端安全配置中设置 `ACCOUNT_APPID` 与 `ADMIN_OPENIDS`。白名单必须使用该小程序的可信 OPENID，不能使用可搜索的微信号。保留最小权限，不提供公开管理员注册。
4. 审阅 `cloudfunctions/shop/index.js` 中实际使用的环境变量，按自己的存储与 HTTP 服务配置上传签名及下载鉴权。密钥只保留在服务端安全配置中。
5. 云端运行模式模板为 `PAYMENT_MODE=disabled`。启用任何收款流程前须独立核验经营及渠道条件，完成到账、退款和权限验收；不要将本地 mock 当作真实支付。
6. 使用 `npm run cloud:prepare` 生成 Linux 制品。命令只生成产物及审计，不会部署。审阅生成配置，确保没有覆盖现有环境变量，再自行部署。不要把 Windows sharp 二进制部署到 Linux。
7. 配置自己的云函数 HTTP 路由及小程序合法域名，并在真机验证上传、下载、取消、退出及断网恢复。HTTP 接口必须保留会话鉴权，不能改成公开原件链接。

构建输出及本地证据存放在 `.local/`，不提交 Git。现有远端业务配置不能根据此公开模板直接覆盖。

## 验证

`npm test` 覆盖账号、权限、订单、金额、人工收退款、原图传输、批量下载及界面状态。`npm run check` 检查 JavaScript、JSON、页面注册及共享模块一致性。官方 WXML/WXSS 编译需开发者工具安装目录。网络吞吐、微信后台限制及真实资金结果不由本地测试证明。

依赖锁文件和 safe-set 兼容包随源码保留；修改依赖后应重新审计和验证，不通过忽略审计项掩盖问题。
