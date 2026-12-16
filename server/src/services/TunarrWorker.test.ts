import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerReply } from '../types/worker_schemas.ts';

const { fakeLogger, postMessageSpy } = vi.hoisted(() => {
  const fakeLogger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => fakeLogger,
  };
  const postMessageSpy = vi.fn();
  return { fakeLogger, postMessageSpy };
});

vi.mock('worker_threads', () => ({
  parentPort: {
    postMessage: postMessageSpy,
    on: vi.fn(),
  },
}));

vi.mock('../util/logging/LoggerFactory.ts', () => ({
  LoggerFactory: { child: () => fakeLogger, root: fakeLogger },
}));

import { extractRequestId, TunarrWorker } from './TunarrWorker.ts';
import { MediaSourceProgressService } from './scanner/MediaSourceProgressService.ts';
import type { MediaScanRunner } from './scanner/MediaScanRunner.ts';
import type { MediaSourceApiFactory } from '../external/MediaSourceApiFactory.ts';
import type { ISettingsDB } from '../db/interfaces/ISettingsDB.ts';

function makeWorker({
  runner = {} as MediaScanRunner,
  progress = new MediaSourceProgressService(),
  settings = { reload: () => Promise.resolve() } as unknown as ISettingsDB,
  apiFactory = {
    clearCachedClients: () => {},
  } as unknown as MediaSourceApiFactory,
}: {
  runner?: MediaScanRunner;
  progress?: MediaSourceProgressService;
  settings?: ISettingsDB;
  apiFactory?: MediaSourceApiFactory;
} = {}) {
  return new TunarrWorker(
    {} as never,
    {} as never,
    runner,
    progress,
    settings,
    () => apiFactory,
  );
}

describe('TunarrWorker request parse error handling', () => {
  beforeEach(() => {
    postMessageSpy.mockClear();
    fakeLogger.error.mockClear();
  });

  it('extracts non-empty string requestId from raw messages', () => {
    expect(extractRequestId({ requestId: 'req-123', type: 'status' })).toBe(
      'req-123',
    );
    expect(extractRequestId({ requestId: '' })).toBeUndefined();
    expect(extractRequestId({ requestId: 42 })).toBeUndefined();
    expect(extractRequestId(null)).toBeUndefined();
    expect(extractRequestId('not-an-object')).toBeUndefined();
  });

  it('replies immediately with a WorkerErrorReply when parsing fails on a message with requestId', () => {
    const worker = makeWorker();
    const requestId = 'b9eff576-4284-4f90-9750-de1e34b5c49c';

    // Non-integer endTime triggers WorkerRequest.safeParse failure (as in #2602).
    worker.handleMessage({
      requestId,
      type: 'schedule-slots',
      request: {
        type: 'channel',
        channelId: 'chan-1',
        schedule: {
          type: 'random',
          maxDays: 1,
          flexPreference: 'distribute',
          padMs: 1,
          padStyle: 'slot',
          randomDistribution: 'uniform',
          slots: [],
        },
        endTime: 1_700_000_000_000.733,
      },
    });

    expect(fakeLogger.error).toHaveBeenCalledOnce();
    expect(postMessageSpy).toHaveBeenCalledOnce();
    const reply = postMessageSpy.mock.calls[0]?.[0] as WorkerReply;
    expect(reply.type).toBe('error');
    if (reply.type === 'error') {
      expect(reply.requestId).toBe(requestId);
      expect(reply.message).toContain('endTime');
    }
  });

  it('does not post a reply when a malformed message has no requestId', () => {
    const worker = makeWorker();

    worker.handleMessage({ type: 'unknown' });

    expect(fakeLogger.error).toHaveBeenCalledOnce();
    expect(postMessageSpy).not.toHaveBeenCalled();
  });
});

describe('TunarrWorker library scans', () => {
  const scanId = '6f1c3c8e-2b0e-4f7a-9d55-0d6a1c2b3e4f';
  const scanRequest = {
    type: 'scan',
    requestId: scanId,
    target: { kind: 'library', libraryId: 'library-1', force: false },
  };

  beforeEach(() => {
    postMessageSpy.mockClear();
  });

  it('a cancel message stops the scan it names', async () => {
    const runner = {
      run: vi.fn(
        (_target: unknown, signal: AbortSignal) =>
          new Promise<void>((resolve) =>
            signal.aborted
              ? resolve()
              : signal.addEventListener('abort', () => resolve()),
          ),
      ),
    } as unknown as MediaScanRunner;
    const worker = makeWorker({ runner });

    worker.handleMessage(scanRequest);
    worker.handleMessage({
      type: 'cancel',
      requestId: '0b0c4d2e-6a1f-4c3b-8e9d-7f6a5b4c3d2e',
      targetRequestId: scanId,
    });

    await vi.waitFor(() =>
      expect(postMessageSpy).toHaveBeenCalledWith({
        type: 'success',
        requestId: scanId,
        data: { type: 'scan' },
      }),
    );
  });

  // The main thread saves settings and media source credentials. A worker
  // only sees the change if it rereads them.
  it('rereads settings and drops cached API clients before it runs a scan', async () => {
    const calls: string[] = [];
    const settings = {
      reload: vi.fn(() => {
        calls.push('reload');
        return Promise.resolve();
      }),
    } as unknown as ISettingsDB;
    const apiFactory = {
      clearCachedClients: () => calls.push('clear clients'),
    } as unknown as MediaSourceApiFactory;
    const runner = {
      run: vi.fn(() => {
        calls.push('scan');
        return Promise.resolve();
      }),
    } as unknown as MediaScanRunner;

    makeWorker({ runner, settings, apiFactory }).handleMessage(scanRequest);

    await vi.waitFor(() =>
      expect(calls).toEqual(['reload', 'clear clients', 'scan']),
    );
  });

  it("sends the scan's progress to the parent, tagged with its request", async () => {
    const progress = new MediaSourceProgressService();
    const runner = {
      run: vi.fn(() => {
        progress.scanStarted('library-1');
        progress.scanProgress('library-1', 50);
        progress.scanEnded('library-1');
        return Promise.resolve();
      }),
    } as unknown as MediaScanRunner;
    const worker = makeWorker({ runner, progress });

    worker.handleMessage(scanRequest);

    await vi.waitFor(() =>
      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', requestId: scanId }),
      ),
    );
    const events = postMessageSpy.mock.calls
      .map(([message]) => message as { type: string; event?: unknown })
      .filter((message) => message.type === 'task-event');
    expect(events).toEqual([
      {
        type: 'task-event',
        requestId: scanId,
        event: { kind: 'scanStart', id: 'library-1' },
      },
      {
        type: 'task-event',
        requestId: scanId,
        event: { kind: 'scanProgress', id: 'library-1', percentComplete: 50 },
      },
      {
        type: 'task-event',
        requestId: scanId,
        event: { kind: 'scanEnd', id: 'library-1' },
      },
    ]);
  });
});
