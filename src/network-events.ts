import type { ServerResponse } from 'node:http';
import type { ChannelStore } from './store.js';

// This subscription carries no event payload, room name, identifier, message,
// task or cursor. The normal snapshot request rechecks every room grant.
export function watchNetwork(
  store: ChannelStore,
  session: { id: string; token: string },
  res: ServerResponse,
  streams: Set<ServerResponse>,
  intervals: Set<NodeJS.Timeout>
) {
  const stops = new Map<string, () => void>();
  let timer: NodeJS.Timeout | undefined;
  const active = () => !res.destroyed && !res.writableEnded;
  function valid() {
    if (!active()) return false;
    if (store.humans.active(session.id, session.token)) return true;
    res.end('data: expired\n\n');
    return false;
  }
  function sync() {
    const next = new Set(store.humans.rooms(session.id).map(room => room.id));
    let changed = false;
    for (const [room, stop] of stops) {
      if (next.has(room)) continue;
      changed = true;
      stop();
      stops.delete(room);
    }
    for (const room of next) {
      if (stops.has(room)) continue;
      const off = [store.events.subscribe(room, dirty), store.onListening(room, dirty), store.onQueued(room, dirty)];
      stops.set(room, () => off.forEach(stop => stop()));
      changed = true;
    }
    return changed;
  }
  // Burst traffic must not postpone the first update indefinitely. While
  // a write is backed up a single outstanding notification is sufficient.
  function dirty() {
    if (timer || !active()) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!valid()) return;
      sync();
      if (!res.writableNeedDrain) res.write('data: refresh\n\n');
    }, 250);
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  streams.add(res);
  sync();
  res.write(': connected\n\n');
  const heartbeat = setInterval(() => {
    if (!valid()) return;
    if (sync()) dirty();
    else if (!res.writableNeedDrain) res.write(': ping\n\n');
  }, 20000);
  intervals.add(heartbeat);
  res.once('close', () => {
    clearTimeout(timer);
    clearInterval(heartbeat);
    stops.forEach(stop => stop());
    stops.clear();
    streams.delete(res);
    intervals.delete(heartbeat);
  });
}
