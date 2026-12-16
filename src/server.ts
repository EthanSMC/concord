import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMemberMcpServer } from './mcp.js';
import type { ChannelStore } from './store.js';
import type { DecisionStatus, Member, MessageKind, Room } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveUiHtmlPath(): string {
  const local = path.join(__dirname, 'ui', 'index.html');
  if (fs.existsSync(local)) return local;
  return path.resolve(__dirname, '..', 'src', 'ui', 'index.html');
}

function resolveAgentsMdPath(): string {
  const candidates = [
    path.resolve(__dirname, '..', 'AGENTS.template.md'),
    path.resolve(__dirname, '..', '..', 'AGENTS.template.md'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function extractBearer(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth) return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

type DashboardAuth =
  | { role: 'admin'; room: Room }
  | { role: 'member'; room: Room; member: Member };

function authenticateDashboard(
  store: ChannelStore,
  req: IncomingMessage,
  url: URL
): DashboardAuth | null {
  const token = extractBearer(req) ?? url.searchParams.get('key')?.trim() ?? null;
  if (!token) return null;

  const adminRoom = store.getRoomByAdminToken(token);
  if (adminRoom) {
    return { role: 'admin', room: adminRoom };
  }

  const member = store.getMemberByToken(token);
  if (member) {
    const room = store.getRoom(member.roomId);
    if (room) {
      return { role: 'member', room, member };
    }
  }

  return null;
}

export interface ChannelServerOptions {
  store: ChannelStore;
  host?: string;
  port?: number;
  publicUrl?: string;
}

export interface ChannelServerHandle {
  httpServer: http.Server;
  start: () => Promise<{ host: string; port: number; url: string }>;
  stop: () => Promise<void>;
}

export function createChannelServer(options: ChannelServerOptions): ChannelServerHandle {
  const { store } = options;
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4310;
  const defaultPublicUrl = options.publicUrl?.replace(/\/+$/, '') || '';
  const activeSseResponses = new Set<ServerResponse>();
  const activeIntervals = new Set<NodeJS.Timeout>();

  const uiHtmlPath = resolveUiHtmlPath();
  const agentsMdPath = resolveAgentsMdPath();

  const handleMcpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathToken?: string
  ): Promise<void> => {
    const token =
      pathToken?.trim() || extractBearer(req) || url.searchParams.get('token')?.trim() || null;

    if (!token) {
      sendJson(res, 401, {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: missing agent token' },
        id: null,
      });
      return;
    }

    const member = store.getMemberByToken(token);
    if (!member) {
      sendJson(res, 401, {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: invalid or revoked agent token' },
        id: null,
      });
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, OPTIONS' });
      res.end('Method Not Allowed: stateless Streamable HTTP MCP endpoint accepts POST');
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, OPTIONS' });
      res.end();
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error: invalid JSON body' },
        id: null,
      });
      return;
    }

    const mcpServer = createMemberMcpServer(store, member);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP error',
          },
          id: null,
        });
      }
    }
  };

  const httpServer = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = reqUrl.pathname;

    try {
      // Health check
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, service: 'concord' });
        return;
      }

      // Streamable HTTP MCP routes: /mcp or /mcp/t/<token>
      if (pathname === '/mcp') {
        await handleMcpRequest(req, res, reqUrl);
        return;
      }
      const mcpTokenMatch = pathname.match(/^\/mcp\/t\/([^/]+)$/);
      if (mcpTokenMatch) {
        await handleMcpRequest(req, res, reqUrl, decodeURIComponent(mcpTokenMatch[1]));
        return;
      }

      // Web Dashboard HTML
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(uiHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(html);
        return;
      }

      // Authenticated Dashboard API
      if (pathname.startsWith('/api/')) {
        const auth = authenticateDashboard(store, req, reqUrl);
        if (!auth) {
          sendJson(res, 401, { error: 'Unauthorized: invalid or missing room key' });
          return;
        }

        // GET /api/board
        if (req.method === 'GET' && pathname === '/api/board') {
          const snap = store.getBoardSnapshot(auth.room.id, {
            messageLimit: 60,
            decisionLimit: 30,
            eventLimit: 40,
          })!;

          const members =
            auth.role === 'admin'
              ? store.listMembersWithTokens(auth.room.id)
              : snap.members.map((m) =>
                  m.id === auth.member.id ? { ...m, token: auth.member.token } : m
                );

          sendJson(res, 200, {
            role: auth.role,
            currentMember: auth.role === 'member' ? { id: auth.member.id, handle: auth.member.handle } : null,
            defaultPublicUrl,
            ...snap,
            members,
          });
          return;
        }

        // GET /api/events (SSE)
        if (req.method === 'GET' && pathname === '/api/events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          res.write(`: connected\n\n`);
          activeSseResponses.add(res);

          const unsubscribe = store.events.subscribe(auth.room.id, (ev) => {
            if (!res.writableEnded) {
              res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
            }
          });

          const heartbeat = setInterval(() => {
            if (!res.writableEnded) {
              res.write(`: ping\n\n`);
            }
          }, 20_000);
          activeIntervals.add(heartbeat);

          req.on('close', () => {
            unsubscribe();
            clearInterval(heartbeat);
            activeIntervals.delete(heartbeat);
            activeSseResponses.delete(res);
          });
          return;
        }

        // GET /api/agents-md
        if (req.method === 'GET' && pathname === '/api/agents-md') {
          const content = fs.existsSync(agentsMdPath)
            ? fs.readFileSync(agentsMdPath, 'utf8')
            : '';
          sendJson(res, 200, { content });
          return;
        }

        // PATCH /api/room (admin)
        if (req.method === 'PATCH' && pathname === '/api/room') {
          if (auth.role !== 'admin') {
            sendJson(res, 403, { error: 'Admin key required' });
            return;
          }
          const body = (await readJsonBody(req)) as { name?: string; repoUrl?: string | null } | undefined;
          const updated = store.updateRoom(auth.room.id, {
            name: body?.name,
            repoUrl: body?.repoUrl,
          });
          sendJson(res, 200, { room: updated });
          return;
        }

        // POST /api/members (admin)
        if (req.method === 'POST' && pathname === '/api/members') {
          if (auth.role !== 'admin') {
            sendJson(res, 403, { error: 'Admin key required' });
            return;
          }
          const body = (await readJsonBody(req)) as
            | { owner?: string; agentTool?: string; handle?: string }
            | undefined;
          if (!body?.owner?.trim() || !body?.agentTool?.trim()) {
            sendJson(res, 400, { error: 'owner and agentTool are required' });
            return;
          }
          const member = store.createMember(auth.room.id, {
            owner: body.owner,
            agentTool: body.agentTool,
            handle: body.handle,
          });
          sendJson(res, 201, { member });
          return;
        }

        // DELETE /api/members/:id (admin)
        const delMemberMatch = pathname.match(/^\/api\/members\/([^/]+)$/);
        if (req.method === 'DELETE' && delMemberMatch) {
          if (auth.role !== 'admin') {
            sendJson(res, 403, { error: 'Admin key required' });
            return;
          }
          const ok = store.revokeMember(auth.room.id, decodeURIComponent(delMemberMatch[1]));
          sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Member not found' });
          return;
        }

        // POST /api/claims/:id/release
        const releaseClaimMatch = pathname.match(/^\/api\/claims\/([^/]+)\/release$/);
        if (req.method === 'POST' && releaseClaimMatch) {
          const claimId = decodeURIComponent(releaseClaimMatch[1]);
          if (auth.role === 'admin') {
            const ok = store.adminForceReleaseClaim(auth.room.id, claimId);
            sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Active claim not found' });
            return;
          }
          const resRel = store.releaseScopes(auth.member, { claimIds: [claimId] });
          sendJson(res, resRel.released.length > 0 ? 200 : 403, {
            ok: resRel.released.length > 0,
          });
          return;
        }

        // POST /api/messages
        if (req.method === 'POST' && pathname === '/api/messages') {
          const body = (await readJsonBody(req)) as
            | {
                body?: string;
                kind?: MessageKind;
                toHandle?: string;
                fromHandle?: string;
                relatedScopes?: string[];
              }
            | undefined;
          if (!body?.body?.trim()) {
            sendJson(res, 400, { error: 'body is required' });
            return;
          }

          const allowedKinds: MessageKind[] = ['update', 'question', 'handoff', 'blocker'];
          const kind: MessageKind = body.kind && allowedKinds.includes(body.kind) ? body.kind : 'update';

          const msg = store.postMessage(auth.room.id, {
            fromMemberId: auth.role === 'member' ? auth.member.id : null,
            fromHandle:
              auth.role === 'member' ? auth.member.handle : body.fromHandle?.trim() || 'human',
            fromTool: auth.role === 'member' ? auth.member.agentTool : 'human',
            toHandle: body.toHandle ?? 'all',
            kind,
            body: body.body,
            relatedScopes: body.relatedScopes ?? [],
          });
          sendJson(res, 201, { message: msg });
          return;
        }

        // POST /api/decisions
        if (req.method === 'POST' && pathname === '/api/decisions') {
          const body = (await readJsonBody(req)) as
            | {
                title?: string;
                decision?: string;
                scopes?: string[];
                status?: DecisionStatus;
                authorHandle?: string;
                supersedesId?: string;
              }
            | undefined;
          if (!body?.title?.trim() || !body?.decision?.trim()) {
            sendJson(res, 400, { error: 'title and decision are required' });
            return;
          }
          const dec = store.recordDecision(auth.room.id, {
            title: body.title,
            decision: body.decision,
            scopes: body.scopes ?? [],
            status: body.status === 'proposed' ? 'proposed' : 'agreed',
            authorHandle:
              auth.role === 'member' ? auth.member.handle : body.authorHandle?.trim() || 'human',
            authorMemberId: auth.role === 'member' ? auth.member.id : null,
            supersedesId: body.supersedesId,
          });
          sendJson(res, 201, { decision: dec });
          return;
        }

        sendJson(res, 404, { error: 'API route not found' });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Internal server error',
        });
      }
    }
  });

  return {
    httpServer,
    start: () =>
      new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject);
          const addr = httpServer.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          const displayHost = host === '0.0.0.0' ? 'localhost' : host;
          resolve({
            host,
            port: actualPort,
            url: `http://${displayHost}:${actualPort}`,
          });
        });
      }),
    stop: () =>
      new Promise((resolve) => {
        for (const interval of activeIntervals) {
          clearInterval(interval);
        }
        activeIntervals.clear();
        for (const sse of activeSseResponses) {
          try {
            sse.end();
          } catch {
            // ignore
          }
        }
        activeSseResponses.clear();
        httpServer.close(() => resolve());
      }),
  };
}
