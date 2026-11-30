'use strict';
// 用户已明确确认：符合条件时全额原路退实付（含配送费），待审核暂停新打印。
const confirmedPolicy = Object.freeze({ merchantRejectFullRefund: true, pauseOnRefundRequest: true, userFullRefund: true });
function policyFromEnv(env) {
  const names = { merchantRejectFullRefund: 'CONFIRMED_REJECT_FULL_REFUND', pauseOnRefundRequest: 'CONFIRMED_PAUSE_REFUND', userFullRefund: 'CONFIRMED_USER_FULL_REFUND' };
  return Object.fromEntries(Object.entries(names).map(([key, name]) => [key, env[name] === undefined ? confirmedPolicy[key] : env[name] === 'true']));
}
module.exports = { confirmedPolicy, policyFromEnv };
