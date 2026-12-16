import type { IncomingMessage } from 'node:http';

// Single-process limits for the hosted instance. The private proxy must replace
// X-Concord-IP with the connection's source address, never a forwarded value.
export function hostedLimiter() {
  const counters = new Map<string, { requests: number; rooms: number }>();
  let minute = -1;
  let total = 0;
  let rooms = 0;
  return (req: IncomingMessage, creating: boolean) => {
    const current = Math.floor(Date.now() / 60_000);
    if (minute !== current) {
      minute = current;
      total = rooms = 0;
      counters.clear();
    }
    if (++total > 6000) return false;
    const ip = String(req.headers['x-concord-ip'] || req.socket.remoteAddress);
    const count = counters.get(ip) ?? { requests: 0, rooms: 0 };
    counters.set(ip, count);
    if (++count.requests > 240) return false;
    return !creating || (++count.rooms <= 5 && ++rooms <= 60);
  };
}

export class InputError extends Error {}
