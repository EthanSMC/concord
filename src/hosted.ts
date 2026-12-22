import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

// Single-process limits for the hosted instance. The private proxy must replace
// X-Concord-IP with the connection's source address, never a forwarded value.
export function hostedLimiter() {
  const counters = new Map<string, { requests: number; rooms: number }>();
  let minute = -1;
  let total = 0;
  let rooms = 0;
  return (req: IncomingMessage, creating: boolean, source?: string) => {
    const current = Math.floor(Date.now() / 60_000);
    if (minute !== current) {
      minute = current;
      total = rooms = 0;
      counters.clear();
    }
    if (++total > 6000) return false;
    const ip = source ?? String(req.headers['x-concord-ip'] || req.socket.remoteAddress);
    const count = counters.get(ip) ?? { requests: 0, rooms: 0 };
    counters.set(ip, count);
    if (++count.requests > 240) return false;
    return !creating || (++count.rooms <= 5 && ++rooms <= 60);
  };
}

export class InputError extends Error {}

// The private hosted proxy replaces X-Concord-IP. Direct installations
// must ignore caller-supplied forwarding headers, including X-Forwarded-For.
export function proposalSource(req: IncomingMessage, behindGateway: boolean) {
  const ip = (behindGateway && req.headers['x-concord-ip']) || req.socket.remoteAddress;
  if (typeof ip !== 'string' || !isIP(ip)) throw new InputError('Missing proposal source.');
  if (isIP(ip) === 4) return ip;
  // Group IPv6 privacy addresses by their network prefix for throttling.
  const normalized = new URL('http://[' + ip + ']').hostname.slice(1, -1);
  const mapped = normalized.match(/^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/);
  if (mapped) {
    const parts = mapped.slice(1).map(value => parseInt(value,16));
    return parts.flatMap(value => [value >> 8, value & 255]).join('.');
  }
  const [head, tail] = normalized.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const parts = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return parts.slice(0, 4).join(':') + '::/64';
}
