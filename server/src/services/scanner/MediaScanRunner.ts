import type { MediaSourceId } from '@tunarr/shared';
import { tag } from '@tunarr/types';
import { inject, injectable } from 'inversify';
import { MediaSourceDB } from '../../db/mediaSourceDB.ts';
import type { MediaSourceType } from '../../db/schema/base.ts';
import type { MediaSourceApiFactory } from '../../external/MediaSourceApiFactory.ts';
import { KEYS } from '../../types/inject.ts';
import type { Maybe } from '../../types/util.ts';
import type { ScanTarget } from '../../types/worker_schemas.ts';
import type { GenericExternalCollectionScanner } from './ExternalCollectionScanner.ts';
import type { GenericLocalMediaSourceScannerFactory } from './FileSystemScanner.ts';
import type { GenericMediaSourceScannerFactory } from './MediaSourceScanner.ts';

/**
 * Runs one library or local media source scan to completion. The scan
 * coordinator queues it through the worker pool, so with the pool on it runs
 * on a worker thread and its database work never blocks the HTTP thread that
 * serves streams.
 */
@injectable()
export class MediaScanRunner {
  constructor(
    @inject(MediaSourceDB) private mediaSourceDB: MediaSourceDB,
    @inject(KEYS.MediaSourceLibraryScanner)
    private scannerFactory: GenericMediaSourceScannerFactory,
    @inject(KEYS.LocalMediaSourceScanner)
    private localScannerFactory: GenericLocalMediaSourceScannerFactory,
    @inject(KEYS.ExternalCollectionScannerFactory)
    private collectionScannerFactory: (
      sourceType: MediaSourceType,
    ) => Maybe<GenericExternalCollectionScanner>,
    @inject(KEYS.MediaSourceApiFactory)
    private mediaSourceApiFactory: () => MediaSourceApiFactory,
  ) {}

  async run(target: ScanTarget, signal: AbortSignal): Promise<void> {
    // A cancel can arrive before the scanner starts listening for one.
    if (signal.aborted) {
      return;
    }
    switch (target.kind) {
      case 'library':
        return this.scanLibrary(target, signal);
      case 'media-source':
        return this.scanMediaSource(target, signal);
    }
  }

  private async scanLibrary(
    target: Extract<ScanTarget, { kind: 'library' }>,
    signal: AbortSignal,
  ) {
    const library = await this.mediaSourceDB.getLibrary(target.libraryId);
    if (!library) {
      throw new Error(`No library found with ID ${target.libraryId}`);
    }
    const sourceType = library.mediaSource.type;
    if (sourceType === 'local') {
      throw new Error(`Library ${library.uuid} belongs to a local source`);
    }

    // A worker keeps its own API client cache, which the main thread does not
    // clear when a media source's URL or token changes.
    this.mediaSourceApiFactory().deleteCachedClient(library.mediaSource);

    const scanner = this.scannerFactory(sourceType, library.mediaType);
    signal.addEventListener('abort', () => scanner.cancel(library.uuid));
    await scanner.scan({
      library,
      force: target.force,
      pathFilter: target.pathFilter,
      quick: target.quick,
    });

    if (signal.aborted) {
      return;
    }
    await this.collectionScannerFactory(sourceType)?.scanLibrary({
      libraryId: library.uuid,
      force: target.force,
    });
  }

  private async scanMediaSource(
    target: Extract<ScanTarget, { kind: 'media-source' }>,
    signal: AbortSignal,
  ) {
    const mediaSource = await this.mediaSourceDB.getById(
      tag<MediaSourceId>(target.mediaSourceId),
    );
    if (!mediaSource) {
      throw new Error(`No media source found with ID ${target.mediaSourceId}`);
    }
    if (mediaSource.type !== 'local' || !mediaSource.mediaType) {
      throw new Error(`Media source ${mediaSource.uuid} is not a local source`);
    }

    const scanner = this.localScannerFactory(mediaSource.mediaType);
    signal.addEventListener('abort', () => scanner.cancel());
    await scanner.scan({
      mediaSource,
      force: target.force,
      pathFilter: target.pathFilter,
    });
  }
}
