'use strict';
// 显式开发测速：仅计数与耗时，不保存参数、标识、内容、凭证或SDK原文。
class Performance {
  constructor(enabled = false) { this.enabled = enabled; this.started = Date.now(); this.values = {}; }
  async measure(name, operation) {
    if (!this.enabled) return operation();
    const start = Date.now();
    try { return await operation(); } finally {
      const value = this.values[name] ||= { calls: 0, ms: 0 }; value.calls++; value.ms += Date.now() - start;
    }
  }
  count(name) { if (this.enabled) { const value = this.values[name] ||= { calls: 0, ms: 0 }; value.calls++; } }
  result() { return this.enabled ? { totalMs: Date.now() - this.started, operations: this.values } : undefined; }
}
module.exports = { Performance };
