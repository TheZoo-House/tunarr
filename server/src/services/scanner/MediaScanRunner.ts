import type { MediaSourceId } from '@tunarr/shared';
import { tag } from '@tunarr/types';
import { inject, injectable } from 'inversify';
import { MediaSourceDB } from '../../db/mediaSourceDB.ts';
import type { MediaSourceType } from '../../db/schema/base.ts';
import type { SubtitleExtractorTask } from '../../tasks/SubtitleExtractorTask.ts';
import { autoFactoryKey, KEYS } from '../../types/inject.ts';
import type { Maybe } from '../../types/util.ts';
import type { ScanTarget } from '../../types/worker_schemas.ts';
import { CustomShowSyncService } from '../CustomShowSyncService.ts';
import type { GenericExternalCollectionScanner } from './ExternalCollectionScanner.ts';
import type { GenericLocalMediaSourceScannerFactory } from './FileSystemScanner.ts';
import type { GenericMediaSourceScannerFactory } from './MediaSourceScanner.ts';

/**
 * Runs one long database job to completion: a library or local media source
 * scan, a collection sync, a custom show sync or a subtitle extraction run.
 * Callers queue it through the worker pool, so with the pool on it runs on a
 * worker thread and its database work never blocks the HTTP thread that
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
    @inject(CustomShowSyncService)
    private customShowSyncService: CustomShowSyncService,
    // A string key: importing the task class pulls in the guide service,
    // whose module graph reaches the DI container mid-import.
    @inject(autoFactoryKey('SubtitleExtractorTask'))
    private subtitleExtractorFactory: () => SubtitleExtractorTask,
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
      case 'collections':
        return this.syncCollections(target.mediaSourceId);
      case 'custom-show':
        return this.customShowSyncService.runSync(target.customShowId);
      case 'subtitles':
        return this.subtitleExtractorFactory().extractPrograms(
          target.programs,
          target.channelIds,
        );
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

    const scanner = this.scannerFactory(sourceType, library.mediaType);
    signal.addEventListener('abort', () => scanner.cancel(library.uuid));
    // A cancel that arrived during the lookup above has already fired.
    if (signal.aborted) {
      return;
    }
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
    // A cancel that arrived during the lookup above has already fired.
    if (signal.aborted) {
      return;
    }
    await scanner.scan({
      mediaSource,
      force: target.force,
      pathFilter: target.pathFilter,
    });
  }

  private async syncCollections(mediaSourceId: string) {
    const mediaSource = await this.mediaSourceDB.getById(
      tag<MediaSourceId>(mediaSourceId),
    );
    if (!mediaSource) {
      throw new Error(`No media source found with ID ${mediaSourceId}`);
    }
    const scanner = this.collectionScannerFactory(mediaSource.type);
    if (!scanner) {
      throw new Error(
        `No collection scanner for media source type ${mediaSource.type}`,
      );
    }
    await scanner.scan({ mediaSourceId: mediaSource.uuid });
  }
}
