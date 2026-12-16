import { describe, expect, test, vi } from 'vitest';
import type { MediaSourceDB } from '../../db/mediaSourceDB.ts';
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
  const getLibrary = vi.fn().mockResolvedValue({
    uuid: 'library-1',
    mediaType: 'movies',
    mediaSource,
  });
  const getById = vi.fn().mockResolvedValue({
    uuid: 'local-1',
    type: 'local',
    mediaType: 'movies',
  });
  const runner = new MediaScanRunner(
    { getLibrary, getById } as unknown as MediaSourceDB,
    (() => scanner) as unknown as GenericMediaSourceScannerFactory,
    (() => scanner) as unknown as GenericLocalMediaSourceScannerFactory,
    () => collectionScanner as unknown as GenericExternalCollectionScanner,
    {} as never,
    () => ({}) as never,
  );
  return { runner, scanner, collectionScanner, getLibrary, getById };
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

  // The library lookup takes seconds on a slow disk, and the scanner only
  // listens for a cancel once it exists.
  test.each([
    ['library', target, 'getLibrary'],
    [
      'local media source',
      { kind: 'media-source', mediaSourceId: 'local-1', force: false },
      'getById',
    ],
  ] as const)(
    'a %s scan cancelled while it loads never runs',
    async (_kind, scanTarget, lookup) => {
      const controller = new AbortController();
      const harness = makeRunner(() => Promise.resolve());
      const loaded: unknown = await harness[lookup]();
      harness[lookup].mockImplementationOnce(() => {
        controller.abort();
        return Promise.resolve(loaded);
      });

      await harness.runner.run(scanTarget, controller.signal);

      expect(harness.scanner.scan).not.toHaveBeenCalled();
    },
  );
});
