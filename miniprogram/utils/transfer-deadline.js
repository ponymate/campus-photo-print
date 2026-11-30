// 平台未回调也必须结束等待；迟到结果不再成为业务成功。
module.exports = function deadline(run, guard, timeout, failure, late = () => {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => { if (settled) { late(value, error); return; } settled = true; clearTimeout(timer); clearInterval(checker); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => finish(failure()), timeout);
    const checker = setInterval(() => { try { guard(); } catch (e) { finish(e); } }, 200);
    Promise.resolve().then(() => { guard(); return run(); }).then(value => { try { guard(); finish(null, value); } catch (e) { late(value); finish(e); } }, e => finish(e));
  });
};
