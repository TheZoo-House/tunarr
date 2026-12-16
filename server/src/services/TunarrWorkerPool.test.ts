import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, test, vi } from 'vitest';
// container.ts and TunarrWorkerPool.ts import each other. Entering the graph at
// the pool leaves the class in its temporal dead zone when the container tries
// to bind it, so the container has to be the entry point.
import '../container.ts';
import {
  isWorkerPoolEnabled,
  MAX_WORKERS,
  resolveWorkerPoolSize,
  TunarrWorkerPool,
} from './TunarrWorkerPool.ts';
import type { TunarrSubprocessService } from './TunarrSubprocessService.ts';
import { LoggerFactory } from '../util/logging/LoggerFactory.ts';

class FakeWorker extends EventEmitter {
  // Replies to every request unless told to hang, which stands in for a worker
  // stuck in a loop it never leaves.
  hang = false;
  postMessage = vi.fn((request: { requestId: string }) => {
    if (this.hang) {
      return;
    }
    setImmediate(() =>
      this.emit('message', {
        type: 'success',
        requestId: request.requestId,
        data: { type: 'status', status: 'healthy' },
      }),
    );
  });
  terminate = vi.fn(() => {
    this.emit('exit', 0);
    return Promise.resolve(0);
  });

  announceReady() {
    this.emit('message', { type: 'event', eventType: 'started' });
  }
}

/**
 * The pool attaches its listeners synchronously after `createWorker` returns,
 * so a worker can only report ready on a later tick.
 */
function makeSubprocessService() {
  const created: FakeWorker[] = [];
  let readyOnSpawn = true;

  const createWorker = vi.fn(() => {
    const worker = new FakeWorker();
    created.push(worker);
    if (readyOnSpawn) {
      setImmediate(() => worker.announceReady());
    }
    return worker;
  });

  return {
    created,
    service: { createWorker } as unknown as TunarrSubprocessService,
    createWorker,
    set spawnHealthy(value: boolean) {
      readyOnSpawn = value;
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('TunarrWorkerPool', () => {
  /**
   * `start()` guarded on `#state !== 'pending'` and then assigned
   * `#state = 'pending'` — it rewrote the one value that passes the check as
   * itself, so the "already starting" state was never entered. `#state` only
   * became 'started' inside the `.then()` of the `Promise.all`, an await
   * boundary later, leaving a window in which a second `start()` built a whole
   * second set of workers over the first: the originals were orphaned while
   * `queueTask` round-robined over a half-replaced pool.
   */
  test('a second start() while the first is in flight does not build a second pool', async () => {
    const once = makeSubprocessService();
    const poolOnce = new TunarrWorkerPool(once.service);
    poolOnce.start();
    await poolOnce.allReady();
    const expected = once.createWorker.mock.calls.length;
    expect(expected).toBeGreaterThan(0);

    const twice = makeSubprocessService();
    const poolTwice = new TunarrWorkerPool(twice.service);
    poolTwice.start();
    poolTwice.start();
    await poolTwice.allReady();

    expect(twice.createWorker).toHaveBeenCalledTimes(expected);
  });

  /**
   * `#startPromises` was only ever pushed to, never reset. After a failed
   * startup and a shutdown, a fresh `start()` appended to the same array, so
   * `allReady()` kept awaiting — and re-throwing — the previous run's already
   * terminated workers.
   */
  test('a fresh start() does not await the previous run of workers', async () => {
    const subprocess = makeSubprocessService();
    subprocess.spawnHealthy = false;
    const pool = new TunarrWorkerPool(subprocess.service);

    pool.start();
    await tick();
    subprocess.created.forEach((worker) => worker.emit('exit', 1));
    await expect(pool.allReady()).rejects.toThrow();

    await pool.shutdown(100);

    subprocess.spawnHealthy = true;
    pool.start();

    await expect(pool.allReady()).resolves.toBeUndefined();
  });

  /**
   * A failed startup went to `console.error` rather than the logger, so it was
   * absent from the log files that users actually send in.
   */
  test('a failed startup is reported through the logger, not console', async () => {
    const subprocess = makeSubprocessService();
    subprocess.spawnHealthy = false;
    const pool = new TunarrWorkerPool(subprocess.service);

    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    pool.start();
    await tick();
    subprocess.created.forEach((worker) => worker.emit('exit', 1));
    await expect(pool.allReady()).rejects.toThrow();
    await tick();

    expect(consoleError).not.toHaveBeenCalled();

    consoleError.mockRestore();
    await pool.shutdown(100);
  });

  test('logs how long each worker took to become ready', async () => {
    const subprocess = makeSubprocessService();
    subprocess.spawnHealthy = false;
    const pool = new TunarrWorkerPool(subprocess.service);
    const info = vi.spyOn(LoggerFactory.root, 'info');

    pool.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    subprocess.created.forEach((worker) => worker.announceReady());
    await pool.allReady();

    const readyLogs = info.mock.calls.filter(
      ([msg]) => msg === 'Worker %d ready in %d ms',
    );
    expect(readyLogs).toHaveLength(subprocess.created.length);
    for (const [, , ms] of readyLogs) {
      expect(ms).toBeGreaterThanOrEqual(25);
    }

    info.mockRestore();
    await pool.shutdown(100);
  });
});

const pools: TunarrWorkerPool[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(pools.splice(0).map((pool) => pool.shutdown(100)));
});

async function startedPool() {
  const subprocess = makeSubprocessService();
  const pool = new TunarrWorkerPool(subprocess.service);
  pools.push(pool);
  pool.start();
  await pool.allReady();
  const [first] = subprocess.created;
  if (first === undefined) {
    throw new Error('The pool started no workers');
  }
  return { subprocess, pool, first };
}

// The first task on a fresh pool goes to worker 0.
async function postedTo(worker: FakeWorker) {
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalled());
  const [request] = worker.postMessage.mock.lastCall ?? [];
  if (!request) {
    throw new Error('Nothing was posted to the worker');
  }
  return request.requestId;
}

const ignore = () => {};

describe('TunarrWorkerPool task timeouts', () => {
  test('a task queued without a deadline keeps its worker', async () => {
    const { pool, first } = await startedPool();
    first.hang = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    pool.queueTask({ type: 'status' }, null).catch(ignore);
    await postedTo(first);
    vi.advanceTimersByTime(24 * 60 * 60 * 1_000);

    expect(first.terminate).not.toHaveBeenCalled();
  });

  test('a timed-out task frees its worker for later tasks', async () => {
    const { subprocess, pool, first } = await startedPool();
    const workerCount = subprocess.created.length;
    first.hang = true;

    await expect(pool.queueTask({ type: 'status' }, 50)).rejects.toThrow(
      /timeout/i,
    );

    // The pool skips the timed-out slot until its replacement is ready.
    for (let i = 0; i < workerCount; i++) {
      await expect(pool.queueTask({ type: 'status' }, 5_000)).resolves.toEqual({
        type: 'status',
        status: 'healthy',
      });
    }

    expect(first.terminate).toHaveBeenCalledTimes(1);
    await vi.waitFor(
      () =>
        expect(subprocess.createWorker).toHaveBeenCalledTimes(workerCount + 1),
      { timeout: 3_000 },
    );
  }, 15_000);

  test('tasks queued behind a timed-out task are released', async () => {
    const { subprocess, pool, first } = await startedPool();
    const workerCount = subprocess.created.length;
    first.hang = true;

    // Round-robin from slot 0 puts `timedOut` on the hung worker, `others` on
    // the remaining slots, and `queuedBehind` back on the hung worker.
    const timedOut = pool.queueTask({ type: 'status' }, 50);
    const others = Array.from({ length: workerCount - 1 }, () =>
      pool.queueTask({ type: 'status' }, 5_000),
    );
    const queuedBehind = pool.queueTask({ type: 'status' }, 10_000);

    await Promise.all([
      expect(timedOut).rejects.toThrow(/timeout/i),
      expect(queuedBehind).rejects.toThrow(/exited/i),
      expect(Promise.all(others)).resolves.toHaveLength(workerCount - 1),
    ]);
    expect(first.postMessage).toHaveBeenCalledTimes(2);
  }, 10_000);

  test('shutdown after replacing a timed-out worker starts no further workers', async () => {
    const { subprocess, pool, first } = await startedPool();
    const workerCount = subprocess.created.length;
    first.hang = true;
    await expect(pool.queueTask({ type: 'status' }, 50)).rejects.toThrow(
      /timeout/i,
    );
    await vi.waitFor(
      () =>
        expect(subprocess.createWorker).toHaveBeenCalledTimes(workerCount + 1),
      { timeout: 3_000 },
    );
    const replacement = subprocess.created.at(-1);

    await pool.shutdown(100);
    await tick();

    expect(subprocess.createWorker).toHaveBeenCalledTimes(workerCount + 1);
    expect(replacement?.terminate).toHaveBeenCalled();
  });
});

describe('TunarrWorkerPool task placement', () => {
  // A deadline task behind a scan's multi-second SQLite calls could time out,
  // and the timeout terminates the worker, scan included. The pool size comes
  // from the CPU count, so this needs a second worker to place tasks on.
  test('tasks with a deadline skip a worker running a task without one', async (ctx) => {
    const { subprocess, pool, first } = await startedPool();
    if (subprocess.created.length < 2) {
      ctx.skip('needs a second worker to place tasks on');
    }
    first.hang = true;

    pool.queueTask({ type: 'status' }, null).catch(ignore);
    await postedTo(first);
    const others = subprocess.created.slice(1);
    for (let i = 0; i < others.length * 2; i++) {
      await pool.queueTask({ type: 'status' }, 5_000);
    }

    expect(first.postMessage).toHaveBeenCalledOnce();
  });

  // When every worker runs a scan, a deadline task has to share one. Missing
  // the deadline there must not throw the scan away.
  test('a missed deadline keeps a worker that runs a task without one', async () => {
    const { subprocess, pool } = await startedPool();
    for (const worker of subprocess.created) {
      worker.hang = true;
      pool.queueTask({ type: 'status' }, null).catch(ignore);
      await postedTo(worker);
    }

    await expect(pool.queueTask({ type: 'status' }, 50)).rejects.toThrow(
      /timeout/i,
    );

    for (const worker of subprocess.created) {
      expect(worker.terminate).not.toHaveBeenCalled();
    }
  });
});

describe('TunarrWorkerPool task signals and events', () => {
  test('aborting a task sends the cancel to the worker running it', async () => {
    const { subprocess, pool, first } = await startedPool();
    first.hang = true;
    const controller = new AbortController();

    pool
      .queueTask({ type: 'status' }, null, { signal: controller.signal })
      .catch(ignore);
    const requestId = await postedTo(first);
    controller.abort();

    expect(first.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'cancel', targetRequestId: requestId }),
    );
    for (const other of subprocess.created.slice(1)) {
      expect(other.postMessage).not.toHaveBeenCalled();
    }
  });

  test("a worker's task event reaches only that task's handler", async () => {
    const { pool, first } = await startedPool();
    first.hang = true;
    const onEvent = vi.fn();

    pool.queueTask({ type: 'status' }, null, { onEvent }).catch(ignore);
    const requestId = await postedTo(first);
    const event = {
      kind: 'scanProgress',
      id: 'library-1',
      percentComplete: 40,
    };
    first.emit('message', { type: 'task-event', requestId, event });
    first.emit('message', {
      type: 'task-event',
      requestId: 'another-task',
      event: { kind: 'scanEnd', id: 'library-2' },
    });

    expect(onEvent).toHaveBeenCalledExactlyOnceWith(event);
  });
});

describe('resolveWorkerPoolSize', () => {
  test('caps the default size at 4 workers', () => {
    expect(MAX_WORKERS).toBe(4);
    expect(resolveWorkerPoolSize(16, null)).toBe(4);
  });

  test('uses one worker per CPU below the cap', () => {
    expect(resolveWorkerPoolSize(2, null)).toBe(2);
  });

  test('lets the env var override the cap', () => {
    expect(resolveWorkerPoolSize(16, 8)).toBe(8);
    expect(resolveWorkerPoolSize(16, 1)).toBe(1);
  });

  test('ignores a negative env var setting', () => {
    expect(resolveWorkerPoolSize(2, -1)).toBe(2);
  });

  test('uses one worker when no CPUs are reported', () => {
    expect(resolveWorkerPoolSize(0, null)).toBe(1);
  });
});

describe('isWorkerPoolEnabled', () => {
  test('is on by default', () => {
    expect(isWorkerPoolEnabled(true, null)).toBe(true);
  });

  test('is off when the pool size is set to 0', () => {
    expect(isWorkerPoolEnabled(true, 0)).toBe(false);
  });

  test('is off when TUNARR_USE_WORKER_POOL is false', () => {
    expect(isWorkerPoolEnabled(false, null)).toBe(false);
    expect(isWorkerPoolEnabled(false, 4)).toBe(false);
  });

  test('stays on for a negative pool size, which is ignored', () => {
    expect(isWorkerPoolEnabled(true, -1)).toBe(true);
  });
});
