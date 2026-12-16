import type { MediaSourceId } from '@tunarr/shared';
import { E_ALREADY_LOCKED, tryAcquire } from 'async-mutex';
import { inject, injectable } from 'inversify';
import PQueue from 'p-queue';
import { MediaSourceDB } from '../../db/mediaSourceDB.ts';
import type { IWorkerPool } from '../../interfaces/IWorkerPool.ts';
import { ReconcileProgramDurationsTask } from '../../tasks/ReconcileProgramDurationsTask.ts';
import { autoFactoryKey, KEYS } from '../../types/inject.ts';
import type {
  ScanProgressEvent,
  ScanTarget,
} from '../../types/worker_schemas.ts';
import { trackWork } from '../../util/activeWork.ts';
import { InjectLogger } from '../../util/inject.ts';
import type { Logger } from '../../util/logging/LoggerFactory.ts';
import { EntityMutex } from '../EntityMutex.ts';
import { GlobalScheduler } from '../Scheduler.ts';
import { MediaSourceProgressService } from './MediaSourceProgressService.ts';

@injectable()
export class MediaSourceScanCoordinator {
  private static queue: PQueue = new PQueue({ concurrency: 1 });
  private static signalById: Map<string, AbortController> = new Map();

  @InjectLogger() declare private readonly logger: Logger;

  constructor(
    @inject(MediaSourceDB) private mediaSourceDB: MediaSourceDB,
    @inject(EntityMutex) private entityMutex: EntityMutex,
    @inject(MediaSourceProgressService)
    private progressService: MediaSourceProgressService,
    @inject(KEYS.WorkerPoolFactory)
    private workerPoolProvider: () => IWorkerPool,
    @inject(autoFactoryKey(ReconcileProgramDurationsTask))
    private reconcileDurationsTaskFactory: () => ReconcileProgramDurationsTask,
  ) {}

  async addLocal({
    mediaSourceId,
    forceScan,
    pathFilter,
  }: LocalScanRequest): Promise<boolean> {
    const mediaSource = await this.mediaSourceDB.getById(mediaSourceId);
    if (!mediaSource) {
      this.logger.error('No media source find with ID %s', mediaSourceId);
      return false;
    }

    const mediaSourceType = mediaSource.type;
    if (mediaSourceType !== 'local') {
      this.logger.error(
        'Scanning remote libraries is not supported by this scanner',
      );
      return false;
    }

    try {
      const lock = tryAcquire(
        await this.entityMutex.getLockForMediaSource(mediaSource),
      );
      const releaser = await lock.acquire();
      this.enqueue(
        mediaSource.uuid,
        `Media source scan: ${mediaSource.name}`,
        {
          kind: 'media-source',
          mediaSourceId: mediaSource.uuid,
          force: forceScan,
          pathFilter,
        },
        releaser,
      );
      return true;
    } catch (e) {
      if (e === E_ALREADY_LOCKED) {
        this.logger.error(
          'Could not acquire lock for mediaSource: %s',
          mediaSource.uuid,
        );
      } else {
        this.logger.error(
          e,
          'Error while scheduling scan for mediaSource: %s',
          mediaSource.uuid,
        );
      }
      return false;
    }
  }

  async add({
    libraryId,
    forceScan,
    pathFilter,
    quick,
  }: ScanRequest): Promise<boolean> {
    const library = await this.mediaSourceDB.getLibrary(libraryId);

    if (!library) {
      this.logger.error('No library found with ID %s', libraryId);
      return false;
    }

    // Scanning a library the server no longer reports would mark all of its
    // programs missing.
    if (library.unavailableSince !== null) {
      this.logger.warn(
        "Skipping scan of library '%s' (ID = %s): unavailable since %s",
        library.name,
        library.uuid,
        library.unavailableSince.toISOString(),
      );
      return false;
    }

    const mediaSourceType = library.mediaSource.type;
    if (mediaSourceType === 'local') {
      this.logger.error('Scanning local libraries is not supported by scanner');
      return false;
    }

    try {
      const lock = tryAcquire(
        await this.entityMutex.getLockForLibrary(library),
      );
      const releaser = await lock.acquire();
      this.enqueue(
        library.uuid,
        `Library scan: ${library.name}`,
        {
          kind: 'library',
          libraryId: library.uuid,
          force: forceScan,
          pathFilter,
          quick,
        },
        releaser,
      );
      return true;
    } catch (e) {
      if (e === E_ALREADY_LOCKED) {
        this.logger.error(
          'Could not acquire lock for library: %s',
          library.uuid,
        );
      } else {
        this.logger.error(
          e,
          'Error while scheduling scan for library: %s',
          library.uuid,
        );
      }
      return false;
    }
  }

  /**
   * Runs the scan through the worker pool, so with the pool on its database
   * work stays off the thread that serves streams. The worker reports scan
   * progress back as task events; without the pool the scan runs here and
   * updates the progress service directly.
   */
  private enqueue(
    id: string,
    label: string,
    target: ScanTarget,
    releaser: () => void,
  ) {
    this.progressService.scanQueued(id);
    const controller = new AbortController();
    MediaSourceScanCoordinator.signalById.set(id, controller);
    MediaSourceScanCoordinator.queue
      .add(() =>
        trackWork(label, async () => {
          try {
            await this.workerPoolProvider().queueTask(
              { type: 'scan', target },
              null,
              {
                signal: controller.signal,
                onEvent: (event) => this.applyProgress(event),
              },
            );
          } finally {
            releaser();
          }
        }),
      )
      .catch((e) => this.logger.error(e, 'Error scanning %s', id))
      .finally(() => {
        MediaSourceScanCoordinator.signalById.delete(id);
        // A worker that died mid-scan never reports the end, and a scan that
        // failed before it started never reports anything.
        if (this.progressService.getScanProgress(id).state !== 'not_scanning') {
          this.progressService.scanEnded(id);
        }
        this.reconcileProgramDurations();
      });
  }

  private applyProgress(event: ScanProgressEvent) {
    switch (event.kind) {
      case 'scanStart':
        return this.progressService.scanStarted(event.id);
      case 'scanProgress':
        return this.progressService.scanProgress(
          event.id,
          event.percentComplete,
        );
      case 'scanEnd':
        return this.progressService.scanEnded(event.id);
    }
  }

  // A scan can change program durations. Channel lineups keep their own copy,
  // which streaming schedules from, so it is brought back in line here.
  private reconcileProgramDurations() {
    GlobalScheduler.runTask(this.reconcileDurationsTaskFactory(), undefined);
  }

  cancelAll() {
    for (const controller of MediaSourceScanCoordinator.signalById.values()) {
      controller.abort();
    }
  }

  awaitAllFinished() {
    return MediaSourceScanCoordinator.queue.onEmpty();
  }
}

type ScanRequest = {
  libraryId: string;
  forceScan: boolean;
  pathFilter?: string;
  quick?: boolean;
};

type LocalScanRequest = {
  mediaSourceId: MediaSourceId;
  forceScan: boolean;
  pathFilter?: string;
};
