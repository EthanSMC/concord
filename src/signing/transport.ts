import type { Call, Identity } from './device.js';
import { DelegationError, memberPattern, requireValid, validOrigin } from './protocol.js';

// The destination and agent credential come only from local configuration.
// No redirects, token-bearing URLs, room-provided endpoints or echoed bodies.
export function agentTransport(identity: Identity, token: string, request: typeof fetch = fetch): Call {
  const base = identity.service;
  requireValid(validOrigin(base) && memberPattern.test(identity.member) &&
    /^cc_[a-zA-Z0-9_-]{20,128}$/.test(token), 'invalid_local_session');
  return async <T>(input: Record<string, unknown>): Promise<T> => {
    const response = await request(base + '/api/agent/delegations', {
      method: 'POST', signal: AbortSignal.timeout(20_000), redirect: 'error', cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const code = typeof body?.error === 'string' && /^[a-z_]{1,48}$/.test(body.error)
        ? body.error : 'service_unavailable';
      throw new DelegationError(code, response.status);
    }
    return await response.json() as T;
  };
}
