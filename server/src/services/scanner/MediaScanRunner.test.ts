import { describe, expect, test, vi } from 'vitest';
import type { MediaSourceDB } from '../../db/mediaSourceDB.ts';
import type { MediaSourceApiFactory } from '../../external/MediaSourceApiFactory.ts';
import type { GenericExternalCollectionScanner } from './ExternalCollectionScanner.ts';
import type { GenericLocalMediaSourceScannerFactory } from './FileSystemScanner.ts';
import { MediaScanRunner } from './MediaScanRunner.ts';
import type { GenericMediaSourceScannerFactory } from './MediaSourceScanner.ts';

const mediaSource = { uuid: 'source-1', type: 'plex' };
const target = {
  kind: 'library',
  libraryId: 'library-1',
  force: false,
} as const;

function makeRunner(scan: () => Promise<void>) {
  const scanner = { scan: vi.fn(scan), cancel: vi.fn() };
  const collectionScanner = { scanLibrary: vi.fn(() => Promise.resolve()) };
  const apiFactory = { deleteCachedClient: vi.fn() };
  const runner = new MediaScanRunner(
    {
      getLibrary: vi.fn().mockResolvedValue({
        uuid: 'library-1',
        mediaType: 'movies',
        mediaSource,
      }),
    } as unknown as MediaSourceDB,
    (() => scanner) as unknown as GenericMediaSourceScannerFactory,
    (() => scanner) as unknown as GenericLocalMediaSourceScannerFactory,
    () => collectionScanner as unknown as GenericExternalCollectionScanner,
    () => apiFactory as unknown as MediaSourceApiFactory,
  );
  return { runner, scanner, collectionScanner, apiFactory };
}

describe('MediaScanRunner', () => {
  test('aborting a library scan cancels its scanner and skips the collection scan', async () => {
    const controller = new AbortController();
    const { runner, scanner, collectionScanner } = makeRunner(() => {
      controller.abort();
      return Promise.resolve();
    });

    await runner.run(target, controller.signal);

    expect(scanner.cancel).toHaveBeenCalledWith('library-1');
    expect(collectionScanner.scanLibrary).not.toHaveBeenCalled();
  });

  test('a scan cancelled before it starts never runs', async () => {
    const controller = new AbortController();
    controller.abort();
    const { runner, scanner } = makeRunner(() => Promise.resolve());

    await runner.run(target, controller.signal);

    expect(scanner.scan).not.toHaveBeenCalled();
  });

  // A worker keeps its own API clients, and a changed media source URL or
  // token only clears the main thread's copy.
  test("clears the media source's cached API client before scanning", async () => {
    const { runner, scanner, apiFactory } = makeRunner(() => Promise.resolve());

    await runner.run(target, new AbortController().signal);

    expect(apiFactory.deleteCachedClient).toHaveBeenCalledWith(mediaSource);
    const [cleared] = apiFactory.deleteCachedClient.mock.invocationCallOrder;
    const [scanned] = scanner.scan.mock.invocationCallOrder;
    expect(cleared).toBeLessThan(scanned ?? 0);
  });
});
