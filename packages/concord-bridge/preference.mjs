// Called by the trusted, private owner entry only. Do not export this operation
// from the host's message interface, or derive either flag from a room payload.
import { randomUUID } from 'node:crypto';
import { requireState, resolveBinding, save } from './binding.mjs';

export function rememberDecision({home, base, cwd, sessionId}, {enabled, autoUpdate}) {
  const binding = resolveBinding(home, base, {cwd, threadId:sessionId});
  requireState(typeof enabled==='boolean' && typeof autoUpdate==='boolean', 'explicit_choices_required');
  requireState(!enabled || binding.member.listener?.reason!=='opted-out',
    'listener_opted_out');
  save(binding.prefix+'.bridge-consent.json', {
    scope:binding.scope, revision:randomUUID(), enabled, autoUpdate,
  });
  const saved=resolveBinding(home,base,{cwd,threadId:sessionId});
  return {authorized:saved.allowed,paused:saved.paused,autoUpdate:saved.autoUpdate};
}
