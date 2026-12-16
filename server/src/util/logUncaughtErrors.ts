import { LoggerFactory } from './logging/LoggerFactory.ts';

/**
 * Logs an uncaught error instead of letting Node end the thread. A worker
 * thread ended this way would take its running scan with it.
 */
export function logUncaughtErrors() {
  process.on('uncaughtException', (err) => {
    console.error(err, 'Uncaught exception');
    LoggerFactory.root.flush();
  });

  process.on('unhandledRejection', (err) => {
    console.error(err, 'Uncaught exception');
    LoggerFactory.root.flush();
  });
}
