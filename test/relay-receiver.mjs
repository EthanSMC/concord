// Test fixture only. Keep transport, authentication, independent bundle review
// and the existing ready handshake in the two-machine adapter. Supply one
// receiver per run. Only an explicit HTTP 204 permits another poll.
//   const peer = relayReceiver();
//   await peer.pair(checkPeer);
//   while (!await peer.receive(getResponse, openPacket, verifyAndStage)) await wait();
//   // After independent review: await peer.ready(sendAndConfirmReady);
// The adapter must not start test traffic until the matching ready receipt.
const known = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
  'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES', 'EPERM', 'ENOENT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_ASSERTION',
]);

function reason(error) {
  // Some Node fetch errors nest the actual socket failure under an
  // AggregateError. Inspect only a bounded number of codes, never messages.
  const queue = [error?.cause, error];
  for (let n = 0; n < 12 && n < queue.length; n++) {
    const cause = queue[n];
    if (known.has(cause?.code)) return cause.code;
    if (cause?.cause) queue.push(cause.cause);
    if (Array.isArray(cause?.errors)) queue.push(...cause.errors.slice(0, 4));
  }
  if (error?.name === 'TimeoutError') return 'timeout';
  if (error?.name === 'AbortError') return 'aborted';
  return error instanceof TypeError ? 'type_error' : 'failed';
}

const limit = 600000;
async function boundedBody(response) {
  if (!response.body || !response.headers) throw Error();
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    await response.body?.cancel();
    throw Error();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw Error();
    chunks.push(chunk);
  }
  if (!size || (length !== null && size !== Number(length))) throw Error();
  return Buffer.concat(chunks, size);
}

// Pass the same deadline to both the transport and the diagnostic wrapper.
// A stalled callback must leave a terminal record even if it ignores abort.
export function relayReceiver(report = event => console.log(JSON.stringify(event)), signal) {
  let state = 'initial';
  function take(expected) {
    if (state !== expected) throw Error('Relay phase already used or out of order');
    state = 'in_flight';
  }
  async function stage(phase, work) {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    let value, onAbort;
    try {
      if (!signal) {
        value = await work();
      } else {
        signal.throwIfAborted();
        const expired = new Promise((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        value = await Promise.race([work(), expired]);
        signal.throwIfAborted();
      }
    } catch (error) {
      state = 'stopped';
      const code = reason(signal?.aborted ? signal.reason : error);
      report({ phase, ms: elapsed(), code });
      throw Error('Relay stopped at ' + phase + ' (' + code + ')');
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    const status = phase === 'receive' ? value?.status : undefined;
    if (phase === 'receive' && status !== 200 && status !== 204) {
      state = 'stopped';
      report({ phase, ms: elapsed(), code: 'http_status',
        ...(Number.isInteger(status) && status >= 100 && status <= 599 && { status }) });
      try { void value?.body?.cancel().catch(() => {}); } catch { /* Keep the original status. */ }
      throw Error('Relay stopped at receive (http_status)');
    }
    report({ phase, ms: elapsed(), code: 'ok',
      ...(Number.isInteger(status) && status >= 100 && status <= 599 && { status }) });
    return value;
  }
  async function confirmed(work) {
    if (await work() !== true) throw Error();
  }
  return {
    async pair(check) {
      take('initial');
      await stage('pair', () => confirmed(check));
      state = 'paired';
    },
    async receive(request, open, verify, waitAfterEmpty) {
      take('paired');
      const response = await stage('receive', request);
      if (response?.status === 204) {
        if (waitAfterEmpty) await stage('wait', waitAfterEmpty);
        state = 'paired';
        return false;
      }
      const bytes = await stage('body', () => boundedBody(response));
      const packet = await stage('open', () => open(bytes));
      await stage('verify', () => confirmed(() => verify(packet)));
      state = 'verified';
      return true;
    },
    async ready(acknowledge) {
      take('verified');
      await stage('ready', () => confirmed(acknowledge));
      state = 'ready';
    },
  };
}
