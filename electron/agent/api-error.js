'use strict';

/**
 * The one error type every provider dialect throws. The UI unwraps its message
 * as-is, so the text must already be fit for the user.
 */
class ApiError extends Error {
  constructor(message, { code = null, status = null, payload = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.payload = payload;
  }
}

/**
 * fetch with a deadline for the short requests (model list, recognition). The
 * chat itself has no deadline: a reasoning model may stay silent for minutes.
 */
async function fetchWithTimeout(url, init, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  try {
    return await fetch(url, { ...init, signal });
  } catch (error) {
    if (deadline.aborted && !init.signal?.aborted) {
      throw new ApiError(`API не ответил за ${Math.round(timeoutMs / 1000)} с — проверьте адрес и сеть.`, { code: 'TIMEOUT' });
    }
    throw error;
  }
}

module.exports = { ApiError, fetchWithTimeout };
