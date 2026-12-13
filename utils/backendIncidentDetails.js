// Only use locally defined error labels in owner notifications. Exception messages,
// caller-provided identifiers, stack traces and request data never enter the outbox.
const networkErrorCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'EPIPE']);
const timeoutErrorCodes = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT']);
const databaseErrorNames = new Set([
  'MongoNetworkError', 'MongooseServerSelectionError', 'MongoServerSelectionError',
  'MongoNotConnectedError', 'MongoTopologyClosedError',
]);
const timeoutErrorNames = new Set(['MongoNetworkTimeoutError', 'MongoOperationTimeoutError', 'TimeoutError']);

export const BACKEND_FAILURE_TYPES = Object.freeze({
  server: 'Server error',
  database: 'Database connection error',
  network: 'Dependency connection error',
  timeout: 'Dependency timeout',
  stalled: 'Slow or stalled request',
  recovered: 'Database connection recovered',
});

export function classifyBackendError(error) {
  if (timeoutErrorNames.has(error?.name) || timeoutErrorCodes.has(error?.code)) return 'timeout';
  if (databaseErrorNames.has(error?.name)) return 'database';
  if (networkErrorCodes.has(error?.code)) return 'network';
  return 'server';
}
