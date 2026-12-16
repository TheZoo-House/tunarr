import { isNonEmptyString } from '@tunarr/shared/util';
import { inject, injectable } from 'inversify';
import PQueue from 'p-queue';
import { parentPort } from 'worker_threads';

import { TypedError, unwrapError } from '../types/errors.ts';
import { Result } from '../types/result.ts';
import type {
  ScanProgressEvent,
  WorkerReply,
  WorkerScanRequest,
  WorkerScheduleSlotsRequest,
  WorkerScheduleTimeSlotsRequest,
  WorkerSuccessReply,
  WorkerTaskEvent,
  WorkerTimeSlotScheduleReply,
} from '../types/worker_schemas.ts';
import { WorkerRequest, type WorkerEvent } from '../types/worker_schemas.ts';
import type { ISettingsDB } from '../db/interfaces/ISettingsDB.ts';
import type { MediaSourceApiFactory } from '../external/MediaSourceApiFactory.ts';
import { KEYS } from '../types/inject.ts';
import { InjectLogger } from '../util/inject.ts';
import type { Logger } from '../util/logging/LoggerFactory.ts';
import { SlotSchedulerService } from './scheduling/RandomSlotSchedulerService.ts';
import { MediaScanRunner } from './scanner/MediaScanRunner.ts';
import { MediaSourceProgressService } from './scanner/MediaSourceProgressService.ts';
import { TimeSlotSchedulerService } from './scheduling/TimeSlotSchedulerService.ts';

export function extractRequestId(message: unknown): string | undefined {
  if (
    typeof message === 'object' &&
    message !== null &&
    'requestId' in message &&
    typeof message.requestId === 'string' &&
    isNonEmptyString(message.requestId)
  ) {
    return message.requestId;
  }
  return;
}

@injectable()
export class TunarrWorker {
  #queue: PQueue;
  #scans = new Map<string, AbortController>();

  @InjectLogger() declare private readonly logger: Logger;

  constructor(
    @inject(TimeSlotSchedulerService)
    private timeSlotSchedulerService: TimeSlotSchedulerService,
    @inject(SlotSchedulerService)
    private slotSchedulerService: SlotSchedulerService,
    @inject(MediaScanRunner)
    private scanRunner: MediaScanRunner,
    @inject(MediaSourceProgressService)
    private progressService: MediaSourceProgressService,
    @inject(KEYS.SettingsDB) private settingsDB: ISettingsDB,
    @inject(KEYS.MediaSourceApiFactory)
    private mediaSourceApiFactory: () => MediaSourceApiFactory,
  ) {
    // How many tasks the worker pool can handle simultaneously
    // TODO: Make this configurable
    this.#queue = new PQueue({
      concurrency: 2,
    });
  }

  start() {
    this.logger.info('Tunarr worker started');
    parentPort?.postMessage({
      type: 'event',
      eventType: 'started',
      message: 'Worker successfully started!',
    } satisfies WorkerEvent);

    parentPort?.on('message', (message: unknown) => {
      this.handleMessage(message);
    });
  }

  handleMessage(message: unknown) {
    const parsed = WorkerRequest.safeParse(message);
    if (parsed.error) {
      this.logger.error(parsed.error, 'Error parsing worker request message');
      const requestId = extractRequestId(message);
      if (requestId) {
        this.sendReply({
          type: 'error',
          requestId,
          message: parsed.error.message,
        });
      }
      return;
    }

    const request = parsed.data;
    switch (request.type) {
      case 'cancel':
        this.#scans.get(request.targetRequestId)?.abort();
        return;
      // A scan can run for hours. It stays out of the task queue so it never
      // holds a slot that schedule requests need.
      case 'scan':
        this.handleScan(request).catch(console.error);
        return;
      case 'status':
      case 'time-slots':
      case 'schedule-slots':
      case 'restart':
        break;
    }

    this.#queue
      .add(async () => {
        const requestId = request.requestId;

        switch (request.type) {
          case 'status':
            this.sendSuccessReply(requestId, {
              type: 'status',
              status: 'healthy',
            });
            break;
          case 'time-slots':
            return this.handleTimeSlots(request);
          case 'schedule-slots':
            return this.handleSlots(request);
          case 'restart':
            process.exit(request.code ?? 1);
        }
      })
      .catch(console.error);
  }

  private async handleScan(req: WorkerScanRequest) {
    const controller = new AbortController();
    this.#scans.set(req.requestId, controller);

    // The scanners report progress to this thread's progress service. The
    // parent's copy is the one the UI reads, so each change is sent there.
    const forward = (event: ScanProgressEvent) =>
      parentPort?.postMessage({
        type: 'task-event',
        requestId: req.requestId,
        event,
      } satisfies WorkerTaskEvent);
    const onStart = (id: string) => forward({ kind: 'scanStart', id });
    const onProgress = (id: string, percentComplete: number) =>
      forward({ kind: 'scanProgress', id, percentComplete });
    const onEnd = (id: string) => forward({ kind: 'scanEnd', id });
    this.progressService.on('scanStart', onStart);
    this.progressService.on('scanProgress', onProgress);
    this.progressService.on('scanEnd', onEnd);

    // The main thread may have changed settings such as the ffprobe path, or
    // a media source's URL or token, since this worker last read them.
    const result = await Result.attemptAsync(async () => {
      await this.settingsDB.reload();
      this.mediaSourceApiFactory().clearCachedClients();
      await this.scanRunner.run(req.target, controller.signal);
    }).finally(() => {
      this.#scans.delete(req.requestId);
      this.progressService.off('scanStart', onStart);
      this.progressService.off('scanProgress', onProgress);
      this.progressService.off('scanEnd', onEnd);
    });

    if (result.isFailure()) {
      this.replyWithError(req.requestId, result.error);
      return;
    }
    this.sendSuccessReply(req.requestId, { type: 'scan' });
  }

  private async handleTimeSlots(req: WorkerScheduleTimeSlotsRequest) {
    const result = await Result.attemptAsync(() =>
      this.timeSlotSchedulerService.schedule(req.request),
    );

    if (result.isFailure()) {
      this.replyWithError(req.requestId, result.error);
      return;
    }

    this.sendSuccessReply(req.requestId, {
      result: result.get(),
      type: 'time-slots',
    } satisfies WorkerTimeSlotScheduleReply);
  }

  private async handleSlots(req: WorkerScheduleSlotsRequest) {
    const result = await Result.attemptAsync(() =>
      this.slotSchedulerService.schedule(req.request),
    );

    if (result.isFailure()) {
      this.replyWithError(req.requestId, result.error);
      return;
    }

    this.sendSuccessReply(req.requestId, {
      result: result.get(),
      type: 'schedule-slots',
    });
  }

  private sendSuccessReply(
    requestId: string,
    data: WorkerSuccessReply['data'],
  ) {
    this.sendReply({
      type: 'success',
      data,
      requestId,
    });
  }

  private replyWithError(requestId: string, wrapped: Error) {
    const error = unwrapError(wrapped);
    this.logger.error(error);
    this.sendReply({
      type: 'error',
      requestId,
      message: error.message,
      httpCode: error instanceof TypedError ? error.httpCode : undefined,
    });
  }

  private sendReply(reply: WorkerReply) {
    parentPort?.postMessage(reply);
  }
}
