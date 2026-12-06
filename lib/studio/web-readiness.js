import { setTimeout as delay } from 'node:timers/promises';

// Probe headers only. A service can accept TCP connections well before it can serve a page.
export async function waitForWeb({
  request,
  signal,
  before,
  description,
  timeout = 30000,
  interval = 200,
}) {
  const deadline = AbortSignal.timeout(timeout),
    budget = AbortSignal.any([signal, deadline]);
  let recentFailure, lastStatus, method;
  let abort;
  const stop = new Promise((_, reject) => {
    abort = () => reject(budget.reason);
    budget.addEventListener('abort', abort, { once: true });
  });
  try {
    for (;;) {
      budget.throwIfAborted();
      before?.();
      try {
        method = 'HEAD';
        let response = await Promise.race([request(method), stop]);
        if ([405, 501].includes(response.status)) {
          method = 'GET';
          response = await Promise.race([request(method), stop]);
        }
        lastStatus = response.status;
        if (
          Number.isInteger(lastStatus) &&
          lastStatus >= 200 &&
          lastStatus < 500 &&
          ![408, 425, 429].includes(lastStatus)
        )
          return { status: lastStatus, method };
        recentFailure = 'HTTP ' + lastStatus;
      } catch (e) {
        recentFailure = e.message;
      }
      await delay(interval, undefined, { signal: budget });
    }
  } catch (e) {
    signal.throwIfAborted();
    if (!deadline.aborted) throw e;
    throw Error(description + (recentFailure ? ' Last response: ' + recentFailure + '.' : ''));
  } finally {
    budget.removeEventListener('abort', abort);
  }
}
