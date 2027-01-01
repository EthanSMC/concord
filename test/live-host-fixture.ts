import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

// Small disposable Unix control socket for injecting faults into the actual
// client transport. A separate CLI handles the persistent queue. The two
// transports deliberately disagree about which turn the host owns.
export async function fakeTurnHost(t: TestContext, home: string, thread: string) {
  const log = join(home, 'deliveries');
  const flag = (name: string) => existsSync(log + '.' + name);
  const hooks: { beforeTurn?: () => void; afterSteer?: () => void; refresh?: () => void } = {};
  const dir = join(home, '.codex', 'app-server-control');
  const path = join(dir, 'app-server-control.sock');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.on('error', () => socket.destroy());
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 6) {
        const long = (buffer[1] & 127) === 126;
        const n = long ? buffer.readUInt16BE(2) : buffer[1] & 127, head = long ? 8 : 6;
        if (buffer.length < head + n) return;
        const body = Buffer.from(buffer.subarray(head, head + n));
        for (let i = 0; i < n; i++) body[i] ^= buffer[head - 4 + i % 4];
        buffer = buffer.subarray(head + n);
        const { id, method, params } = JSON.parse(body.toString());
        if (!id) continue;
        const send = (result: unknown, error?: object) => {
          const data = Buffer.from(JSON.stringify({ id, result, error }));
          socket.write(Buffer.concat([Buffer.from(data.length < 126 ? [129, data.length]
            : [129, 126, data.length >> 8, data.length & 255]), data]));
        };
        const reject = (message: string) => send(undefined, { code: -32602, message });
        if (method === 'initialize') send({});
        else if (method === 'skills/list') {
          if (!params.forceReload || params.cwds?.length !== 1 || params.cwds[0] !== home) {
            reject('wrong skill scope');
            continue;
          }
          hooks.refresh?.();
          const skills = ['concord-task','concord-it-progress','concord-observe'].map(name => ({
            name, enabled: !flag('disabled-skill'),
            path: join(realpathSync(home),'.codex','skills',name,flag('wrong-skill') ? 'other.md' : 'SKILL.md'),
          }));
          send({ data: [{ cwd: home, skills }] });
        }
        else if (params.threadId !== thread) reject('wrong conversation');
        else if (method === 'thread/read' && params.includeTurns === false) {
          send({ thread: { id: flag('foreign') ? 'other' : thread, cwd: home, ephemeral: false,
            status: { type: flag('active') ? 'active' : 'idle' } } });
        } else if (method === 'thread/turns/list' && params.itemsView === 'notLoaded' && params.limit === 1) {
          hooks.beforeTurn?.();
          const next = { data: [{ id: flag('switched') ? 'fresh' : 'active', status: 'inProgress' }] };
          if (flag('switched') && flag('slow-successor')) setTimeout(() => send(next), 1950);
          else send(next);
        } else if (method === 'turn/steer') {
          if (flag('ended')) { reject('turn ended'); continue; }
          if (flag('switch') && !flag('switched')) {
            writeFileSync(log + '.switched', '');
            reject('turn changed');
            continue;
          }
          appendFileSync(log + '.steers', JSON.stringify(params) + '\n');
          hooks.afterSteer?.();
          if (flag('loststeer')) { socket.destroy(); return; }
          if (flag('internal')) send(undefined, { code: -32603, message: 'internal failure' });
          else send({ turnId: flag('mismatch') ? 'unrelated' : params.expectedTurnId });
        } else reject('unsupported');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  chmodSync(path, 0o600);
  t.after(() => { server.close(); });
  return hooks;
}
