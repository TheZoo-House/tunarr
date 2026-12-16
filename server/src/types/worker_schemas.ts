import { SlotScheduleResult, TimeSlotScheduleResult } from '@tunarr/types/api';
import { z } from 'zod/v4';
import {
  ChannelSlotScheduleRequest,
  ProgramsSlotScheduleRequest,
} from '../services/scheduling/RandomSlotSchedulerService.ts';
import { SlotIteratorStateSchema } from '../services/scheduling/slotIteratorState.ts';
import { SlotCheckpointSchema } from '../services/scheduling/slotCheckpoints.ts';
import {
  ChannelTimeSlotScheduleRequest,
  ProgramsTimeSlotScheduleRequest,
} from '../services/scheduling/TimeSlotSchedulerService.ts';

const BaseWorkerRequest = z.object({
  requestId: z.uuid(),
});

const WorkerRestartRequest = BaseWorkerRequest.extend({
  type: z.literal('restart'),
  code: z.number().optional(),
});

const WorkerStatusRequest = BaseWorkerRequest.extend({
  type: z.literal('status'),
});

export const WorkerScheduleTimeSlotsRequest = BaseWorkerRequest.extend({
  type: z.literal('time-slots'),
  request: z.discriminatedUnion('type', [
    ChannelTimeSlotScheduleRequest,
    ProgramsTimeSlotScheduleRequest,
  ]),
});

export type WorkerScheduleTimeSlotsRequest = z.infer<
  typeof WorkerScheduleTimeSlotsRequest
>;

export const WorkerScheduleSlotsRequest = z.object({
  ...BaseWorkerRequest.shape,
  type: z.literal('schedule-slots'),
  request: z.discriminatedUnion('type', [
    ChannelSlotScheduleRequest,
    ProgramsSlotScheduleRequest,
  ]),
});

export type WorkerScheduleSlotsRequest = z.infer<
  typeof WorkerScheduleSlotsRequest
>;

export const ScanTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('library'),
    libraryId: z.string(),
    force: z.boolean(),
    pathFilter: z.string().optional(),
    quick: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('media-source'),
    mediaSourceId: z.string(),
    force: z.boolean(),
    pathFilter: z.string().optional(),
  }),
  // The other long database jobs that used to stall streams.
  z.object({ kind: z.literal('collections'), mediaSourceId: z.string() }),
  z.object({ kind: z.literal('custom-show'), customShowId: z.string() }),
  // The guide lives on the main thread, so it picks the programs.
  z.object({
    kind: z.literal('subtitles'),
    programs: z.array(
      z.object({ programId: z.string(), mediaSourceId: z.string() }),
    ),
    channelIds: z.array(z.string()),
  }),
]);

export type ScanTarget = z.infer<typeof ScanTargetSchema>;

export const WorkerScanRequest = BaseWorkerRequest.extend({
  type: z.literal('scan'),
  target: ScanTargetSchema,
});

export type WorkerScanRequest = z.infer<typeof WorkerScanRequest>;

// Sent by the pool, not by queueTask callers: it aborts the running task with
// the given request ID. The worker handles it outside its task queue and does
// not reply.
export const WorkerCancelRequest = BaseWorkerRequest.extend({
  type: z.literal('cancel'),
  targetRequestId: z.string(),
});

export const WorkerRequest = z.discriminatedUnion('type', [
  WorkerRestartRequest,
  WorkerStatusRequest,
  WorkerScheduleTimeSlotsRequest,
  WorkerScheduleSlotsRequest,
  WorkerScanRequest,
  WorkerCancelRequest,
]);

export type WorkerRequest = z.infer<typeof WorkerRequest>;

export const WorkerEvent = z.object({
  type: z.literal('event'),
  eventType: z.enum(['started']),
  message: z.string().optional(),
});

export type WorkerEvent = z.infer<typeof WorkerEvent>;

export const ScanProgressEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('scanStart'), id: z.string() }),
  z.object({
    kind: z.literal('scanProgress'),
    id: z.string(),
    percentComplete: z.number(),
  }),
  z.object({ kind: z.literal('scanEnd'), id: z.string() }),
]);

export type ScanProgressEvent = z.infer<typeof ScanProgressEventSchema>;

// Progress a worker reports for one of its running tasks. The pool hands it to
// the onEvent callback the task was queued with.
export const WorkerTaskEvent = z.object({
  type: z.literal('task-event'),
  requestId: z.string(),
  event: ScanProgressEventSchema,
});

export type WorkerTaskEvent = z.infer<typeof WorkerTaskEvent>;

const WorkerErrorReply = z.object({
  type: z.literal('error'),
  message: z.string(),
  requestId: z.string(),
  httpCode: z.number().optional(),
});

export type WorkerErrorReply = z.infer<typeof WorkerErrorReply>;

const WorkerScanReply = z.object({
  type: z.literal('scan'),
});

const WorkerStatusReply = z.object({
  type: z.literal('status'),
  status: z.enum(['healthy']),
});

export const WorkerTimeSlotScheduleReply = z.object({
  type: z.literal('time-slots'),
  result: z.object({
    ...TimeSlotScheduleResult.shape,
    iteratorState: SlotIteratorStateSchema,
    checkpoints: SlotCheckpointSchema.array().optional(),
  }),
});

export type WorkerTimeSlotScheduleReply = z.infer<
  typeof WorkerTimeSlotScheduleReply
>;

const WorkerSlotScheduleReply = z.object({
  type: z.literal('schedule-slots'),
  result: z.object({
    ...SlotScheduleResult.shape,
    iteratorState: SlotIteratorStateSchema,
    checkpoints: SlotCheckpointSchema.array().optional(),
  }),
});

export type WorkerSlotScheduleReply = z.infer<typeof WorkerSlotScheduleReply>;

export type WorkerStatusReply = z.infer<typeof WorkerStatusReply>;

export const WorkerSuccessReply = z.object({
  type: z.literal('success'),
  requestId: z.string(),
  data: z.discriminatedUnion('type', [
    WorkerStatusReply,
    WorkerTimeSlotScheduleReply,
    WorkerSlotScheduleReply,
    WorkerScanReply,
  ]),
});

export type WorkerSuccessReply = z.infer<typeof WorkerSuccessReply>;

export const WorkerReply = z.discriminatedUnion('type', [
  WorkerErrorReply,
  WorkerSuccessReply,
]);

export type WorkerReply = z.infer<typeof WorkerReply>;

export const WorkerMessage = z.discriminatedUnion('type', [
  WorkerEvent,
  WorkerTaskEvent,
  WorkerReply,
]);

export type WorkerMessage = z.infer<typeof WorkerMessage>;

export const WorkerRequestToResponse = {
  status: WorkerStatusReply,
  restart: z.void(),
  'time-slots': WorkerTimeSlotScheduleReply,
  'schedule-slots': WorkerSlotScheduleReply,
  scan: WorkerScanReply,
  cancel: z.void(),
} as const;
