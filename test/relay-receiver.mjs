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
  for (const cause of [error?.cause, error]) {
    if (known.has(cause?.code)) return cause.code;
  }
  if (error?.name === 'TimeoutError') return 'timeout';
  if (error?.name === 'AbortError') return 'aborted';
  return error instanceof TypeError ? 'type_error' : 'failed';
}

const limit = 600000;
async function boundedBody(response) {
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

export function relayReceiver(report = event => console.log(JSON.stringify(event))) {
  let state = 'initial';
  function take(expected) {
    if (state !== expected) throw Error('Relay phase already used or out of order');
    state = 'in_flight';
  }
  async function stage(phase, work) {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    let value;
    try {
      value = await work();
    } catch (error) {
      state = 'stopped';
      const code = reason(error);
      report({ phase, ms: elapsed(), code });
      throw Error('Relay stopped at ' + phase + ' (' + code + ')');
    }
    const status = phase === 'receive' ? value?.status : undefined;
    if (phase === 'receive' && status !== 200 && status !== 204) {
      state = 'stopped';
      report({ phase, ms: elapsed(), code: 'http_status',
        ...(Number.isInteger(status) && status >= 100 && status <= 599 && { status }) });
      try { await value?.body?.cancel(); } catch { /* Keep the original status. */ }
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
    async receive(request, open, verify) {
      take('paired');
      const response = await stage('receive', request);
      if (response?.status === 204) {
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
