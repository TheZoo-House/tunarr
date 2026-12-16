import type { Tag } from '@tunarr/types';
import { inject, injectable } from 'inversify';
import { MediaSourceDB } from '../db/mediaSourceDB.ts';
import type { IWorkerPool } from '../interfaces/IWorkerPool.ts';
import { KEYS } from '../types/inject.ts';
import { InjectLogger } from '../util/inject.ts';
import type { Logger } from '../util/logging/LoggerFactory.ts';
import type { TaskMetadata } from './Task.ts';
import { SimpleTask } from './Task.ts';
import { simpleTaskDef } from './TaskRegistry.ts';

@injectable()
@simpleTaskDef({
  description:
    'Syncs collections from all configured external media sources (Plex, Jellyfin, Emby)',
})
export class SyncCollectionsTask extends SimpleTask {
  static KEY = Symbol.for(SyncCollectionsTask.name);
  static ID = SyncCollectionsTask.name;
  public ID = SyncCollectionsTask.ID as Tag<
    typeof SyncCollectionsTask.name,
    TaskMetadata
  >;

  @InjectLogger() declare protected readonly logger: Logger;

  constructor(
    @inject(MediaSourceDB) private mediaSourceDB: MediaSourceDB,
    @inject(KEYS.WorkerPoolFactory)
    private workerPoolProvider: () => IWorkerPool,
  ) {
    super();
  }

  protected async runInternal(): Promise<void> {
    const allSources = await this.mediaSourceDB.getAll();

    for (const source of allSources) {
      if (source.type === 'local') {
        continue;
      }

      this.logger.info(
        'Scanning collections for %s media source %s (ID = %s)',
        source.type,
        source.name,
        source.uuid,
      );

      try {
        // A worker runs the sync so its database work never blocks streams.
        await this.workerPoolProvider().queueTask(
          {
            type: 'scan',
            target: { kind: 'collections', mediaSourceId: source.uuid },
          },
          null,
        );
      } catch (e) {
        this.logger.error(
          e,
          'Error scanning collections for %s media source %s (ID = %s)',
          source.type,
          source.name,
          source.uuid,
        );
      }
    }
  }
}
