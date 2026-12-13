import mongoose from 'mongoose';

export function createReadinessHandler({ isConnected = () => mongoose.connection.readyState === 1,
  ping = signal => mongoose.connection.db.command({ ping: 1 }, { signal }),
  timeoutMs = 2_000, cacheMs = 2_000, now = Date.now,
} = {}) {
  let pending;
  let cached;

  async function probe() {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        resolve(false);
        controller.abort();
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => ping(controller.signal)).then(reply => reply?.ok === 1, () => false),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return async function readyz(_req, res) {
    let ready = false;
    if (!isConnected()) cached = undefined;
    else if (cached && cached.expiresAt > now()) ready = cached.ready;
    else {
      // Concurrent public probes share the same lightweight database ping.
      pending ??= probe().then(result => {
        cached = { ready: result, expiresAt: now() + cacheMs };
        return result;
      }).finally(() => { pending = undefined; });
      ready = (await pending) && isConnected();
    }
    return res.set('Cache-Control', 'no-store')
      .status(ready ? 200 : 503).type('text/plain').send(ready ? 'ready' : 'not ready');
  };
}

export const readyz = createReadinessHandler();
