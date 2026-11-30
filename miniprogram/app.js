const config = require('./config');
App({
  globalData: { config, meta: null },
  onLaunch() { require('./utils/private-files').cleanup(); if (config.mode === 'cloud' && config.cloudEnv) wx.cloud.init({ env: config.cloudEnv, traceUser: false }); },
  onShow() { require('./utils/transfer-runtime').show(); require('./utils/auth').status().catch(() => {}); },
  onHide() { require('./utils/transfer-runtime').hide(); }
});
