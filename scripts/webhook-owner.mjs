// Reference integration for the trusted private-chat host. Run outside the
// routine's OS account. The optional wake verifier needs no signing key.
import { createHash, createHmac, createPublicKey, sign, timingSafeEqual } from 'node:crypto';

export function privateController({ privateKey, ownerId, conversationId, confirmInPrivate }) {
  if (
    privateKey?.type !== 'private' ||
    privateKey.asymmetricKeyType !== 'ed25519' ||
    ![ownerId, conversationId].every((s) => typeof s === 'string' && s.trim()) ||
    typeof confirmInPrivate !== 'function'
  )
    throw Error('Trusted private chat required.');
  const ownerKey = createPublicKey(privateKey).export({ format: 'jwk' }).x;
  const hash = (object) => createHash('sha256').update(JSON.stringify(object)).digest('hex');
  const channel = hash(['concord-webhook-owner-v1', ownerId, conversationId]);
  return {
    ownerKey,
    channel,
    async approve(request) {
      const { challenge, review } = structuredClone(request);
      const full = challenge.action === 'task-mode' && challenge.args?.[0] === 'full_access';
      if (
        challenge.channel !== channel ||
        full !== !!challenge.confirmTwice ||
        !Number.isSafeInteger(challenge.expiresAt) ||
        challenge.expiresAt > Date.now() + 120000 ||
        (challenge.task && hash([review?.untrustedGoal, review?.files]) !== challenge.task.targetHash)
      ) {
        throw Error('Mismatched private request.');
      }
      // The host presents the complete operation as data and returns its own
      // authenticated interaction, never values from chat or a model response.
      const seen = new Set();
      async function ask(stage, kind) {
        if (Date.now() >= challenge.expiresAt) throw Error('Expired owner request.');
        const event = await confirmInPrivate(structuredClone({ challenge, review, stage }));
        if (
          event?.kind !== 'private' ||
          event.authorId !== ownerId ||
          event.chatId !== conversationId ||
          event.nonce !== challenge.nonce ||
          event.stage !== stage ||
          event.approved !== true ||
          typeof event.interactionId !== 'string' ||
          !event.interactionId ||
          seen.has(event.interactionId) ||
          Date.now() >= challenge.expiresAt
        )
          throw Error('Private confirmation required.');
        seen.add(event.interactionId);
        const bytes = JSON.stringify([
          'concord.admission.v1',
          kind,
          Object.keys(challenge)
            .sort()
            .map((k) => [k, challenge[k]]),
        ]);
        return sign(null, Buffer.from(bytes), privateKey).toString('base64url');
      }
      const signature = await ask('confirm', 'webhook-owner');
      return {
        nonce: challenge.nonce,
        signature,
        ...(full && { secondSignature: await ask('confirm_senders_and_future_scope', 'webhook-full-access') }),
      };
    },
  };
}

// The receiving routine authenticates the exact body, but still has to look
// up the delivery in the member's private local inbox before using it.
export function verifyWake({
  body,
  headers,
  senderKey,
  roomId,
  memberId,
  now = Date.now(),
  authMode = 'concord',
  signatureHeader = 'Stripe-Signature',
}) {
  const stripe = authMode === 'stripe';
  const match = stripe && /^t=(\d{10}),v1=([a-f0-9]{64})$/.exec(headers?.[signatureHeader.toLowerCase()] ?? '');
  const timestamp = stripe ? match?.[1] : headers?.['x-concord-timestamp'];
  const signature = stripe ? 'sha256=' + match?.[2] : headers?.['x-concord-signature'];
  const invalid = () => {
    throw Error('Unverified webhook notice.');
  };
  if (
    typeof body !== 'string' ||
    Buffer.byteLength(body) > 1024 ||
    typeof timestamp !== 'string' ||
    !['concord', 'stripe'].includes(authMode) ||
    !Number.isFinite(now) ||
    !(stripe ? /^\d{10}$/ : /^\d{13}$/).test(timestamp) ||
    Math.abs(now - Number(timestamp) * (stripe ? 1000 : 1)) > 300000 ||
    typeof senderKey !== 'string' ||
    senderKey.length < 16 ||
    typeof signature !== 'string' ||
    !/^sha256=[a-f0-9]{64}$/.test(signature)
  )
    invalid();
  const expected = createHmac('sha256', senderKey)
    .update(timestamp + '.' + body)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) invalid();
  let packet;
  try {
    packet = JSON.parse(body);
  } catch {
    invalid();
  }
  if (
    !packet ||
    Object.keys(packet).sort().join() !== 'deliveryId,memberId,roomId,seq,type' ||
    !/^room_[a-f0-9]{12}$/.test(roomId) ||
    !/^mem_[a-f0-9]{12}$/.test(memberId) ||
    packet.roomId !== roomId ||
    packet.memberId !== memberId ||
    !Number.isSafeInteger(packet.seq) ||
    packet.seq <= 0 ||
    !['mention', 'permission', 'task'].includes(packet.type) ||
    typeof packet.deliveryId !== 'string' ||
    !/^[a-f0-9]{32}$/.test(packet.deliveryId)
  )
    invalid();
  return packet;
}
