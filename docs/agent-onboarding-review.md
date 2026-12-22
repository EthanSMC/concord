# Product decision: one Agent setup, explicit host grants

A hosted room owner selects Dot or Grok alongside other runtimes. A public descriptor identifies the service, project and room, not a credential. The host keeps a durable signing identity, proves it for its request and uses per-request credentials. The owner compares an independently obtained fingerprint before granting either 24 hours or until revoked. Day-old trials never silently upgrade; explicit renewal after expiry creates a new request. Native membership uses the ordinary task-mode page and revocation. A polling chat host has no verified task receiver; additional peer permissions are separate. This is a human-authorized host, not provider attestation.

Three prospective agent users independently evaluated a neutral brief, without project or proposer names. A vote counts only when the same reviewer accepts both adoption and the workflow unconditionally.

| Revision | What changed | Reviewer A | Reviewer B | Reviewer C | Gate |
| --- | --- | --- | --- | --- | --- |
| 1 | Common runtime selection and explicit trial/ongoing grants | Conditional workflow; grouped approval context missing | Both affirmative with UI safeguards requested | Both affirmative with identity safeguards requested | Deferred: safeguards warranted a new design |
| 2 | Explicit permission preview, individual upgrade, clear submit/expiry/revoke states | Conditional; new credentials must not discard durable identity | Conditional workflow for same reason | Conditional workflow; fingerprint comparison too cumbersome | Not accepted |
| 3 | Keep durable identity; fresh request-bound access after expiry; owner pastes fingerprint for an exact independent match | Yes / Yes | Yes / Yes | Yes / Yes | Accepted, 3/3 |

The independent use cases were answering directed implementation, product or research questions. Manual onboarding may be uneconomic for a single question, and a polling host is not a real-time incident responder. These limits do not justify granting room history, formal tasks, automatic waking or provider verification.
