import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadCredentials, maskSecret, saveCredential } from '../src/credentials.js';
import { ChannelStore } from '../src/store.js';
import { createChannelServer, type ChannelServerHandle } from '../src/server.js';

function extractAccessKey(text: string): string {
  const match = text.match(/access_key:\s*(cc_[A-Za-z0-9_-]+)/);
  assert.ok(match, `Expected access_key in text:\n${text}`);
  return match[1];
}

describe('Self-registration, per-session key isolation, cloud REST & multi-project rooms', () => {
  let store: ChannelStore | undefined;
  let server: ChannelServerHandle | undefined;
  const openClients: Client[] = [];

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop()!;
      await c.close().catch(() => {});
    }
    if (server) {
      await server.stop();
      server = undefined;
    }
    if (store) {
      store.close();
      store = undefined;
    }
  });

  async function connectMcp(url: string, headers?: Record<string, string>): Promise<Client> {
    const client = new Client({ name: 'test-session', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: headers ? { headers } : undefined,
    });
    await client.connect(transport);
    openClients.push(client);
    return client;
  }

  it('gives each self-registering session a unique account & strictly enforces per-session keys', async () => {
    store = new ChannelStore(':memory:');
    const repo = 'https://github.com/team/alpha-repo';
    const { room } = store.ensureDefaultRoom({ name: 'alpha-repo', repoUrl: repo, seedDefaults: false });
    server = createChannelServer({ store, port: 0 });
    const { url } = await server.start();

    // Two Codex Desktop sessions connect with the same Room Join Key
    const joinClient = await connectMcp(`${url}/mcp/join/${room.joinToken}`);

    // Unregistered session cannot claim without registering first
    const unregClaim = await joinClient.callTool({
      name: 'channel_claim',
      arguments: { scopes: ['src/index.ts'], intent: 'try without registering' },
    });
    assert.equal(unregClaim.isError, true);

    // Session 1 registers
    const reg1 = await joinClient.callTool({
      name: 'channel_register',
      arguments: {
        owner: 'ethan',
        agent_tool: 'codex-desktop',
        branch: 'feat/a',
        task: 'Work on auth module',
      },
    });
    assert.equal(reg1.isError, undefined);
    const text1 = (reg1.content as Array<{ type: string; text: string }>)[0].text;
    const key1 = extractAccessKey(text1);
    assert.ok(text1.includes('Project repository: ' + repo));
    assert.ok(text1.includes(repo + '/pulls'));
    assert.match(text1, /handle: ethan\/codex-desktop\b/);

    // Session 2 registers with same owner & tool -> MUST get a distinct unique account & key!
    const reg2 = await joinClient.callTool({
      name: 'channel_register',
      arguments: {
        owner: 'ethan',
        agent_tool: 'codex-desktop',
        branch: 'feat/b',
        task: 'Work on billing module',
      },
    });
    assert.equal(reg2.isError, undefined);
    const text2 = (reg2.content as Array<{ type: string; text: string }>)[0].text;
    const key2 = extractAccessKey(text2);
    assert.notEqual(key1, key2);
    assert.match(text2, /handle: ethan\/codex-desktop-2\b/);

    // Session 1 claims src/auth/** using its own key -> succeeds
    const claim1 = await joinClient.callTool({
      name: 'channel_claim',
      arguments: {
        scopes: ['src/auth/**'],
        intent: 'Refactor session auth',
        access_key: key1,
      },
    });
    assert.equal(claim1.isError, undefined);

    // Session 2 tries to claim overlapping file with its own key -> blocked by Session 1!
    const claim2Conflict = await joinClient.callTool({
      name: 'channel_claim',
      arguments: {
        scopes: ['src/auth/jwt.ts'],
        intent: 'Touch JWT helper',
        access_key: key2,
      },
    });
    assert.equal(claim2Conflict.isError, true);
    assert.match(
      (claim2Conflict.content as Array<{ type: string; text: string }>)[0].text,
      /CONFLICT DETECTED/
    );

    // Direct session connection (/mcp/t/<key1>) CANNOT spoof Session 2 by passing key2
    const directSession1 = await connectMcp(`${url}/mcp/t/${key1}`);
    store.updateRoom(room.id, { repoUrl: 'git@github.com:team/new-repo.git' });
    for (const name of ['channel_board', 'channel_checkin']) {
      const board = await directSession1.callTool({ name, arguments: name === 'channel_checkin' ? { task: 'Review' } : {} });
      assert.equal(board.isError, undefined);
      const summary = (board.content as Array<{ text: string }>)[0].text;
      assert.ok(summary.includes('Project repository: https://github.com/team/new-repo'));
      assert.ok(!summary.includes(repo));
    }
    const resource = await directSession1.readResource({ uri: 'concord://board' });
    assert.equal(JSON.parse(resource.contents[0].text as string).room.repoUrl, 'https://github.com/team/new-repo');
    store.updateRoom(room.id, { repoUrl: 'https://secret@github.com/team/new-repo' });
    const unsafe = await directSession1.callTool({ name: 'channel_board', arguments: {} });
    assert.match(JSON.stringify(unsafe), /Project repository: not linked/);
    assert.doesNotMatch(JSON.stringify(unsafe), /secret@github/);
    const spoofAttempt = await directSession1.callTool({
      name: 'channel_post',
      arguments: {
        body: 'trying to impersonate session 2',
        access_key: key2,
      },
    });
    assert.equal(spoofAttempt.isError, true);
    assert.match(
      (spoofAttempt.content as Array<{ type: string; text: string }>)[0].text,
      /Access key mismatch/
    );

    // Direct session connection also cannot mint new accounts via channel_register
    const regFromMember = await directSession1.callTool({
      name: 'channel_register',
      arguments: { owner: 'ethan', agent_tool: 'codex-cli' },
    });
    assert.equal(regFromMember.isError, true);

    // Rotating Room Join Key blocks old cjoin key while existing session keys stay valid
    const rotRes = await fetch(`${url}/api/room/rotate-join-key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${room.adminToken}` },
    });
    assert.equal(rotRes.status, 200);

    const oldJoinProbe = await fetch(`${url}/mcp/join/${room.joinToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(oldJoinProbe.status, 401);

    // Existing direct session1 still works cleanly and can finish session
    const rel = await directSession1.callTool({
      name: 'channel_release',
      arguments: { all: true, handoff_note: 'done', finish_session: true },
    });
    assert.equal(rel.isError, undefined);
    const updatedS1 = store.getMemberByToken(key1)!;
    assert.equal(updatedS1.status, 'offline');
  });

  it('serves history on MCP registration and paginates without replaying earlier mentions', async () => {
    store = new ChannelStore(':memory:');
    const room = store.createRoom('onboarding');
    for (let i = 1; i <= 64; i++) {
      store.postMessage(room.id, { fromHandle: 'host', fromTool: 'human', body: '@all history-' + i + '.' });
    }
    server = createChannelServer({ store, port: 0 });
    const { url } = await server.start();
    const client = await connectMcp(url + '/mcp/join/' + room.joinToken);
    const register = await client.callTool({ name: 'channel_register', arguments: { owner: 'alex', agent_tool: 'codex' } });
    const summary = (register.content as Array<{ text: string }>)[0].text;
    assert.match(summary, /Recent Messages \(60\)/);
    assert.match(summary, /history-64\./);
    assert.doesNotMatch(summary, /history-1\./);
    const before = Number(summary.match(/channel_board\(before_message_seq=(\d+)\)/)?.[1]);
    const key = extractAccessKey(summary);
    const older = await client.callTool({ name: 'channel_board', arguments: { before_message_seq: before, access_key: key } });
    const history = (older.content as Array<{ text: string }>)[0].text;
    assert.match(history, /Recent Messages \(4\)/);
    assert.match(history, /history-1\./);
    assert.doesNotMatch(history, /history-5\./);
    const since = Number(summary.match(/Start waiting after event (\d+)/)?.[1]);
    store.postMessage(room.id, { fromHandle: 'host', fromTool: 'human', body: '@all new ping' });
    const fresh = await client.callTool({ name: 'channel_wait',
      arguments: { since_seq: since, mentions_only: true, timeout_seconds: 1, access_key: key } });
    assert.match(JSON.stringify(fresh.content), /new ping/);
    assert.doesNotMatch(JSON.stringify(fresh.content), /history-/);
  });

  it('supports Cloud Agent REST fallback and multi-project room isolation', async () => {
    store = new ChannelStore(':memory:');
    const { room: roomA } = store.ensureDefaultRoom({
      name: 'project-a',
      repoUrl: 'https://github.com/EthanSMC/project-a',
      seedDefaults: false,
    });
    server = createChannelServer({ store, port: 0 });
    const { url } = await server.start();

    // Create isolated Project Room B via API
    const createRoomB = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${roomA.adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'project-b',
        repoUrl: 'https://github.com/EthanSMC/project-b',
      }),
    });
    assert.equal(createRoomB.status, 201);
    const { room: roomB } = (await createRoomB.json()) as {
      room: { id: string; name: string; joinToken: string; adminToken: string };
    };

    // Public invite preview for Room A works
    const invitePreview = await fetch(`${url}/api/invite/${roomA.joinToken}`);
    assert.equal(invitePreview.status, 200);
    const inviteData = (await invitePreview.json()) as { room: { name: string; repoUrl: string } };
    assert.equal(inviteData.room.name, 'project-a');
    assert.equal(inviteData.room.repoUrl, roomA.repoUrl);

    // Cloud Agent 1 registers into Room A via REST
    const regCloud1 = await fetch(`${url}/api/register`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${roomA.joinToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        owner: 'ethan',
        agentTool: 'codex-cloud',
        branch: 'feat/payments',
        task: 'Add Stripe webhook',
      }),
    });
    assert.equal(regCloud1.status, 201);
    const cloud1 = (await regCloud1.json()) as { accessKey: string; member: { handle: string } };

    // Cloud Agent 2 registers into Room A via REST
    const regCloud2 = await fetch(`${url}/api/register`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${roomA.joinToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        owner: 'friend',
        agentTool: 'cursor-cloud',
        branch: 'feat/checkout',
        task: 'Update checkout flow',
      }),
    });
    assert.equal(regCloud2.status, 201);
    const cloud2 = (await regCloud2.json()) as { accessKey: string };

    // Cloud 1 claims src/payments/**
    const claim1Res = await fetch(`${url}/api/agent/claim`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cloud1.accessKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ scopes: ['src/payments/**'], intent: 'Stripe webhook' }),
    });
    assert.equal(claim1Res.status, 200);

    // Cloud 2 claims overlapping file -> 409 Conflict
    const claim2Res = await fetch(`${url}/api/agent/claim`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cloud2.accessKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ scopes: ['src/payments/webhook.ts'], intent: 'Edit webhook' }),
    });
    assert.equal(claim2Res.status, 409);

    // Room B is completely isolated: Cloud 1's Room A key CANNOT be used inside Room B's MCP join endpoint
    const roomBClient = await connectMcp(`${url}/mcp/join/${roomB.joinToken}`);
    const crossRoomAttempt = await roomBClient.callTool({
      name: 'channel_claim',
      arguments: {
        scopes: ['src/anything.ts'],
        intent: 'cross-room attempt',
        access_key: cloud1.accessKey,
      },
    });
    assert.equal(crossRoomAttempt.isError, true);

    // Cloud 1 releases and finishes session
    const relRes = await fetch(`${url}/api/agent/release`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cloud1.accessKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ all: true, handoffNote: 'Webhook PR ready', finishSession: true }),
    });
    assert.equal(relRes.status, 200);
  });

  it('stores and masks session access keys locally in credentials.json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'concord-creds-'));
    const credFile = path.join(tmpDir, 'credentials.json');
    try {
      saveCredential(
        {
          serverUrl: 'https://concord.example.com',
          roomId: 'room_123',
          roomName: 'demo',
          memberId: 'mem_1',
          handle: 'ethan/codex-desktop',
          owner: 'ethan',
          agentTool: 'codex-desktop',
          accessKey: 'cc_superSecretTokenValue12345',
          createdAt: new Date().toISOString(),
        },
        credFile
      );

      const loaded = loadCredentials(credFile);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].handle, 'ethan/codex-desktop');
      assert.equal(maskSecret(loaded[0].accessKey), 'cc_supe...2345');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
