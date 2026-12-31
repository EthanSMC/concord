import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ChannelStore } from '../src/store.js';
import { currentRelease } from '../src/release.js';
import { createChannelServer, type ChannelServerHandle } from '../src/server.js';

describe('End-to-end Streamable HTTP MCP (Codex <-> DSH) & Dashboard API', () => {
  let store: ChannelStore;
  let server: ChannelServerHandle;
  const openClients: Client[] = [];

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop()!;
      await c.close().catch(() => {});
    }
    if (server) await server.stop();
    if (store) store.close();
  });

  async function connectMcpAgent(url: string, headers?: Record<string, string>): Promise<Client> {
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: headers ? { headers } : undefined,
    });
    await client.connect(transport);
    openClients.push(client);
    return client;
  }

  it('rejects unauthenticated MCP requests with 401', async () => {
    store = new ChannelStore(':memory:');
    store.ensureDefaultRoom({ name: 'auth-test' });
    server = createChannelServer({ store, port: 0 });
    const { url } = await server.start();

    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(res.status, 401);
  });

  it('coordinates Codex (path-token URL) and DSH (Bearer header) end-to-end', async () => {
    store = new ChannelStore(':memory:');
    const { room, members } = store.ensureDefaultRoom({ name: 'my-app' });
    const [codexMember, dshMember] = members;

    server = createChannelServer({ store, port: 0 });
    const { url } = await server.start();

    // Codex connects via 1-line path-token URL (/mcp/t/<token>)
    const codex = await connectMcpAgent(`${url}/mcp/t/${codexMember.token}`);
    // Friend's DSH connects via standard Streamable HTTP + Authorization Bearer header
    const dsh = await connectMcpAgent(`${url}/mcp`, {
      Authorization: `Bearer ${dshMember.token}`,
    });

    // Verify the coordination tools exposed to agents.
    const codexTools = await codex.listTools();
    assert.equal(codex.getServerVersion()?.version, currentRelease.id);
    const toolNames = codexTools.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'channel_assign',
      'channel_board',
      'channel_brief',
      'channel_capabilities',
      'channel_checkin',
      'channel_claim',
      'channel_decide',
      'channel_delegation',
      'channel_delivery',
      'channel_find',
      'channel_observe',
      'channel_post',
      'channel_propose',
      'channel_queue',
      'channel_register',
      'channel_release',
      'channel_task',
      'channel_task_feedback',
      'channel_task_intake',
      'channel_wait',
    ]);

    // 1. Both check in
    const checkinCodex = await codex.callTool({
      name: 'channel_checkin',
      arguments: { branch: 'feat/auth-api', task: 'Build JWT login endpoint' },
    });
    assert.equal(checkinCodex.isError, undefined);

    const checkinDsh = await dsh.callTool({
      name: 'channel_checkin',
      arguments: { branch: 'feat/oauth-ui', task: 'Add Google OAuth button & handler' },
    });
    const dshCheckinText = (checkinDsh.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(dshCheckinText, /you\/codex/);
    assert.match(dshCheckinText, /feat\/auth-api/);

    // 2. Codex claims src/auth/**
    const claimCodex = await codex.callTool({
      name: 'channel_claim',
      arguments: {
        scopes: ['src/auth/**'],
        intent: 'Refactor JWT signing & middleware',
      },
    });
    assert.equal(claimCodex.isError, undefined);

    // 3. DSH tries to claim overlapping src/auth/login.ts -> BLOCKED!
    const claimDshOverlap = await dsh.callTool({
      name: 'channel_claim',
      arguments: {
        scopes: ['src/auth/login.ts'],
        intent: 'Add OAuth callback route',
      },
    });
    assert.equal(claimDshOverlap.isError, true);
    const conflictText = (claimDshOverlap.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(conflictText, /CONFLICT DETECTED/);
    assert.match(conflictText, /you\/codex/);

    // 4. DSH posts a question and waits while Codex replies via channel_post + channel_decide
    const boardBefore = store.getLatestEventSeq(room.id);
    const dshPost = await dsh.callTool({
      name: 'channel_post',
      arguments: {
        kind: 'question',
        to: 'you/codex',
        body: 'Should OAuth callback live in src/auth/oauth.ts once you finish?',
      },
    });
    assert.equal(dshPost.isError, undefined);

    const waitSeq = store.getLatestEventSeq(room.id);
    const waitPromise = dsh.callTool({
      name: 'channel_wait',
      arguments: { since_seq: waitSeq, timeout_seconds: 5, only_for_me: true },
    });

    // Codex answers and records shared contract decision
    await new Promise((r) => setTimeout(r, 40));
    await codex.callTool({
      name: 'channel_decide',
      arguments: {
        title: 'OAuth route location',
        decision: 'Place OAuth handlers in src/auth/oauth.ts returning { accessToken, user }',
        scopes: ['src/auth/oauth.ts'],
      },
    });
    await codex.callTool({
      name: 'channel_post',
      arguments: {
        kind: 'update',
        to: 'friend/dsh',
        body: 'Yes! Releasing src/auth/** now so you can create src/auth/oauth.ts.',
      },
    });

    const waitRes = await waitPromise;
    const waitText = (waitRes.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(waitText, /Received 1 update/);
    assert.match(waitText, /you\/codex/);
    assert.ok(store.getLatestEventSeq(room.id) > boardBefore);

    // 5. Codex releases -> DSH claims src/auth/oauth.ts cleanly
    await codex.callTool({
      name: 'channel_release',
      arguments: {
        all: true,
        handoff_note: 'JWT middleware merged to feat/auth-api',
        commit_or_branch: 'feat/auth-api',
      },
    });

    const claimDshSuccess = await dsh.callTool({
      name: 'channel_claim',
      arguments: {
        scopes: ['src/auth/oauth.ts'],
        intent: 'Implement Google OAuth callback',
      },
    });
    assert.equal(claimDshSuccess.isError, undefined);

    // 6. Verify MCP resource concord://board works
    const boardRes = await codex.readResource({ uri: 'concord://board' });
    const parsedBoard = JSON.parse((boardRes.contents[0] as { text: string }).text);
    assert.equal(parsedBoard.room.name, 'my-app');
    assert.equal(parsedBoard.activeClaims.length, 1);
    assert.equal(parsedBoard.activeClaims[0].scope, 'src/auth/oauth.ts');

    // 7. Verify Web Dashboard HTML & Admin API work cleanly
    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Concord/);

    const apiBoardRes = await fetch(`${url}/api/board`, {
      headers: { Authorization: `Bearer ${room.adminToken}` },
    });
    assert.equal(apiBoardRes.status, 200);
    const apiBoard = (await apiBoardRes.json()) as {
      role: string;
      members: Array<{ handle: string; token?: string }>;
      activeClaims: Array<{ id: string; scope: string }>;
      decisions: Array<{ title: string }>;
    };
    assert.equal(apiBoard.role, 'admin');
    assert.equal(apiBoard.members.length, 2);
    assert.ok(apiBoard.members.every(m => !m.token));
    assert.equal(apiBoard.decisions.length, 1);
    assert.equal(apiBoard.decisions[0].title, 'OAuth route location');

    // 8. Admins manage permissions but cannot inject chat messages
    const humanMsgRes = await fetch(`${url}/api/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${room.adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fromHandle: 'ming/human',
        toHandle: 'friend/dsh',
        kind: 'update',
        body: 'Looks good, ship OAuth tests too!',
      }),
    });
    assert.equal(humanMsgRes.status, 403);
    assert.ok(!store.listMessages(room.id).some(m=>m.body==='Looks good, ship OAuth tests too!'));

    const releaseRes = await fetch(
      `${url}/api/claims/${encodeURIComponent(apiBoard.activeClaims[0].id)}/release`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${room.adminToken}` },
      }
    );
    assert.equal(releaseRes.status, 200);
    assert.equal(store.listActiveClaims(room.id).length, 0);
  });
});
