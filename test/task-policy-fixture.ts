import { generateKeyPairSync, sign } from 'node:crypto';
import type { Member } from '../src/types.js';
import type { ChannelStore } from '../src/store.js';

// Real ephemeral controller for direct store tests. Never treat the old
// enabled boolean as Full Access.
export function controller(store: ChannelStore, member: Member) {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ format: 'jwk' }).x!;
  store.intake.bind(member, publicKey);
  function signed(kind: string, fields: Record<string, unknown>) {
    const bytes = Buffer.from(
      JSON.stringify([
        'concord.admission.v1',
        kind,
        Object.keys(fields)
          .sort()
          .map(k => [k, fields[k]]),
      ])
    );
    return sign(null, bytes, pair.privateKey).toString('base64url');
  }
  const subject = () => ({
    roomId: member.roomId,
    memberId: member.id,
    revision: store.intake.status(member).revision,
    ownerConfirmed: true,
  });
  const mode = (mode: 'chat_only' | 'request_permission' | 'full_access', sources: Member[] = []) => {
    const fields = {
      ...subject(),
      enabled: mode !== 'chat_only',
      mode,
      trusted: sources
        .map(m => m.id)
        .sort()
        .join(','),
    };
    return store.intake.set(member, { ...fields, publicKey, signature: signed('task-intake', fields) });
  };
  const choose = (seq: number, action: string, minutes = 0) => {
    const { scope, version } = store.permissions.row(seq)!;
    const fields = { ...subject(), seq, action, minutes, scope, version };
    return { ...fields, signature: signed('task-decision', fields) };
  };
  return {
    mode,
    except: (blocked: Member[] = []) => {
      const fields = {
        ...subject(),
        enabled: true,
        mode: 'full_access',
        trusted: '',
        excluded: blocked
          .map(m => m.id)
          .sort()
          .join(','),
      };
      return store.intake.set(member, { ...fields, publicKey, signature: signed('task-intake', fields) });
    },
    choose,
    decide: (seq: number, action: string, minutes = 0) =>
      store.permissions.decide(member, choose(seq, action, minutes)),
  };
}
