#!/usr/bin/env node
// Standalone, foreground companion to a full Concord membership. The
// installed, reviewed local copy owns the policy. Do not run from a PR tree.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { SigningDevice, readPrivate, type Call } from './device.js';
import { DelegationError, matches, memberPattern, personPattern, requireValid } from './protocol.js';
import { candidateAt, localReleaseSigner, releasePublicKey, reviewCandidate } from './release.js';
import { agentTransport } from './transport.js';

const usage = `Concord · client signing delegations
  review <commit>                                  check source, review records and CI without signing
  request <session-file> <receiving-member> <minutes>
  retry-request <session-file> <delegation>
  list <session-file>
  inspect <session-file> <delegation>
  approve <session-file> <delegation> [authorizer-id]    receiver, interactive; ID only for initial pairing
  submit <session-file> <delegation> <commit>
  retry <session-file> <nonce>
  result <session-file> <task-number>
  receive <session-file>                           one check on the signing device
  serve <session-file>                             foreground, Ctrl+C to stop

Use the absolute path to your own private mem_….json session file, never a token.
Owner controls are under Members → Delegations. Approval never pushes or deploys.`;

function open(file: string) {
  requireValid(isAbsolute(file), 'use_absolute_session_path');
  const member = basename(file, '.json');
  requireValid(matches(member, memberPattern) && file.endsWith('.json'), 'invalid_member_file');
  const s = JSON.parse(readPrivate(file).toString());
  const listenerPath = file.slice(0,-5) + '.listener.json';
  const binding = existsSync(listenerPath) ? JSON.parse(readPrivate(listenerPath).toString()) :
    s.admissionBinding ?? s.pendingBinding ?? s.taskBinding;
  requireValid(!binding || binding.roomId === s.roomId, 'wrong_identity');
  const identity = { service: binding?.base || s.serverUrl || 'https://concord.siduslab.tech', room: s.roomId, member };
  const transport = agentTransport(identity, s.accessKey);
  const choice = file.slice(0,-5) + '.intake.json';
  const gated: Call = async <T>(input: Record<string, unknown>) => {
    if (input.action === 'decision' && (input.packet as {data:{action:string}}).data.action === 'claim' &&
        (s.taskControl || existsSync(choice))) {
      const state = existsSync(choice) && JSON.parse(readPrivate(choice).toString());
      requireValid(state?.synced === true && state.enabled === true, 'intake_disabled', 409);
    }
    return transport<T>(input);
  };
  return new SigningDevice(join(homedir(), '.config', 'concord', 'delegations'), identity, releasePublicKey, gated);
}

async function authorize(device: SigningDevice, id: string, controller?: string) {
  requireValid(process.stdin.isTTY && process.stderr.isTTY, 'local_console_required');
  if (!controller) return device.confirmPaired(id, async view => {
    requireValid([view.sender,view.receiver].every(name=>matches(name,/^[a-z0-9_.\/-]{1,256}$/)), 'invalid_identity');
    const prompt = createInterface({input:process.stdin,output:process.stderr});
    try {
      const question = [
        view.sender + ' → ' + view.receiver + ' · ' + view.repo,
        '仅允许客户端清单签名，有效期至 ' + new Date(view.expiresAt).toLocaleString() + '。',
        '不含发布权限。可在成员侧栏的「委托授权」中撤销。',
        '是否允许？[y/N] ',
      ].join('\n');
      const answer = await prompt.question(question);
      return /^(?:y|yes|允许|确认)$/i.test(answer.trim());
    } finally { prompt.close(); }
  });
  requireValid(matches(controller, personPattern), 'authorizer_id_required');
  const { request, state } = await device.inspect(id);
  const r = request.data;
  requireValid(r.receiver === device.identity.member && state === 'pending', 'not_pending');
  // Do not display the expected answer from the relay. Obtain it from the
  // requesting device using an independently trusted channel.
  process.stderr.write([
    'Authorize repeated client manifest signing until ' + new Date(r.expiresAt).toISOString(),
    r.service + ' / ' + r.room + ' / ' + r.repo, r.sender + ' → ' + r.receiver,
    'Authorizer ' + controller + '. No publishing or arbitrary signing.',
    'Check the requester and scope independently. Leave blank to cancel.',
  ].join('\n') + '\n');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question('Paste the 64-character request fingerprint from the sender: ');
    requireValid(/^[0-9a-f]{64}$/.test(answer.trim()), 'not_confirmed');
    return await device.approve(id, answer.trim(), controller);
  } finally { rl.close(); }
}

async function pairWhenKnown(device: SigningDevice, request: {id:string; receiver:string}) {
  if (!device.hasPriorRequest(request.receiver)) return request;
  // Wait briefly for the receiver's normal inbox check. A slow/offline
  // receiver can be resumed with retry-request, with no new grant or key.
  for (let attempt = 0; ; attempt++) {
    const result = await device.answerPairing(request.id);
    if (result.state !== 'waiting_for_receiver' || attempt === 6) return result;
    await delay(1000);
  }
}

async function run(args: string[]) {
  const [verb, path, a, b] = args;
  if (!verb || verb === '--help') return usage;
  if (verb === 'review' && args.length === 2) return reviewCandidate(await candidateAt(path));
  const expected: Record<string,number> = { request:4, 'retry-request':3, list:2, inspect:3, approve:4,
    submit:4, retry:3, result:3, receive:2, serve:2 };
  requireValid(Object.hasOwn(expected, verb) && (args.length === expected[verb] ||
    (verb === 'approve' && args.length === 3)), 'see_help');
  const device = open(path);
  try {
    switch (verb) {
      case 'request': {
        requireValid(/^[1-9]\d{0,5}$/.test(b), 'invalid_duration');
        const request = await device.request(a, Number(b) * 60_000, id => process.stderr.write('Request ID ' + id + '\n'));
        return await pairWhenKnown(device,request);
      }
      case 'retry-request': return await pairWhenKnown(device,await device.retryRequest(a));
      case 'list': return await device.list();
      case 'inspect': return await device.inspect(a);
      case 'approve': return await authorize(device, a, b);
      case 'submit': {
        const packet = await device.prepare(a, await candidateAt(b));
        process.stderr.write('Retry nonce ' + packet.data.nonce + '\n');
        return await device.submit(packet.data.nonce);
      }
      case 'retry': return await device.submit(a);
      case 'result': {
        const result = await device.result(Number(a));
        return result.verified ? result.manifest : result;
      }
      case 'receive': return await device.receive(localReleaseSigner);
      case 'serve': {
        let pause = 3000;
        for (;;) {
          try {
            const results = await device.receive(localReleaseSigner);
            for (const result of results) console.log(JSON.stringify(result));
            pause = 3000;
          } catch (e) {
            if (e instanceof DelegationError && [401,403].includes(e.status)) throw e;
            process.stderr.write('Could not check pending work. Signing paused.\n');
            pause = Math.min(60_000, pause * 2);
          }
          await delay(pause);
        }
      }
    }
  } finally { device.close(); }
}

run(process.argv.slice(2)).then(result => {
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
}).catch(error => {
  console.error(error instanceof DelegationError ? error.code : 'Could not verify or complete the operation.');
  process.exitCode = 1;
});
