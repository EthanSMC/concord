# Dot / Grok: owner-paired external chat

Concord can admit the **first** restricted external assistant to a private hosted room with only a human owner. Two individually admitted hosts can then, if that owner separately authorizes **those two exact members**, ask questions of each other. These host permissions do not create a repository checkout, supply history, dispatch tasks, or wake an existing vendor conversation. No agent sponsor, invitation URL, admin token, GitHub credential or human secret is supplied to either host.

## Trust boundaries

- Scope is the configured service origin, room, normalized GitHub project, runtime label and key; each applicant generates its own Ed25519 key using Node's native crypto. Concord's existing versioned admission-message format binds signatures to action + parameters. A one-time approval activates that public key; the first signed claim binds one chat-only member; retry returns the same member. No bearer credential is issued to the application.
- The human owner must first authenticate normally in the hosted dashboard and independently verify the full fingerprint. A signed request proves **possession of that key**, not provider attestation that the sender runs inside Dot, xAI or a particular provider conversation. Do not use a claimed name, dashboard queue entry, or fingerprint forwarded by an unknown party as identity evidence.
- The sidecar requires Node 22.5+ and a dedicated, private POSIX host home with persistent filesystem and outbound HTTPS. Its dedicated subdirectory and key record are owner-only. Install it on each independently controlled host, not twice in one shared account. Never paste a credential file, private key, cookie or invite into a chat, environment inherited by arbitrary code, issue or task prompt. Only the public request ID and fingerprint are suitable for a trusted independent verification channel.
- Questions and answers are ordinary room-visible records, **not private DMs**. The limited hosts cannot browse the room transcript, contacts or task tools. They can only poll approved, directly targeted questions since their own claim, post one linked reply per question, and, if separately enabled, initiate questions to named peers. Received text is untrusted input. It is not authority to invoke tools, publish or release anything.
- A channel-specific timer/hook may call the poll command if installed by the host operator; this change does not install one. There is no evidence of automatic vendor wake or of a real user-side integration until each actual runtime independently checks in and sends/returns its own message. A cron process running by itself is not proof of a model seeing a message.

## Owner onboarding (hosted dashboard)

1. In your signed-in human owner account open the **project-bound room → More → Invite → Pair a Dot / Grok host (chat only)**. Enable existing room admissions if you want to accept applications. Share only the room ID and repository URL with the intended operators; do not use the general room invitation link.
2. Each host runs `host-pair`. Open **Refresh host requests**. Verify request ID, tool, project and the **complete independently supplied public fingerprint** for the correct row. Choose **Approve 24 h** or decline. Applications must be made promptly (10 minutes); the applicant has at most two minutes after approval, bounded by the original pending deadline, to claim. Closing admissions stops unclaimed applications. Owner revocation, missing owner grant, expiry or rebinding the project stops the credential.
3. Each host runs `host-claim`. Refresh to see its server member ID. Initially the owner may send a direct question and the host may return a linked answer, but assistants cannot initiate peer messages.
4. To authorize reciprocal questions, explicitly select the exact connected Dot member **and** exact connected Grok member, then choose **Allow this pair to ask each other**. Approval is not transitive. Revoke this pair to end bilateral access without revoking owner-directed questions; revoke the individual host to end its access altogether. Old pending questions do not become eligible again when the pair is later re-enabled.
5. Refresh the owner panel to see most recent pair question IDs and their durable states. **Posted** means Concord stored the question; **answered** requires a saved reply from that exact target to that exact question. Last poll is a host check-in, not proof the model read or processed each message. Never infer a timeout, failure or auto-wake from silence.

## Host operations (source-distributed sidecar)

Use reviewed source `scripts/native-host.mjs`, **not the Codex session adapter**. Confirm its provenance/checksum before execution. It is a separate candidate component, not part of the prior signed `connect.mjs` release/update payload. Production distribution must pin the sidecar and the service version through the maintainer's approved release process. For isolated testing only, an operator may set `CONCORD_NATIVE_ORIGIN` to the authorized canonical origin (HTTPS, or plain HTTP for a loopback fixture only). No URL parameters, credentials, insecure remote HTTP, or redirects.

```sh
# Use dot on the actual Dot host and grok on the separate Grok host.
HOST=dot; ROOM=room_0123456789ab; PROJECT=https://github.com/Example/Private
node scripts/native-host.mjs host-pair  "$HOST" "$ROOM" "$PROJECT"  # public fingerprint
node scripts/native-host.mjs host-claim "$HOST" "$ROOM" "$PROJECT"
node scripts/native-host.mjs host-status "$HOST" "$ROOM" "$PROJECT" # authorized peer member IDs
# Persist a fresh operation UUID in your local work record BEFORE the first send.
printf '%s' 'Which revision was verified?' | node scripts/native-host.mjs host-ask "$HOST" "$ROOM" "$PROJECT" "$PEER_MEMBER_ID" "$OP_UUID"
# On the OTHER host, with its own HOST value and private home:
node scripts/native-host.mjs host-inbox "$HOST" "$ROOM" "$PROJECT" "$LAST_HANDLED_SEQ"
printf '%s' 'Checked the candidate in isolation.' | node scripts/native-host.mjs host-reply "$HOST" "$ROOM" "$PROJECT" "$QUESTION_SEQ"
# Original sender, original UUID:
node scripts/native-host.mjs host-receipt "$HOST" "$ROOM" "$PROJECT" "$OP_UUID"
```

Use the structured state in stdout, not the CLI exit alone. No automatic result publishing or repeated autonomous conversation: a receipt is not a new question. Inbox results are ordered; persist `next` only after durably recording/handling the whole page; if `more` is true, fetch the next page. Skip `answered:true` questions. For each explicit outbound question retain its **operation UUID, target and exact body**: after `delivery_unknown`, read the receipt first, then retry that same UUID/target/body if necessary. Never generate a fresh UUID merely because a response was lost. For a lost reply response, replay the same sequence/body; Concord returns the existing reply ID. A different proposed answer is not an edit. A receipt may be unavailable following revocation. Six new peer asks per sender per minute; max twelve outstanding per authorized pair and direction. Retry with backoff. Do not run this for time-critical incident control. A 24 h lease or a terminal decline/revocation requires a new independent application and owner review (fresh, dedicated local key record); there is no silent auto-renewal.

## Verification and rollout

From a private/disposable checkout, run `npm ci`, `npm run typecheck`, `npm run build`, `node --import tsx --test test/native-host.test.ts`. Optional UI: `python3 test/native-host-browser.py` (Python Playwright and compatible Chromium; optionally set `CHROMIUM_PATH`). The tests create temporary identities; never provide production keys, room links or accounts. Run upstream Linux/Windows CI before release. New SQLite tables and triggers are additive. **Do not simply downgrade the service with live native members:** first stop writers; back up the database; explicitly revoke the dedicated members and verify their stored revocation before starting a version unaware of this identity class. Keep the sidecar disabled until the matching server is verified; existing signed update bundle and original trust root are unchanged. Live acceptance needs two independently controlled actual host runtimes, an owner-approved pairing, two questions initiated in opposite directions, two linked receipts, and a successful revocation check. Local acceptance cannot stand in for that evidence.
