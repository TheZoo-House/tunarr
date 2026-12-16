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
  const runner = new MediaScanRunner(
    { getLibrary } as unknown as MediaSourceDB,
    (() => scanner) as unknown as GenericMediaSourceScannerFactory,
    (() => scanner) as unknown as GenericLocalMediaSourceScannerFactory,
    () => collectionScanner as unknown as GenericExternalCollectionScanner,
    {} as never,
    () => ({}) as never,
  );
  return { runner, scanner, collectionScanner, getLibrary };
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
  test('a scan cancelled while its library loads never runs', async () => {
    const controller = new AbortController();
    const { runner, scanner, getLibrary } = makeRunner(() => Promise.resolve());
    const library = await getLibrary();
    getLibrary.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve(library);
    });

    await runner.run(target, controller.signal);

    expect(scanner.scan).not.toHaveBeenCalled();
  });
});
