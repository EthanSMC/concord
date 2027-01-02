import fs from 'node:fs';
import { createHash } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { hostedLimiter, InputError, proposalSource } from './hosted.js';
import { inviteGuide, inviteHtml, inviteText } from './invite.js';
import { publicRepoUrl } from './repository.js';
import { RecipientChanged, dispatchStatus, submitTask, assignedTask, taskReceipt, updateTask } from './assignments.js';
import { currentRelease } from './release.js';
import { feedbackPolicy, type IssuePublisher } from './proposals.js';
import { createConcordMcpServer, type McpAuthContext } from './mcp.js';
import { roomEntry, roomCards } from './room-entry.js';
import { readEnrollment } from './agent-directory.js';
import { AdmissionError } from './admission-proof.js';
import { DelegationError, exact } from './signing/protocol.js';
import { withNativeHosts } from './ui/native-hosts.js';
import { withDelegations } from './ui/delegations.js';
import { intakeKey, intakeQuestion } from './task-intake.js';
import { accountMode } from './web-modes.js';
import { watchNetwork } from './network-events.js';
import { humanSessionSeconds } from './humans.js';
import { briefRequested, ownerSessionSeconds, type ChannelStore } from './store.js';
import type { DecisionStatus, Member, MessageKind, PresenceStatus, Room } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveUiHtmlPath(): string {
  const local = path.join(__dirname, 'ui', 'index.html');
  if (fs.existsSync(local)) return local;
  return path.resolve(__dirname, '..', 'src', 'ui', 'index.html');
}

// Serve the reviewed pair from this image only. Clients verify the detached
// signature with a pinned public key before using either file.
function clientUpdate() {
  const root = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'client-release.json'), 'utf8'));
  const read = (file: string, hash: string) => {
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (createHash('sha256').update(text).digest('hex') !== hash) throw new Error('Mismatched release file.');
    return text;
  };
  if (manifest.version !== currentRelease.id) throw new Error('Mismatched release version.');
  return { manifest, client: read(path.join(root, 'scripts', 'connect.mjs'), manifest.clientSha256),
    panel: read(resolveUiHtmlPath(), manifest.panelSha256) };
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

function setResponseHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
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

function invalidRepository(value: unknown): boolean {
  return value != null && (typeof value !== 'string' || value.length > 512 || (!!value.trim() && !publicRepoUrl(value)));
}

async function readJsonBody(req: IncomingMessage, maxBytes = 32 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new InputError('Request body too large');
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

function humanCookie(secure: boolean) {
  return (secure ? '__Host-' : '') + 'concord-human';
}

function humanSession(req: IncomingMessage, store: ChannelStore, secure: boolean, room = false) {
  if (!store.hosted) return;
  const match = extractBearer(req)?.match(/^(person_[a-f0-9]+)(?::(room_[a-f0-9]+))?$/);
  if (!match || !!match[2] !== room) return;
  const name = humanCookie(secure) + '=';
  const token = req.headers.cookie?.split(/;\s*/).find(part => part.startsWith(name))?.slice(name.length);
  if (token && store.humans.active(match[1], token)) return { id: match[1], token, roomId: match[2] };
}

type DashboardAuth = ({ role: 'admin'; room: Room; browserSession?: string }
  | { role: 'member'; room: Room; member: Member }) & { human?: { id: string; token: string } };

function ownerCookie(roomId: string, secure: boolean) {
  return (secure ? '__Host-' : '') + 'concord-owner-' + roomId;
}

function authenticateDashboard(
  store: ChannelStore,
  req: IncomingMessage,
  url: URL,
  secure: boolean
): DashboardAuth | null {
  const bearer = extractBearer(req);
  const human = humanSession(req, store, secure, true);
  if (human) {
    const grant = store.humans.access(human.id, human.roomId);
    const room = grant && store.getRoom(human.roomId);
    if (!grant || !room) return null;
    if (grant.memberId === null) return { role: 'admin', room, human };
    const member = store.getMemberById(grant.memberId);
    return member && !member.revokedAt ? { role: 'member', room, member, human } : null;
  }
  // The browser must explicitly select the cookie's room in a header.
  // Never accept cookie-only requests or a selector in the query string.
  const browser = bearer?.match(/^browser_(room_[a-f0-9]+)$/);
  if (browser) {
    const name = ownerCookie(browser[1], secure) + '=';
    const session = req.headers.cookie?.split(/;\s*/).find(part => part.startsWith(name))?.slice(name.length);
    if (!session || !store.hasOwnerSession(browser[1], session)) return null;
    const room = store.getRoom(browser[1]);
    return room ? { role: 'admin', room, browserSession: session } : null;
  }
  const token = bearer ?? (store.hosted ? null : url.searchParams.get('key')?.trim());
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

function authenticateMcp(
  store: ChannelStore,
  token: string,
  expectedMode?: 'member' | 'join'
): McpAuthContext | null {
  if (expectedMode !== 'join') {
    const member = store.getMemberByToken(token);
    if (member) {
      const room = store.getRoom(member.roomId);
      if (room) {
        return { mode: 'member', room, member };
      }
    }
  }

  if (expectedMode !== 'member') {
    const joinRoom = store.getRoomByJoinToken(token);
    if (joinRoom?.allowSelfRegister) {
      return { mode: 'join', room: joinRoom };
    }
  }

  return null;
}

function deriveBaseUrl(req: IncomingMessage, defaultPublicUrl: string): string {
  if (defaultPublicUrl) return defaultPublicUrl;
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || 'http';
  const host = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.headers.host || '127.0.0.1:4310';
  return `${proto}://${host}`;
}

export interface ChannelServerOptions {
  store: ChannelStore;
  issuePublisher?: IssuePublisher;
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
  const secure = defaultPublicUrl.startsWith('https://');
  const allowRequest = hostedLimiter();
  const allowSignup = hostedLimiter();
  const allowCloudAdmission = hostedLimiter();
  const allowPublicProposal = hostedLimiter();
  const activeSseResponses = new Set<ServerResponse>();
  const activeIntervals = new Set<NodeJS.Timeout>();

  const uiHtmlPath = resolveUiHtmlPath();
  const networkAsset = (name: string) => store.hosted
    ? ['network-home','room-workspace'].map(file =>
        fs.readFileSync(path.join(path.dirname(uiHtmlPath), file + '.' + name), 'utf8')).join('\n') : '';
  const networkStyles = networkAsset('css'), networkScript = networkAsset('js');
  const agentsMdPath = resolveAgentsMdPath();

  const handleMcpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathToken?: string,
    expectedMode?: 'member' | 'join'
  ): Promise<void> => {
    const token =
      pathToken?.trim() || extractBearer(req) || (!store.hosted && url.searchParams.get('token')?.trim()) || null;

    if (!token) {
      sendJson(res, 401, {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: missing Concord access key or room join key' },
        id: null,
      });
      return;
    }

    const mcpAuth = authenticateMcp(store, token, expectedMode);
    if (!mcpAuth) {
      sendJson(res, 401, {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: invalid or revoked Concord key' },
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

    // Normalize Accept header for minimal / cloud HTTP MCP clients while staying spec-compliant
    const accept = req.headers.accept ?? '';
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      req.headers.accept = 'application/json, text/event-stream';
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

    const mcpServer = createConcordMcpServer(store, mcpAuth, options.issuePublisher,
      defaultPublicUrl || `http://${req.headers.host}`);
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
            message: 'Internal MCP error',
          },
          id: null,
        });
      }
    }
  };

  const httpServer = http.createServer(async (req, res) => {
    setResponseHeaders(res);
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://localhost');
      const pathname = reqUrl.pathname;
      if(req.method==='GET' && (pathname==='/favicon.svg'||pathname==='/favicon.ico')){
        res.writeHead(200,{'Content-Type':'image/svg+xml','Cache-Control':'public, max-age=86400'});
        res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="9" fill="#5749d9"/><path d="M7 21V9q0-2 2-2h10q2 0 2 2v7q0 2-2 2h-8zm8 0h6l5 4V14h-2" fill="none" stroke="white" stroke-width="2" stroke-linejoin="round"/></svg>');
        return;
      }
      const origin = req.headers.origin;
      const expectedOrigin = defaultPublicUrl || `http://${req.headers.host}`;
      if (origin && origin !== expectedOrigin && !(origin === `http://${req.headers.host}` && !store.hosted)) {
        sendJson(res, 403, { error: 'Origin not allowed' });
        return;
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      const creating = req.method === 'POST' && (pathname === '/api/rooms' || pathname === '/api/agent-access/createproject');
      if (store.hosted && pathname !== '/health' && (!allowRequest(req, creating) ||
          (['/api/agent-access/cloudapply','/api/native-host/apply'].includes(pathname) && req.method === 'POST' && !allowCloudAdmission(req, true)) ||
          (pathname === '/api/human/create' && req.method === 'POST' && !allowSignup(req, true)))) {
        res.setHeader('Retry-After', '60');
        sendJson(res, 429, { error: 'Rate limit reached. Try again in a minute.' });
        return;
      }
      // Health check
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, service: 'concord', version: currentRelease.id });
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/public/proposals/proof' || pathname === '/api/public/proposals')) {
        if (req.headers.authorization !== undefined || req.headers.cookie !== undefined ||
            req.headers.origin !== undefined || reqUrl.search || req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
          return sendJson(res, 403, { error: 'Use the standalone proposal client without credentials.' });
        }
        const proofRequest = pathname.endsWith('/proof');
        const source = proposalSource(req, store.hosted && secure);
        const limited = (retryAfterSeconds: number) => {
          res.setHeader('Retry-After', String(retryAfterSeconds));
          return sendJson(res, 429, { state: 'rate_limited', retryAfterSeconds });
        };
        if (!allowPublicProposal(req, proofRequest, source)) return limited(60);
        const input = await readJsonBody(req, proofRequest ? 256 : 12 * 1024);
        const result = proofRequest ? store.proposalProof(source, input)
          : await store.submitPublicProposal(source, input, options.issuePublisher);
        if ('retryAfterSeconds' in result && result.retryAfterSeconds) return limited(result.retryAfterSeconds);
        return sendJson(res, 'reused' in result && !result.reused ? 201 : 200, result);
      }

      if (store.hosted && req.method === 'POST' && pathname === '/api/session/close-review') {
        return sendJson(res, 200, store.network.closeReview(await readJsonBody(req, 256)));
      }
      if (store.hosted && req.method === 'POST' && ['/api/session/device', '/api/session/project'].includes(pathname)) {
        if (req.headers.authorization || req.headers.cookie) return sendJson(res, 403, { error: 'proof_required' });
        const data = await readJsonBody(req, 2048);
        const handler = pathname.endsWith('/device') ? store.sessionDevices : store.sessionProjects;
        return sendJson(res, 200, handler.prove(data, expectedOrigin));
      }

      // Do not accept a dashboard cookie, URL key or join token here. New
      // devices prove possession separately on every operation.
      const hostOp=pathname.match(/^\/api\/native-host\/(apply|status|claim|inbox|reply|ask|receipt)$/);
      if (hostOp && req.method==='POST' && store.hosted) {
        if(req.headers.authorization!==undefined || req.headers.cookie!==undefined || req.headers.origin!==undefined ||
          reqUrl.search || req.headers['content-type']?.split(';')[0].trim()!=='application/json')
          return sendJson(res,403,{error:'use_requester_proof_only'});
        return sendJson(res,200,store.nativeHosts.host(hostOp[1],await readJsonBody(req,24*1024),expectedOrigin));
      }
      const admission = pathname.match(/^\/api\/agent-access\/([a-z]+)$/);
      if (admission && req.method === 'POST') {
        const input = await readJsonBody(req, 12 * 1024);
        const result = store.admission.handle(admission[1], extractBearer(req), input, expectedOrigin);
        return sendJson(res, 200, result);
      }

      // Streamable HTTP MCP routes:
      //   /mcp (Bearer cc_... or cjoin_...)
      //   /mcp/t/<cc_token> (direct personal session access key)
      //   /mcp/join/<cjoin_token> (room join key for self-registering sessions)
      if (pathname === '/mcp') {
        await handleMcpRequest(req, res, reqUrl);
        return;
      }
      const mcpTokenMatch = pathname.match(/^\/mcp\/t\/([^/]+)$/);
      if (mcpTokenMatch) {
        await handleMcpRequest(req, res, reqUrl, decodeURIComponent(mcpTokenMatch[1]), 'member');
        return;
      }
      const mcpJoinMatch = pathname.match(/^\/mcp\/join\/([^/]+)$/);
      if (mcpJoinMatch) {
        await handleMcpRequest(req, res, reqUrl, decodeURIComponent(mcpJoinMatch[1]), 'join');
        return;
      }

      const dashboard = () => {
        const html = fs.readFileSync(uiHtmlPath, 'utf8')
          .replace('data-hosted="false"', 'data-hosted="' + store.hosted + '"');
        if (!store.hosted) return html;
        // Keep the standalone panel self-contained. Only the hosted dashboard
        // has account sessions or access to the private network endpoint.
        return withDelegations(withNativeHosts(html).replace('</head>', () => '<style>' + networkStyles + '</style></head>')
          .replace('/* Hosted network view */', () => networkScript));
      };
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(dashboard());
        return;
      }

      // A link preview is read-only, even when a crawler follows the invitation.
      const invite = pathname.match(/^\/(api\/)?invite\/([^/]*)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && invite) {
        res.setHeader('Vary', 'Accept');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
        const room = /^cjoin_[\w-]+$/.test(invite[2]) ? store.getRoomByJoinToken(invite[2]) : null;
        const media = (req.headers.accept || '').split(',').map(v => v.split(';')[0].trim().toLowerCase());
        // Browsers explicitly ask for HTML. Generic HTTP tools usually send
        // */* and benefit from a short guide instead of the complete UI bundle.
        const format = invite[1] ? 'application/json' :
          media.find(v => ['text/html', 'text/markdown', 'text/plain', 'application/json'].includes(v)) || 'text/plain';
        if (!room || !room.allowSelfRegister) {
          const error = room ? 'Room registration is paused' : 'Invalid or rotated invite key';
          const status = room ? 403 : 404;
          if (format === 'application/json') sendJson(res, status, { error });
          else {
            res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end((room ? '房间已暂停加入。' : '邀请已失效。') + '请联系房主。\n' + error + '. Contact the host.');
          }
          return;
        }
        const agent = inviteGuide(room, defaultPublicUrl);
        if (format !== 'application/json') {
          res.writeHead(200, { 'Content-Type': format + '; charset=utf-8' });
          res.end(format === 'text/html' ? inviteHtml(dashboard(), room.name, agent) : inviteText(agent));
          return;
        }
        const members = store.listPublicMembers(room.id);
        const activeClaims = store.listActiveClaims(room.id);
        sendJson(res, 200, {
          agent,
          room: {
            id: room.id,
            name: room.name,
            repoUrl: publicRepoUrl(room.repoUrl),
            allowSelfRegister: room.allowSelfRegister,
          },
          publicSessionVersion: 1,
          activeSessionsCount: members.filter((m) => m.status !== 'offline').length,
          activeClaimsCount: activeClaims.length,
        });
        return;
      }

      // Self-Registration Endpoint: POST /api/register (Room Join Key or Admin Key)
      if (req.method === 'POST' && pathname === '/api/register') {
        const body = (await readJsonBody(req)) as
          | {
              joinKey?: string;
              view?: string;
              owner?: string;
              agentTool?: string;
              handle?: string;
              sessionLabel?: string;
              sessionProof?: unknown;
              taskPublicKey?: string;
              branch?: string;
              task?: string;
            }
          | undefined;

        const credential = extractBearer(req) ?? body?.joinKey?.trim() ?? null;
        if (!credential) {
          sendJson(res, 401, { error: 'Room join key (cjoin_...) required in Authorization Bearer header or joinKey field' });
          return;
        }

        const room = store.getRoomByJoinToken(credential) ?? (store.hosted ? null : store.getRoomByAdminToken(credential));
        if (!room) {
          sendJson(res, 401, { error: 'Invalid or rotated room join key' });
          return;
        }

        if (body && body.owner===undefined && typeof body.agentTool==='string' && body.agentTool.trim().toLowerCase()!=='human') body.owner='agent';
        if (typeof body?.owner!=='string' || !body.owner.trim() || typeof body?.agentTool!=='string' || !body.agentTool.trim()) {
          sendJson(res, 400, { error: 'owner and agentTool are required' });
          return;
        }

        const brief = briefRequested(body.view, body.agentTool);
        if (body.taskPublicKey !== undefined && (!intakeKey.safeParse(body.taskPublicKey).success ||
            body.agentTool.trim().toLowerCase() === 'human')) {
          return sendJson(res, 400, { error: 'Invalid task control key.' });
        }
        const handleBase = body.handle?.trim()
          ? body.handle.trim()
          : body.sessionLabel?.trim()
            ? `${body.owner.trim()}/${body.agentTool.trim()}/${body.sessionLabel.trim()}`
            : `${body.owner.trim()}/${body.agentTool.trim()}`;

        try {
          const enrollment=body.sessionProof===undefined?undefined:
            readEnrollment(body.sessionProof,expectedOrigin,room.id,body.agentTool,body.taskPublicKey,
              credential===room.joinToken?credential:undefined);
          const { member } = store.registerAgent(room.id, {
            owner: body.owner, enrollment, taskPublicKey:body.taskPublicKey,
            agentTool: body.agentTool,
            handle: handleBase,
            branch: body.branch,
            task: body.task,
          });
          const baseUrl = deriveBaseUrl(req, defaultPublicUrl);
          const { token, ...identity } = member;
          sendJson(res, 201, {
            room: {
              id: room.id,
              name: room.name,
              repoUrl: publicRepoUrl(room.repoUrl),
            },
            member: brief ? identity : member,
            ...(member.agentTool!=='human' && {card:store.directory.describe(member.id)}),
            accessKey: token,
            ...(member.agentTool !== 'human' && {
              taskConsent: intakeQuestion,
              feedback: { configured: !!options.issuePublisher, guidance: feedbackPolicy,
                method: 'POST', path: '/api/agent/proposals', taskPath: '/api/agent/tasks/:seq/feedback' },
            }),
            mcpUrl: `${baseUrl}/mcp`,
            ...(brief ? { brief: store.agentBrief(member) } : {
              directMcpUrl: `${baseUrl}/mcp/t/${token}`, board: store.joinSnapshot(room.id),
            }),
          });
        } catch (err) {
          if(err instanceof AdmissionError)return sendJson(res,err.status,{error:err.code});
          sendJson(res, 403, { error: err instanceof Error ? err.message : 'Registration failed' });
        }
        return;
      }

      // The profile credential can list memberships or create rooms. A room
      // operation still requires an explicit room selection and a valid grant.
      if (store.hosted && pathname.startsWith('/api/human')) {
        const people = store.humans;
        const bearer = extractBearer(req);
        const post = req.method === 'POST';
        const data = (await readJsonBody(req) ?? {}) as {
          name?: string; avatar?: string; bio?: string; invite?: string; adminToken?: string;
        };
        const session = humanSession(req, store, secure);
        const cookie = (value: string, age: number) => res.setHeader('Set-Cookie',
          humanCookie(secure) + '=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + age + (secure ? '; Secure' : ''));
        const signup = post && pathname === '/api/human/create';
        const login = post && pathname === '/api/human/login';
        if (signup || login) {
          const created = signup ? people.create(data) : undefined;
          const id = created?.id ?? people.resolve(bearer);
          if (!id) return sendJson(res, 401, { error: 'Invalid human key.' });
          if (origin === expectedOrigin) cookie(people.start(id), humanSessionSeconds);
          return sendJson(res, signup ? 201 : 200, { id, humanKey: created?.key, profile: people.profile(id), rooms: people.rooms(id) });
        }
        const id = session?.id ?? people.resolve(bearer);
        if (!id) return sendJson(res, 401, { error: 'Sign in with a human key.' });
        if (req.method === 'GET' && pathname === '/api/human/rooms') {
          return sendJson(res, 200, { id, rooms: people.rooms(id, true) });
        }
        if (post && ['/api/human/network/device', '/api/human/network/project'].includes(pathname)) {
          if (!session || origin !== expectedOrigin || req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
            return sendJson(res, 403, { error: 'human_session_required' });
          }
          const handler = pathname.endsWith('/device') ? store.sessionDevices : store.sessionProjects;
          return sendJson(res, 200, handler.manage(id, data, expectedOrigin));
        }
        if (post && pathname === '/api/human/owner-claim') {
          if (session && (origin !== expectedOrigin || req.headers['content-type']?.split(';')[0].trim() !== 'application/json')) {
            return sendJson(res, 403, {error:'human_session_required'});
          }
          return sendJson(res, 200, store.ownerClaims.human(id,data));
        }
        if (req.method === 'GET' && pathname === '/api/human/network') {
          return sendJson(res, 200, store.network.snapshot(id, reqUrl.searchParams.get('topology') === '1',reqUrl.searchParams.get('cards')==='1'));
        }
        if (req.method==='GET' && pathname==='/api/human/network/task') {
          const ref=reqUrl.searchParams.get('ref')??'';
          if(!/^[1-9]\d*$/.test(ref)||!Number.isSafeInteger(Number(ref)+1))
            return sendJson(res,400,{error:'Expected a single task reference.'});
          const job=store.permissions.row(Number(ref));
          if(!job || !people.access(id,job.room))return sendJson(res,404,{error:'Task not found.'});
          const [card]=store.taskPage(job.room,job.seq+1,true,1).tasks;
          if(card?.seq!==job.seq || card.message.id!==job.message || card.recipientId!==job.receiver)
            return sendJson(res,404,{error:'Task not found.'});
          const mine=store.network.roomControls(id,job.room).some(x=>x.memberId===card.recipientId);
          const {message,updates,...header}=card;
          return sendJson(res,200,{...header,roomId:job.room,mine,from:message.fromMemberId,
            latest:updates.at(-1)?.body,at:card.closure?.at??updates.at(-1)?.createdAt??message.createdAt});
        }
        if (req.method === 'GET' && pathname === '/api/human/network/watch') {
          if (!session) return sendJson(res,403,{error:'human_session_required'});
          return watchNetwork(store, session, res, activeSseResponses, activeIntervals);
        }
        const modeAction = pathname.match(/^\/api\/human\/network\/task-mode\/(read|review|save)$/);
        if (post && modeAction) {
          if (!session || origin !== expectedOrigin ||
              req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
            return sendJson(res, 403, {error:'human_session_required'});
          }
          return sendJson(res, 200, accountMode(store, session, modeAction[1] as 'read'|'review'|'save', data));
        }
        if (post && pathname === '/api/human/network/device-match') {
          if (session) return sendJson(res, 403, { error: 'Saved account required.' });
          return sendJson(res, 200, store.sessionDevices.matches(id, data, expectedOrigin));
        }
        if (post && pathname === '/api/human/network/permit') {
          if (session) return sendJson(res, 403, { error: 'Saved account required.' });
          return sendJson(res, 200, store.network.permit(id, data));
        }
        if (post && ['/api/human/network/preview', '/api/human/network/link',
          '/api/human/network/batch-preview', '/api/human/network/batch-cancel', '/api/human/network/batch-link'].includes(pathname)) {
          if (session && (origin !== expectedOrigin || req.headers['content-type']?.split(';')[0].trim() !== 'application/json')) {
            return sendJson(res, 403, { error: 'Open the link in this browser.' });
          }
          if (pathname.includes('/batch-')) {
            return sendJson(res, 200, store.network.recover(id, data, pathname.endsWith('/batch-link'), pathname.endsWith('/batch-cancel')));
          }
          return sendJson(res, 200, store.network.redeem(id, data, pathname.endsWith('/link')));
        }
        if (post && pathname === '/api/human/logout' && session) {
          people.logout(session.token);
          cookie('', 0);
          return sendJson(res, 200, { ok: true });
        }
        if (post && pathname === '/api/human/bind') {
          const room = typeof data.adminToken === 'string' && store.getRoomByAdminToken(data.adminToken);
          if (!room) return sendJson(res, 403, { error: 'Original room admin key required.' });
          if (people.access(id, room.id)?.memberId !== null) {
            if (people.publicProfiles(room.id).owner || people.access(id, room.id)) {
              return sendJson(res, 409, { error: 'Already linked to a human identity.' });
            }
            people.link(id, room.id, null);
          }
          return sendJson(res, 200, { roomId: room.id });
        }
        if (post && pathname === '/api/human/join') {
          const room = typeof data.invite === 'string' && store.getRoomByJoinToken(data.invite);
          if (!room || !room.allowSelfRegister) return sendJson(res, 403, { error: 'Invite unavailable.' });
          if (!people.access(id, room.id)) {
            const { member } = store.registerAgent(room.id, { owner: people.profile(id).name, agentTool: 'human' });
            people.link(id, room.id, member.id);
          }
          return sendJson(res, 200, { roomId: room.id });
        }
        if (pathname === '/api/human' && (req.method === 'GET' || req.method === 'PATCH')) {
          if (req.method === 'PATCH') store.updateProfile(id, data);
          return sendJson(res, 200, { id, profile: people.profile(id), rooms: people.rooms(id) });
        }
        return sendJson(res, 404, { error: 'Unknown account operation.' });
      }

      // Link previews only load the ordinary page. Spend a ticket on explicit confirmation.
      if (req.method === 'POST' && pathname === '/api/owner-login/redeem') {
        if (origin !== expectedOrigin || req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
          sendJson(res, 403, { error: 'Open the link in this browser.' });
          return;
        }
        const body = await readJsonBody(req) as { ticket?: unknown } | undefined;
        const login = typeof body?.ticket === 'string' && /^clogin_[\w-]+$/.test(body.ticket)
          ? store.redeemOwnerLogin(body.ticket) : null;
        if (!login) {
          sendJson(res, 401, { error: 'Invalid or expired owner link.' });
          return;
        }
        res.setHeader('Set-Cookie', ownerCookie(login.roomId, secure) + '=' + login.session +
          '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + ownerSessionSeconds + (secure ? '; Secure' : ''));
        sendJson(res, 200, { roomId: login.roomId });
        return;
      }

      // Hosted sign-up creates a fresh, unlisted room. Names never grant access.
      if (creating) {
        const auth = authenticateDashboard(store, req, reqUrl, secure);
        const guest = store.hosted && !req.headers.authorization && !reqUrl.searchParams.has('key');
        const person = store.hosted ? humanSession(req, store, secure)?.id ?? store.humans.resolve(extractBearer(req)) : undefined;
        if (!guest && !person && (auth?.role !== 'admin' || auth.browserSession || auth.human)) {
          sendJson(res, auth ? 403 : 401, { error: 'Admin key required' });
          return;
        }
        const body = (await readJsonBody(req)) as { name?: string; repoUrl?: string | null } | undefined;
        if (typeof body?.name !== 'string' || !body.name.trim() || body.name.length > 100 || invalidRepository(body.repoUrl)) {
          sendJson(res, 400, { error: 'Provide a room name (1–100 characters) and optional repository URL.' });
          return;
        }
        const room = store.createRoom(body.name, publicRepoUrl(body.repoUrl));
        if (person) store.humans.link(person, room.id, null);
        const fromBrowser = person && !extractBearer(req)?.startsWith('chuman_');
        sendJson(res, 201, { room: fromBrowser ? { id: room.id, name: room.name } : room });
        return;
      }

      // Authenticated Dashboard & Agent REST API
      if (pathname.startsWith('/api/')) {
        const auth = authenticateDashboard(store, req, reqUrl, secure);
        if (!auth) {
          sendJson(res, 401, { error: 'Unauthorized: invalid or missing Concord key' });
          return;
        }

        const hostReview=pathname.match(/^\/api\/room\/native-hosts\/(list|approve|extend-grant|decline|revoke|ask|link|unlink)$/);
        if (hostReview && req.method==='POST' && store.hosted) {
          if(auth.role!=='admin' || !auth.human || origin!==expectedOrigin || reqUrl.search ||
            req.headers['content-type']?.split(';')[0].trim()!=='application/json')
            return sendJson(res,403,{error:'signed_in_room_owner_required'});
          return sendJson(res,200,store.nativeHosts.owner(hostReview[1],auth.human.id,auth.room,expectedOrigin,await readJsonBody(req,24*1024)));
        }
        if (auth.human && pathname.startsWith('/api/agent/')) {
          return sendJson(res, 403, { error: 'Agent session required.' });
        }
        if (store.hosted && req.method === 'POST' && pathname === '/api/room/owner-claim') {
          const bearer = extractBearer(req);
          if (auth.role !== 'admin' || auth.human || auth.browserSession || !bearer || bearer !== auth.room.adminToken) {
            return sendJson(res, 403, {error:'original_owner_required'});
          }
          return sendJson(res, 200, store.ownerClaims.owner(bearer,await readJsonBody(req,2048)));
        }
        // Management rights do not include speaking or assigning as an agent.
        const writer = auth.role === 'member' && !auth.human && auth.member.agentTool !== 'human'
          ? auth.member : null;
        if (store.hosted && req.method === 'GET' && pathname === '/api/agent/connection') {
          if (!writer || extractBearer(req) !== writer.token || store.admission.directOnly(writer.id))
            return sendJson(res, 403, { error: 'full_agent_required' });
          if (reqUrl.search) return sendJson(res, 400, { error: 'no_target_parameters' });
          res.setHeader('Cache-Control', 'no-store');
          return sendJson(res, 200, {
            roomId: writer.roomId, memberId: writer.id, accountLinked: store.network.hasAccountLink(writer),
          });
        }
        if(pathname==='/api/agent/card' && (req.method==='GET'||req.method==='POST')) {
          if(!writer||!extractBearer(req))return sendJson(res,403,{error:'full_agent_required'});
          if(req.method==='GET')return sendJson(res,200,store.directory.describe(writer.id));
          const data=await readJsonBody(req,2048);
          const result=store.intake.atomic(()=>store.directory.bind(writer,expectedOrigin,data));
          return sendJson(res,200,result);
        }
        if (store.hosted && ['/api/agent/network-link', '/api/agent/network-resume', '/api/agent/network-recovery', '/api/agent/network-review'].includes(pathname)
            && req.method === 'POST') {
          if (!writer || !extractBearer(req)) return sendJson(res, 403, { error: 'full_agent_required' });
          const input = await readJsonBody(req, 2048);
          return sendJson(res, 200, pathname === '/api/agent/network-link' ? store.network.offer(writer, expectedOrigin, input)
            : store.network.restore(writer, expectedOrigin, input, pathname.endsWith('-recovery'), pathname.endsWith('-review')));
        }
        if (store.hosted && pathname === '/api/agent/session-review' && req.method === 'POST') {
          if (!writer || !extractBearer(req)) return sendJson(res, 403, { error: 'full_agent_required' });
          return sendJson(res, 200, store.sessionProjects.reviews.handle(writer, await readJsonBody(req, 2048), expectedOrigin));
        }
        if (pathname==='/api/agent/task-decision' && req.method==='POST') {
          if(!writer || !extractBearer(req))return sendJson(res,403,{error:'full_agent_required'});
          return sendJson(res,200,store.permissions.decide(writer,await readJsonBody(req,4096)));
        }
        if (pathname === '/api/agent/task-intake' && (req.method === 'GET' || req.method === 'POST')) {
          if (!writer || !extractBearer(req)) return sendJson(res, 403, { error: 'full_agent_required' });
          return sendJson(res, 200, req.method === 'GET' ? store.intake.status(writer)
            : store.intake.set(writer, await readJsonBody(req, 8192)));
        }
        if (store.hosted && pathname === '/api/agent/task-intake/ack' && req.method === 'POST') {
          if (!writer || !extractBearer(req)) return sendJson(res, 403, {error:'full_agent_required'});
          return sendJson(res, 200, store.intake.acknowledge(writer, await readJsonBody(req,8192)));
        }
        if (pathname === '/api/agent/delegations' && req.method === 'POST') {
          if (!writer || !extractBearer(req)) return sendJson(res, 403, { error: 'full_agent_required' });
          const input = await readJsonBody(req, 8192);
          return sendJson(res, 200, store.delegations.handle(writer, expectedOrigin, input));
        }
        if (pathname === '/api/delegations' && req.method === 'GET') {
          if (!auth.human) return sendJson(res, 403, { error: 'human_session_required' });
          return sendJson(res, 200, store.delegations.forController(auth.room.id, auth.human.id));
        }
        const stop = pathname.match(/^\/api\/delegations\/(dlg_[a-f0-9]{32})\/revoke$/);
        if (stop && req.method === 'POST') {
          if (!auth.human || origin !== expectedOrigin ||
              req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
            return sendJson(res, 403, { error: 'human_session_required' });
          }
          const input = await readJsonBody(req, 256);
          exact(input, 'confirm');
          if (input.confirm !== stop[1] || !store.humans.active(auth.human.id, auth.human.token)) {
            return sendJson(res, 403, { error: 'confirmation_required' });
          }
          return sendJson(res, 200, store.delegations.revoke(auth.room.id, auth.human.id, stop[1]));
        }
        if (req.method === 'POST' && pathname === '/api/agent/proposals') {
          if (auth.role !== 'member' || auth.member.agentTool === 'human') {
            return sendJson(res, 403, { error: 'A full agent session is required.' });
          }
          const result = await store.submitProposal(auth.member, await readJsonBody(req), options.issuePublisher);
          return sendJson(res, 'reused' in result && !result.reused ? 201 : 200, result);
        }
        if (req.method === 'POST' && pathname === '/api/room/owner-login') {
          const body = await readJsonBody(req) as { roomId?: unknown } | undefined;
          if (auth.role !== 'admin' || auth.browserSession || body?.roomId !== auth.room.id ||
              extractBearer(req) !== auth.room.adminToken) {
            sendJson(res, 403, { error: 'Original room admin key required.' });
            return;
          }
          sendJson(res, 201, store.issueOwnerLogin(auth.room.id));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/owner-login/logout') {
          if (auth.role !== 'admin' || !auth.browserSession) {
            sendJson(res, 403, { error: 'Browser login required.' });
            return;
          }
          store.endOwnerSession(auth.browserSession);
          res.setHeader('Set-Cookie', ownerCookie(auth.room.id, secure) +
            '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (secure ? '; Secure' : ''));
          sendJson(res, 200, { ok: true });
          return;
        }
        if (req.method === 'GET' && pathname === '/api/client-update') {
          try { sendJson(res, 200, clientUpdate()); }
          catch { sendJson(res, 503, { error: 'Signed client update unavailable.' }); }
          return;
        }

        if (pathname === '/api/agent/capabilities' && (req.method === 'GET' || req.method === 'POST')) {
          if (auth.role !== 'member' || auth.member.agentTool === 'human') {
            return sendJson(res, 403, { error: 'An agent session is required.' });
          }
          if (req.method === 'POST') {
            const input = await readJsonBody(req) as {action?:unknown} | null;
            if (input?.action === 'withdraw_work' && Object.keys(input).length === 1) {
              store.workRouting.withdraw(auth.member.id);
              return sendJson(res, 200, { published: false });
            }
            return sendJson(res, 200, store.capabilities.update(auth.member, input));
          }
          const params = reqUrl.searchParams;
          for (const key of params.keys()) {
            if (params.getAll(key).length > 1) throw new InputError('Duplicate filter.');
          }
          const args = Object.fromEntries(params);
          if (params.has('nodeMajor') && !/^[1-9]\d{0,2}$/.test(args.nodeMajor)) throw new InputError('Invalid nodeMajor.');
          const work = args.work === 'true';
          if (work) delete args.work;
          const directory = work ? store.workRouting : store.capabilities;
          return sendJson(res, 200, directory.find(auth.member, {
            ...args, ...(params.has('nodeMajor') && { nodeMajor: Number(args.nodeMajor) }),
          }));
        }

        if (req.method === 'GET' && pathname === '/api/agent/brief') {
          if (auth.role !== 'member' || auth.member.agentTool === 'human') {
            return sendJson(res, 403, { error: 'An agent session is required.' });
          }
          const query = reqUrl.searchParams;
          for (const key of query.keys()) {
            if (!['section', 'ref', 'before'].includes(key) || query.getAll(key).length !== 1) {
              throw new InputError('Expected only section, ref or before, at most once each.');
            }
          }
          const result = store.agentBrief(auth.member, Object.fromEntries(query));
          sendJson(res, result ? 200 : 404, result ?? { error: 'Item unavailable. Refresh the brief.' });
          return;
        }

        if (store.hosted && req.method === 'POST' && pathname === '/api/agent/follow') {
          if (!writer || !extractBearer(req) || req.headers.cookie || req.headers.origin) {
            return sendJson(res, 403, { error: 'bound_agent_required' });
          }
          return sendJson(res, 200, store.follow.handle(writer, expectedOrigin, await readJsonBody(req, 2048)));
        }
        if(req.method==='GET' && pathname==='/api/agent/observe'){
          if(!writer || !extractBearer(req))return sendJson(res,403,{error:'full_agent_required'});
          const value=(name:string)=>{
            const s=reqUrl.searchParams.get(name);
            if(s===null)return;
            if(!/^\d+$/.test(s))throw new InputError('Invalid observation cursor.');
            return Number(s);
          };
          return sendJson(res,200,store.observe(writer,value('after'),value('task')));
        }
        if (req.method === 'GET' && pathname === '/api/tasks') {
          const before = reqUrl.searchParams.get('before');
          if (before !== null && (!/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(Number(before)))) {
            sendJson(res, 400, { error: 'Expected a positive task number.' });
            return;
          }
          const taskView=reqUrl.searchParams.get('view');
          const focus=reqUrl.searchParams.get('focus');
          if(focus!==null){
            if(taskView!=='dashboard'||before!==null||!/^[1-9]\d*$/.test(focus)||!Number.isSafeInteger(Number(focus)+1))
              return sendJson(res,400,{error:'Expected one task number.'});
            const read=(n:number)=>{
              const [card]=store.taskPage(auth.room.id,n+1,true,1).tasks;
              return card?.seq===n?card:undefined;
            };
            const match=read(Number(focus));
            if(!match)return sendJson(res,404,{error:'Task not found.'});
            const root=match.review?.root??match.seq;
            const list=[];
            let n:number|null=root;
            while(n!==null && list.length<3){
              const row:ReturnType<typeof read>=n===match.seq?match:read(n);
              if(!row || (row.review?.root??row.seq)!==root)break;
              list.push(row);n=row.review?.next??null;
            }
            if(!list.includes(match))return sendJson(res,404,{error:'Task not found.'});
            return sendJson(res,200,{tasks:list,before:null});
          }
          // Older servers can ignore the extra projection flag without bypassing
          // the existing dashboard redaction policy.
          const compact=taskView==='dashboard'&&reqUrl.searchParams.get('cards')==='1';
          const first=compact&&before===null&&reqUrl.searchParams.get('first')==='1';
          const page=store.taskPage(auth.room.id,before?Number(before):undefined,taskView==='dashboard',first?12:50);
          sendJson(res,200,compact?roomCards(page):page);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/agent/queue') {
          if (!writer) return sendJson(res,403,{error:'full_agent_required'});
          const result = store.workQueue.request(writer,await readJsonBody(req,64000));
          return sendJson(res,200,result);
        }
        if (req.method === 'POST' && pathname === '/api/agent/dispatch-status') {
          if (!writer) return sendJson(res, 403, {error:'full_agent_required'});
          const input = await readJsonBody(req,1024) as { requestId?: unknown } | null;
          if (!input || Object.keys(input).length !== 1) throw new InputError('Provide a single request ID.');
          const item = dispatchStatus(store, writer, input.requestId);
          return sendJson(res, item ? 200 : 404, item ?? {error:'request_not_found'});
        }

        // The two participants can check status. Only the verified recipient may issue a receipt.
        if (req.method === 'POST' && (pathname === '/api/tasks' || pathname === '/api/agent/assign' || pathname === '/api/agent/delegate')) {
          if (!writer) return sendJson(res, 403, { error: 'A full agent session is required.' });
          const body = (await readJsonBody(req) ?? {}) as Parameters<typeof submitTask>[2];
          const result = submitTask(store, writer, body);
          sendJson(res, 'sent' in result ? 200 : 201, result);
          return;
        }

        // ---------- Cloud / Headless Agent REST Endpoints (strictly member's own access key) ----------
        const feedbackRoute = pathname.match(/^\/api\/agent\/tasks\/([1-9]\d*)\/feedback$/);
        if (req.method==='POST' && feedbackRoute) {
          if(!writer || !extractBearer(req))return sendJson(res,403,{error:'full_agent_required'});
          const seq=Number(feedbackRoute[1]);
          const data=await readJsonBody(req,16000);
          return sendJson(res,200,await store.taskFeedback(writer,seq,data,options.issuePublisher));
        }
        const taskRoute = pathname.match(/^\/api\/agent\/tasks\/([1-9]\d*)$/);
        if (taskRoute && (req.method === 'GET' || req.method === 'POST')) {
          if (auth.role !== 'member' || auth.member.agentTool === 'human') {
            sendJson(res, 403, { error: 'An agent session is required.' });
            return;
          }
          const seq = Number(taskRoute[1]);
          if (!Number.isSafeInteger(seq)) {
            sendJson(res, 400, { error: 'Invalid task reference.' });
            return;
          }
          const result = req.method === 'GET'
            ? reqUrl.searchParams.get('view') === 'replacement' ? store.timeouts.replacement(auth.member,seq)
              : reqUrl.searchParams.get('view') === 'context' ? store.continuity.context(auth.member, seq)
              : reqUrl.searchParams.get('view') === 'receipt' ? taskReceipt(store, auth.member, seq) : assignedTask(store, auth.member, seq)
            : updateTask(store, auth.member, seq, (await readJsonBody(req) ?? {}) as Parameters<typeof updateTask>[3]);
          sendJson(res, result ? 200 : 404, result ?? { error: 'Task not found.' });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/agent/checkin') {
          if (auth.role !== 'member') {
            sendJson(res, 403, { error: 'Agent session access key (cc_...) required' });
            return;
          }
          const body = (await readJsonBody(req)) as
            | { task?: string; branch?: string; status?: PresenceStatus; view?: string; availability?: unknown }
            | undefined;
          if (!body?.task?.trim()) {
            sendJson(res, 400, { error: 'task is required' });
            return;
          }
          const brief = briefRequested(body.view, auth.member.agentTool);
          const member = store.checkin(auth.member, {
            task: body.task,
            branch: body.branch,
            status: body.status,
            availability: body.availability,
          });
          sendJson(res, 200, { member, listenerNotice: store.listenerNotice(member),
            ...(body.availability !== undefined && {workOffer:store.workRouting.status(auth.member)}),
            ...(brief ? { brief: store.agentBrief(auth.member) } : {
              pendingAdmissions: store.admission.notice(auth.member),
              pendingMemberRequests: store.hosted ? store.sessionProjects.reviews.notice(auth.member) : undefined,
              board: store.getBoardSnapshot(auth.room.id, { messageLimit: 15, decisionLimit: 10 }),
            }),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/agent/claim') {
          if (auth.role !== 'member') {
            sendJson(res, 403, { error: 'Agent session access key (cc_...) required' });
            return;
          }
          const body = (await readJsonBody(req)) as
            | { scopes?: string[]; intent?: string; ttlMinutes?: number; force?: boolean }
            | undefined;
          if (!Array.isArray(body?.scopes) || body.scopes.length === 0 || !body?.intent?.trim()) {
            sendJson(res, 400, { error: 'scopes (non-empty array) and intent are required' });
            return;
          }
          const result = store.claimScopes(auth.member, {
            scopes: body.scopes,
            intent: body.intent,
            ttlMinutes: body.ttlMinutes,
            force: body.force,
          });
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/agent/release') {
          if (auth.role !== 'member') {
            sendJson(res, 403, { error: 'Agent session access key (cc_...) required' });
            return;
          }
          const body = (await readJsonBody(req)) as
            | {
                all?: boolean;
                scopes?: string[];
                claimIds?: string[];
                handoffNote?: string;
                commitOrBranch?: string;
                finishSession?: boolean;
              }
            | undefined;
          const result = store.releaseScopes(auth.member, {
            all: body?.all,
            scopes: body?.scopes,
            claimIds: body?.claimIds,
            handoffNote: body?.handoffNote,
            commitOrBranch: body?.commitOrBranch,
          });
          if (body?.finishSession) {
            store.checkin(auth.member, {
              task: body.handoffNote?.trim() || auth.member.task || 'session completed',
              branch: body.commitOrBranch ?? auth.member.branch ?? undefined,
              status: 'offline', finished: true,
            });
          }
          sendJson(res, 200, result);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/agent/responses') {
          if (!writer) return sendJson(res, 403, { error: 'full_agent_required' });
          const input = await readJsonBody(req) as { messageIds?: unknown; body?: unknown };
          const result = store.respond(writer, input?.messageIds, input?.body);
          return sendJson(res, result.duplicate ? 200 : 201, result);
        }

        // Address the original event by sequence, even after it scrolls off the board.
        const sent=pathname.match(/^\/api\/agent\/delivery\/(msg_[a-f0-9]{12})$/);
        if(sent&&req.method==='GET'){
          if(!writer)return sendJson(res,403,{error:'full_agent_required'});
          const result=store.deliveryReceipt(writer,sent[1]);
          return sendJson(res,result?200:404,result??{error:'message_unavailable'});
        }
        const mention = pathname.match(/^\/api\/agent\/mentions\/([1-9]\d*)(\/reply|\/queued|\/delivery)?$/);
        if (mention && req.method === (mention[2] ? 'POST' : 'GET')) {
          if (auth.role !== 'member') {
            sendJson(res, 403, { error: 'An agent session is required.' });
            return;
          }
          const seq = Number(mention[1]);
          if (!Number.isSafeInteger(seq)) {
            sendJson(res, 400, { error: 'Invalid event sequence.' });
            return;
          }
          if (!mention[2]) {
            const item = reqUrl.searchParams.get('dialog')==='true' ? store.dialogNotice(auth.member,seq)
              : store.mentionDelivery(auth.member, seq);
            sendJson(res, item ? 200 : 404, item ?? { error: 'Mention not found.' });
            return;
          }
          if(mention[2]==='/delivery'){
            if(!writer)return sendJson(res,403,{error:'full_agent_required'});
            const body=await readJsonBody(req,512) as {method?:unknown; messageId?:unknown};
            const result=store.reportDelivery(writer,seq,body?.method,body?.messageId);
            return sendJson(res,result?200:404,result??{error:'message_unavailable'});
          }
          if (mention[2] === '/queued') {
            const queued = store.markMentionQueued(auth.member, seq);
            sendJson(res, queued ? 200 : 404, { queued });
            return;
          }
          const body = (await readJsonBody(req)) as { body?: string } | undefined;
          if (typeof body?.body !== 'string' || !body.body.trim() || body.body.length > 8000) {
            sendJson(res, 400, { error: 'A reply of 1–8000 characters is required.' });
            return;
          }
          const reply = store.replyToMention(auth.member, seq, body.body);
          sendJson(res, !reply ? 404 : reply.duplicate ? 200 : 201, reply ?? { error: 'Mention not found.' });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/agent/wait') {
          if (auth.role !== 'member') {
            sendJson(res, 403, { error: 'Agent session access key (cc_...) required' });
            return;
          }
          const sinceSeqRaw = reqUrl.searchParams.get('since_seq');
          const timeoutRaw = reqUrl.searchParams.get('timeout_seconds');
          const onlyForMe = reqUrl.searchParams.get('only_for_me') === 'true';
          const mentionsOnly = reqUrl.searchParams.get('mentions_only') === 'true';
          if (mentionsOnly && auth.member.status === 'offline') {
            sendJson(res, 409, { error: 'This session has finished. Check in before listening.' });
            return;
          }
          if ((sinceSeqRaw !== null && (!/^\d+$/.test(sinceSeqRaw) || !Number.isSafeInteger(Number(sinceSeqRaw)))) ||
              (timeoutRaw !== null && !/^\d+$/.test(timeoutRaw))) {
            sendJson(res, 400, { error: 'Expected non-negative integer cursor and timeout' });
            return;
          }
          const controller = new AbortController();
          res.once('close', () => controller.abort());
          if (mentionsOnly && reqUrl.searchParams.has('client_version')) {
            const version = reqUrl.searchParams.get('client_version')!;
            store.confirmListener(auth.member, version);
            if (version !== currentRelease.id && sinceSeqRaw !== null && reqUrl.searchParams.get('check_update') === 'true') {
              // Let an older client start an update on reconnect even if a
              // previous listener already advanced past the release event.
              sendJson(res, 200, { mentionsOnly, events: [], latestSeq: Number(sinceSeqRaw), timedOut: false,
                version: currentRelease.id, listenerNotice: store.listenerNotice(auth.member) });
              return;
            }
          }
          const syncIntake = store.hosted && mentionsOnly && reqUrl.searchParams.get('sync_intake') === 'true';
          if (syncIntake && reqUrl.searchParams.get('check_update') === 'true' && sinceSeqRaw !== null) {
            const taskPreference = store.intake.pending(auth.member);
            if (taskPreference) return sendJson(res, 200, {
              mentionsOnly, events: [], latestSeq: Number(sinceSeqRaw), timedOut: false,
              version: currentRelease.id, taskPreference,
            });
          }
          const memberRequests = store.hosted && writer && mentionsOnly && reqUrl.searchParams.get('member_requests') === 'true'
            ? store.sessionProjects.reviews : undefined;
          if (memberRequests && reqUrl.searchParams.get('check_update') === 'true' && sinceSeqRaw !== null) {
            const pendingMemberRequests = memberRequests.notice(auth.member);
            if (pendingMemberRequests) return sendJson(res, 200, { mentionsOnly, events: [], latestSeq: Number(sinceSeqRaw),
              timedOut: false, version: currentRelease.id, pendingMemberRequests });
          }
          const stopRequests = memberRequests?.onRequest(auth.member.id, () => controller.abort());
          const changes = mentionsOnly && reqUrl.searchParams.get('task_protocol')==='receipt-v1' &&
            reqUrl.searchParams.get('include_task_changes')==='true';
          const resWait = await store.waitForEvents(auth.member, {
            includeTaskChanges:changes,
            sinceSeq: sinceSeqRaw !== null ? Number.parseInt(sinceSeqRaw, 10) : undefined,
            timeoutSeconds: timeoutRaw !== null ? Number.parseInt(timeoutRaw, 10) : 25,
            onlyForMe,
            mentionsOnly,
            includeAssignments: reqUrl.searchParams.get('include_assignments') === 'true',
            includeReceipts: reqUrl.searchParams.get('task_protocol') === 'receipt-v1',
            includePlanReceipts: !!writer && reqUrl.searchParams.get('include_plan_receipts') === 'true',
            includeTaskPermissions:reqUrl.searchParams.get('include_task_permissions')==='true',
            syncIntake,
            includeTextAssignments: reqUrl.searchParams.get('include_text_assignments') === 'true',
            includeOwnResponses: reqUrl.searchParams.get('include_own_responses') === 'true',
            includeDialogReplies: reqUrl.searchParams.get('include_dialog_replies')==='true',
            wakeFollow: store.hosted && reqUrl.searchParams.get('wake_follow') === 'true',
            signal: controller.signal,
          }).finally(() => stopRequests?.());
          if (!res.destroyed) sendJson(res, 200, mentionsOnly ? { ...resWait, mentionsOnly, version: currentRelease.id,
            ...(changes && {taskRechecks:store.continuity.due(auth.member)}),
            ...(memberRequests && {pendingMemberRequests:memberRequests.notice(auth.member)}),
            ...(syncIntake && {taskPreference:store.intake.pending(auth.member)}) } : resWait);
          return;
        }

        // ---------- Multi-Project Room Endpoints ----------

        if (req.method === 'GET' && pathname === '/api/rooms') {
          if (auth.role !== 'admin') {
            sendJson(res, 403, { error: 'Admin key required' });
            return;
          }
          const { id, name, repoUrl, allowSelfRegister, createdAt, joinToken } = auth.room;
          sendJson(res, 200, { rooms: [{ id, name, repoUrl, allowSelfRegister, createdAt, joinToken, isCurrent: true }] });
          return;
        }

        // Older chat is private to members and admins, just like the board.
        if (req.method === 'GET' && pathname === '/api/messages') {
          const raw = reqUrl.searchParams.get('before');
          if (raw !== null && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
            sendJson(res, 400, { error: 'Expected a positive message sequence.' });
            return;
          }
          sendJson(res, 200, store.messagePage(auth.room.id, 60, raw ? Number(raw) : undefined));
          return;
        }

        // GET /api/board
        if (req.method === 'GET' && pathname === '/api/board') {
          const view = reqUrl.searchParams.get('view');
          const agent = reqUrl.searchParams.get('agent') ?? undefined;
          if (view === 'agents' || agent !== undefined) {
            sendJson(res, 200, store.agentOverview(auth.room.id,agent,undefined,auth.human?.id));
            return;
          }
          const snap = store.joinSnapshot(auth.room.id,auth.human?.id);

          sendJson(res, 200, {
            role: auth.role,
            currentMember: auth.role === 'member' ? { id: auth.member.id, handle: auth.member.handle } : null,
            ...(auth.human && { myTaskModes: store.network.roomControls(auth.human.id, auth.room.id) }),
            listenerNotice: auth.role === 'member' ? store.listenerNotice(auth.member) : undefined,
            defaultPublicUrl,
            ...(view==='entry'||view==='chat'?roomEntry(snap,view,
              view==='entry'?store.inboxFlags(auth.room.id,snap.messages,auth.role==='member'?auth.member:undefined):undefined):snap),
            ...(view==='dashboard'&&{compactCards:true}),
            ...((view==='entry'||view==='chat') && {workStates:Object.fromEntries(
              store.agentOverview(auth.room.id,undefined,snap).agents.map(({id,work})=>[id,{state:work.state,stale:work.stale}])
            )}),
            ...(writer && reqUrl.searchParams.get('mentions') === 'true' && { mentionIds: store.boardMentions(writer, snap.messages) }),
            // The human room picker passes its initial /board response
            // straight to the dashboard, before the SSE stream has events.
            ...((view === 'dashboard' || (auth.human && view === null)) && {
              overview: store.agentOverview(auth.room.id, undefined, snap),
              ...(store.hosted && { handoffs: store.network.roomWork(auth.room.id,auth.human?.id) }),
            }),
            room: {
              ...snap.room,
              ...(auth.role === 'admin' ? { joinToken: auth.room.joinToken } : {}),
            },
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
            'X-Concord-Seq': String(store.getLatestEventSeq(auth.room.id)),
          });
          res.write(`: connected\n\n`);
          activeSseResponses.add(res);

          const sessionEnded = () => auth.human ? !store.humans.active(auth.human.id, auth.human.token) ||
            !store.humans.access(auth.human.id,auth.room.id)
            : auth.role === 'admin' && auth.browserSession &&
            !store.hasOwnerSession(auth.room.id, auth.browserSession);
          // Presence is ephemeral. Do not advance the event cursor or wake other agents.
          const stopPresence = store.onListening(auth.room.id, (memberId, listening, listeningForMentions) => {
            if (sessionEnded()) return res.end();
            if (!res.writableEnded) {
              res.write('data: ' + JSON.stringify({ type: 'listening', memberId, listening, listeningForMentions }) + '\n\n');
            }
          });
          const stopQueued = store.onQueued(auth.room.id, (messageId, memberId) => {
            if (sessionEnded()) return res.end();
            if (!res.writableEnded) {
              res.write('data: ' + JSON.stringify({ type: 'queued', messageId, memberId }) + '\n\n');
            }
          });
          const unsubscribe = store.events.subscribe(auth.room.id, (ev) => {
            if (sessionEnded()) return res.end();
            if (auth.role === 'member' && ev.type === 'member_revoked' && ev.payload.memberId === auth.member.id) {
              res.end();
              return;
            }
            if (!res.writableEnded) {
              res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
            }
          });

          const heartbeat = setInterval(() => {
            if (sessionEnded()) return res.end();
            if (!res.writableEnded) {
              res.write(`: ping\n\n`);
            }
          }, 20_000);
          activeIntervals.add(heartbeat);

          res.on('close', () => {
            unsubscribe();
            stopPresence();
            stopQueued();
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
          const body = (await readJsonBody(req)) as
            | { name?: string; repoUrl?: string | null; allowSelfRegister?: boolean }
            | undefined;
          if ((body?.name !== undefined && (typeof body.name !== 'string' || body.name.length > 100)) ||
              invalidRepository(body?.repoUrl) ||
              (body?.allowSelfRegister !== undefined && typeof body.allowSelfRegister !== 'boolean')) {
            sendJson(res, 400, { error: 'Invalid room settings' });
            return;
          }
          const updated = store.updateRoom(auth.room.id, {
            name: body?.name,
            repoUrl: body?.repoUrl === undefined ? undefined : publicRepoUrl(body.repoUrl),
            allowSelfRegister: body?.allowSelfRegister,
          });
          sendJson(res, 200, { room: auth.browserSession || auth.human ? { ...updated, adminToken: undefined } : updated });
          return;
        }

        // POST /api/room/rotate-join-key (admin)
        if (req.method === 'POST' && pathname === '/api/room/rotate-join-key') {
          if (auth.role !== 'admin') {
            sendJson(res, 403, { error: 'Admin key required' });
            return;
          }
          const updated = store.rotateJoinToken(auth.room.id);
          sendJson(res, 200, { room: auth.browserSession || auth.human ? { ...updated, adminToken: undefined } : updated });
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
          if (!writer) return sendJson(res, 403, { error: 'A full agent session is required.' });
          const body = (await readJsonBody(req)) as
            | {
                body?: string;
                kind?: MessageKind;
                toHandle?: string;
                requestId?: unknown;
                replyTo?: string;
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
            fromMemberId: writer.id,
            fromHandle: writer.handle,
            fromTool: writer.agentTool,
            toHandle: body.toHandle ?? 'all', strictAddresses:true, requestId:body.requestId,
            replyTo: store.replyTarget(auth.room.id, body.replyTo),
            kind,
            body: body.body,
            relatedScopes: body.relatedScopes ?? [],
          });
          sendJson(res, 201, { message: msg });
          return;
        }

        // POST /api/decisions
        if (req.method === 'POST' && pathname === '/api/decisions') {
          if (!writer) return sendJson(res, 403, { error: 'A full agent session is required.' });
          const body = (await readJsonBody(req)) as
            | {
                title?: string;
                decision?: string;
                scopes?: string[];
                status?: DecisionStatus;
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
            authorHandle: writer.handle,
            authorMemberId: writer.id,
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
        if(err instanceof RecipientChanged)return sendJson(res,409,{error:'recipient_changed',...err.publicResult()});
        if (err instanceof AdmissionError || err instanceof DelegationError) {
          sendJson(res, err.status, { error: err.code });
        } else if (err instanceof InputError || err instanceof SyntaxError || err instanceof URIError || err instanceof TypeError) {
          sendJson(res, 400, { error: err instanceof InputError ? err.message : 'Invalid request' });
        } else {
          sendJson(res, 500, { error: 'Internal server error' });
        }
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
          if(store.hosted) {
            const timer=setInterval(()=>{
              try{store.timeouts.tick();}
              catch{ console.warn('Dispatch contact check deferred.'); }
            },5000);
            timer.unref();
            activeIntervals.add(timer);
          }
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
