import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelStore } from '../src/store.js';

describe('ChannelStore coordination engine', () => {
  let store: ChannelStore;

  afterEach(() => {
    store?.close();
  });

  it('keeps release delivery idempotent across actual database restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'concord-update-'));
    const file = join(dir, 'room.db');
    const release = { id: 'restart', notes: ['One notice'], listenerNotice: 'Reconnect' };
    const first = new ChannelStore(file, undefined, true);
    const room = first.createRoom('First');
    const agent = first.createMember(room.id, { owner: 'off', agentTool: 'claude' });
    try {
      assert.equal(first.publishRelease(release), 1);
    } finally { first.close(); }
    const second = new ChannelStore(file, undefined, true);
    try {
      assert.equal(second.publishRelease(release), 0);
      assert.equal(second.listMessages(room.id).length, 1);
      assert.equal(second.listenerNotice(agent)?.body, 'Reconnect');
    } finally {
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delivers one update per existing room per release without creating mention work', () => {
    store = new ChannelStore(':memory:');
    const a = store.createRoom('first');
    const b = store.createRoom('second');
    store.updateRoom(b.id, { allowSelfRegister: false });
    const agent = store.createMember(a.id, { owner: 'dev', agentTool: 'codex' });
    const release = { id: '1', notes: ['Changes for @all and @dev/codex'] };
    assert.equal(store.publishRelease(release), 2);
    const c = store.createRoom('later');
    assert.equal(store.publishRelease(release), 0);
    assert.equal(store.listMessages(c.id).length, 0);
    for (const room of [a, b]) {
      const messages = store.listMessages(room.id);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].kind, 'system');
      assert.equal(messages[0].fromTool, 'concord');
      assert.match(messages[0].body, /Changes for @all/);
    }
    assert.equal(store.getMention(agent, store.getLatestEventSeq(a.id)), null);
    assert.equal(store.publishRelease({ id: '2', notes: ['More changes'] }), 3);
    assert.equal(store.listMessages(b.id).length, 2);
    assert.equal(store.listMessages(c.id).length, 1);
  });

  it('bootstraps default room with codex and dsh members', () => {
    store = new ChannelStore(':memory:');
    const boot = store.ensureDefaultRoom({ name: 'demo-repo' });
    assert.equal(boot.created, true);
    assert.equal(boot.room.name, 'demo-repo');
    assert.equal(boot.members.length, 2);
    assert.equal(boot.members[0].handle, 'you/codex');
    assert.equal(boot.members[1].handle, 'friend/dsh');
    assert.ok(boot.members[0].token.startsWith('cc_'));

    // Public snapshot never exposes member tokens
    const snap = store.getBoardSnapshot(boot.room.id);
    assert.ok(snap);
    assert.equal('token' in snap.members[0], false);
  });

  it('prevents overlapping claims between Codex and DSH and allows after release', () => {
    store = new ChannelStore(':memory:');
    const { room, members } = store.ensureDefaultRoom({ name: 'demo-repo' });
    const [codex, dsh] = members;

    store.checkin(codex, { branch: 'feat/auth', task: 'Implement JWT auth' });
    store.checkin(dsh, { branch: 'feat/oauth', task: 'Add OAuth login' });

    const c1 = store.claimScopes(codex, {
      scopes: ['src/auth/**', 'src/types/session.ts'],
      intent: 'Refactor JWT token verification',
    });
    assert.equal(c1.ok, true);
    assert.equal(c1.granted.length, 2);

    // DSH tries to claim overlapping file inside src/auth/**
    const c2 = store.claimScopes(dsh, {
      scopes: ['src/auth/login.ts', 'src/ui/LoginButton.tsx'],
      intent: 'Wire OAuth button and callback',
    });
    assert.equal(c2.ok, false);
    assert.equal(c2.granted.length, 0); // atomic: neither scope granted
    assert.equal(c2.conflicts.length, 1);
    assert.equal(c2.conflicts[0].existingClaim.memberHandle, 'you/codex');

    // DSH claims non-overlapping UI scope — succeeds
    const c3 = store.claimScopes(dsh, {
      scopes: ['src/ui/LoginButton.tsx'],
      intent: 'Build OAuth login UI first',
    });
    assert.equal(c3.ok, true);
    assert.equal(c3.granted.length, 1);

    // Codex releases with handoff note -> DSH can now claim src/auth/login.ts
    const rel = store.releaseScopes(codex, {
      all: true,
      handoffNote: 'JWT refactor pushed to feat/auth, auth/login.ts is free',
      commitOrBranch: 'feat/auth',
    });
    assert.equal(rel.released.length, 2);
    assert.ok(rel.handoffMessage);

    const c4 = store.claimScopes(dsh, {
      scopes: ['src/auth/login.ts'],
      intent: 'Add OAuth callback handler',
    });
    assert.equal(c4.ok, true);
    assert.equal(c4.granted.length, 1);
  });

  it('wakes up waitForEvents when another agent posts a reply', async () => {
    store = new ChannelStore(':memory:');
    const { room, members } = store.ensureDefaultRoom({ name: 'demo-repo' });
    const [codex, dsh] = members;

    const seqBefore = store.getLatestEventSeq(room.id);
    const waitPromise = store.waitForEvents(codex, {
      sinceSeq: seqBefore,
      timeoutSeconds: 5,
      onlyForMe: true,
    });

    setTimeout(() => {
      store.postMessage(room.id, {
        fromMemberId: dsh.id,
        fromHandle: dsh.handle,
        fromTool: dsh.agentTool,
        toHandle: codex.handle,
        kind: 'update',
        body: 'Return 201 with { id, status } for POST /orders',
      });
    }, 30);

    const res = await waitPromise;
    assert.equal(res.timedOut, false);
    assert.equal(res.events.length, 1);
    assert.equal(res.events[0].actorHandle, 'friend/dsh');
  });

  it('supersedes previous decisions cleanly', () => {
    store = new ChannelStore(':memory:');
    const { room, members } = store.ensureDefaultRoom({ name: 'demo-repo' });
    const [codex, dsh] = members;

    const d1 = store.recordDecision(room.id, {
      title: 'Auth token format',
      decision: 'Use opaque session cookies',
      scopes: ['src/auth/**'],
      authorHandle: codex.handle,
    });
    const d2 = store.recordDecision(room.id, {
      title: 'Auth token format (revised)',
      decision: 'Use short-lived JWT + refresh cookie',
      scopes: ['src/auth/**'],
      authorHandle: dsh.handle,
      supersedesId: d1.id,
    });

    const decisions = store.listDecisions(room.id);
    const oldDec = decisions.find((d) => d.id === d1.id)!;
    const newDec = decisions.find((d) => d.id === d2.id)!;
    assert.equal(oldDec.status, 'superseded');
    assert.equal(newDec.status, 'agreed');
  });
});
