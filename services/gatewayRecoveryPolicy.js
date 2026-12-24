export const GATEWAY_MAX_POST_ATTEMPTS = 3;
export const GATEWAY_POST_LEASE_MS = 2 * 60_000;

export function gatewayFailureResult(error) {
  const status = Number(error?.statusCode);
  const businessError = (status >= 400 && status < 500 && ![408, 429].includes(status))
    || ['ValidationError', 'CastError'].includes(error?.name);
  const conflictFields = error?.code === 'LOT_IDENTITY_CONFLICT'
    ? error.details?.differingFields : null;
  return {
    posted: false,
    status: 'FAILED',
    failureCode: businessError ? String(error.code || 'GATEWAY_VALIDATION_FAILED') : 'GATEWAY_TEMPORARY_FAILURE',
    retryTechnical: !businessError,
    message: businessError
      ? (String(error.message) + (conflictFields?.length ? `. Different fields: ${conflictFields.join(', ')}.` : '')).slice(0, 1000)
      : 'Inventory posting was interrupted. Check the server logs for technical details.',
  };
}

export function gatewayRecoveryFields(document, result, now = new Date()) {
  const prefix = 'inventoryRecovery.';
  const clear = {
    [`${prefix}nextAttemptAt`]: null,
    [`${prefix}leaseUntil`]: null,
    [`${prefix}leaseToken`]: null,
    [`${prefix}reviewRequired`]: false,
    [`${prefix}alertPendingAt`]: null,
    [`${prefix}failureCode`]: null,
  };
  if (result.posted || result.status === 'NOT_APPLICABLE') return clear;

  if (result.status === 'PENDING_MAPPING' && result.missingBom) {
    // A catalog correction can release this exact weighing. Keep the Pi
    // waiting for its label without exhausting the technical retry budget.
    return {
      ...clear,
      [`${prefix}failureCode`]: result.failureCode,
      [`${prefix}nextAttemptAt`]: new Date(+now + 5 * 60_000),
    };
  }

  const previous = document.inventoryRecovery || {};
  const attempts = Number(previous.attempts || 0) + 1;
  const needsReview = previous.reviewRequired || result.retryTechnical !== true
    || attempts >= GATEWAY_MAX_POST_ATTEMPTS;
  return {
    ...clear,
    [`${prefix}attempts`]: attempts,
    [`${prefix}failureCode`]: result.failureCode || 'GATEWAY_MAPPING_REQUIRED',
    [`${prefix}reviewRequired`]: needsReview,
    [`${prefix}nextAttemptAt`]: needsReview ? null : new Date(+now + 60_000 * 5 ** (attempts - 1)),
    [`${prefix}alertPendingAt`]: needsReview
      ? (previous.reviewRequired ? previous.alertPendingAt || null : now)
      : null,
  };
}
