/** Contract draft. It holds no session, inbox, transport, model, or durable admission proof. */
const decisions = new Set(['accepted', 'rejected', 'unknown']);
const observations = new Set(['present', 'absent', 'unknown']);
const withdrawn = new Set(['removed', 'claimed', 'unknown']);
const valid = (x, id, states) => x?.eventId === id && states.has(x.state);

/** Do not retry unknown/hanging admissions: a later reconciliation reads the original result. */
export function hostContract({admit, lookup, withdraw} = {}) {
  const seen = new Map();
  let closed = false;
  const call = async (op, id, states) => {
    if (closed || typeof id !== 'string' || !id) return {eventId:id, state:'unknown'};
    try { const answer = await op(id); return valid(answer,id,states) ? answer : {eventId:id,state:'unknown'}; }
    catch { return {eventId:id,state:'unknown'}; }
  };
  return Object.freeze({
    admit(event, {canAdmit, signal} = {}) {
      const id = event?.eventId;
      if (closed || typeof id !== 'string' || !id || typeof canAdmit !== 'function' || !signal || signal.aborted) return Promise.resolve({eventId:id,state:'rejected'});
      if (seen.has(id)) return seen.get(id);
      const pending = (async () => {
        try {
          if (await canAdmit() !== true) return {eventId:id,state:'rejected'};
          if (signal.aborted || closed) return {eventId:id,state:'rejected'};
          return await call(admit,id,decisions);
        } catch { return {eventId:id,state:'unknown'}; }
      })();
      seen.set(id,pending); return pending;
    },
    lookup(id) { return call(lookup,id,observations); },
    withdraw(id) { return call(withdraw,id,withdrawn); },
    dispose() { closed = true; },
  });
}

/** Not a working host. No verified native factory or isolation check here. */
export async function connectContractHost() { throw Error('native_host_not_implemented'); }
