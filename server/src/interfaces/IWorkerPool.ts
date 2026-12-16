import type { StrictOmit } from 'ts-essentials';
import type z from 'zod/v4';
import type {
  ScanProgressEvent,
  WorkerRequest,
  WorkerRequestToResponse,
} from '../types/worker_schemas.ts';

export type QueueTaskOptions = {
  // Aborting cancels the task on the worker that runs it.
  signal?: AbortSignal;
  // Receives progress the worker reports while the task runs.
  onEvent?: (event: ScanProgressEvent) => void;
};

export interface IWorkerPool {
  start(): void;
  shutdown(timeout: number): Promise<void>;
  allReady(): Promise<void>;
  /**
   * @param timeout milliseconds before the task fails and its worker is
   * replaced. `null` sets no deadline, for work such as a library scan that
   * can legitimately run for hours.
   */
  queueTask<
    Req extends StrictOmit<WorkerRequest, 'requestId'>,
    Out = z.infer<(typeof WorkerRequestToResponse)[Req['type']]>,
  >(
    request: Req,
    timeout?: number | null,
    options?: QueueTaskOptions,
  ): Promise<Out>;
}
