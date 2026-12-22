import assert from 'node:assert/strict';

const transportCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EADDRINUSE', 'EADDRNOTAVAIL',
  'ENOBUFS', 'EMFILE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'TimeoutError', 'AbortError',
]);

// Only wrap fetch itself. HTTP denials and permission assertions retain their
// original behavior. Never log a URL, request, response or exception chain.
export function loopbackFetch(stage: 'prepare' | 'submit', request: typeof fetch = fetch): typeof fetch {
  return async (url, init) => {
    const start = performance.now();
    try {
      return await request(url, init);
    } catch (error: any) {
      const code = [error?.cause?.code, error?.code, error?.name].find(value => transportCodes.has(value));
      throw Error('loopback setup ' + stage + ' failed after ' + Math.round(performance.now() - start) +
        'ms (' + (code ?? 'unknown transport error') + ')');
    }
  };
}

export function recentPage(stage: 'first' | 'previous' | 'outside', page: any, expected: number) {
  const label = 'recent history ' + stage;
  const states = ['delivery_unknown', 'retry_later', 'history_not_permitted', 'revoked', 'expired', 'denied', 'local_error'];
  if (page?.state !== 'history') {
    throw Error(label + ' failed (' + (states.includes(page?.state) ? page.state : 'unexpected state') + ')');
  }
  assert.ok(page.readOnly === true && page.history === 'recent:23', label + ' scope mismatch');
  assert.ok(Array.isArray(page.messages) && page.messages.every((m: any) =>
    Number.isSafeInteger(m?.messageSeq) && typeof m.body === 'string'), label + ' invalid list');
  assert.equal(page.messages.length, expected, label + ' page size mismatch');
  assert.ok(stage === 'first' ? page.before === page.messages[0].messageSeq : page.before === null,
    label + ' cursor mismatch');
}
