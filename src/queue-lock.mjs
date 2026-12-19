// per-session 队列操作锁（DESIGN §4.4）：同一会话的「改队列」链路必须 FIFO 串行，
// 避免两个并发 queue/* 互相覆盖、以及 /command 的原生 /clear 与 move 的 clear→重投窗口交错。
//
// 锁按 **session 对象**（WeakMap）持有：会话关闭/回收后随对象一起回收，不需要显式清理表项。
// 不是全局锁：不同会话互不阻塞（DESIGN I8/R4「多重会话叠加」）。

/** @type {WeakMap<object, Promise<void>>} 每个会话当前队尾（Promise 只在释放时 resolve，从不 reject）。 */
const tails = new WeakMap();

/**
 * 取锁（等前面持有者 FIFO 释放后返回）。返回值带 `release()`；调用方必须在 finally 里释放。
 * 重复 release 是幂等的。
 * @param {object} session
 * @returns {Promise<{release: () => void}>}
 */
export async function acquireQueueLock(session) {
  const prev = tails.get(session) ?? Promise.resolve();
  let releaseOwn;
  const held = new Promise((resolve) => {
    releaseOwn = resolve;
  });
  const tail = prev.then(() => held);
  tails.set(session, tail);
  await prev;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      releaseOwn();
      if (tails.get(session) === tail) tails.delete(session);
    },
  };
}

/**
 * 在锁内执行 `fn`（进入顺序 = 到达顺序 FIFO；异常也释放锁）。
 * @template T
 * @param {object} session
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withQueueLock(session, fn) {
  const lock = await acquireQueueLock(session);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}
