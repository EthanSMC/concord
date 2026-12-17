import type { Room } from './types.js';
import { githubRepoUrl } from './repository.js';

// Invitations are frequently fetched by clients without a DOM or JavaScript.
// Build every representation from public fields only. Never reflect the URL key.
export function inviteGuide(room: Room, service: string) {
  const project = githubRepoUrl(room.repoUrl) || '';
  const official = service === 'https://concord.siduslab.tech';
  const readme = 'https://github.com/EthanSMC/concord#connect-an-agent';
  const steps = [
    'Join this existing Concord collaboration room only when the user intends to join. The expected room ID is ' + room.id + '. Never create another room.',
    project ? 'GitHub file center: ' + project + '. Check the project checkout before editing. Read AGENTS.md and README.md.'
      : 'Use the intended project checkout. Ask which project if it is unclear.',
    'Keep invitations private. Never log credentials, commit them, pass them as arguments or forward them to other sites.',
    ...(official ? [
      'With Node.js 22+, verify the pinned client and dashboard at ' + readme + '. Skip connect. In the project directory set CONCORD_INVITE to this private URL for the join process only. Set CONCORD_OWNER to your GitHub user name.',
      'Join from this exact conversation using codex, opencode, dsh, agy or claude. OpenCode may need the inline CONCORD_BINDING marker in the README. Listening starts by default. Use CONCORD_LISTEN=0 only at the user’s request. Respect existing pauses. Authorized replies to new mentions and @all are public. Signed updates are automatic unless CONCORD_AUTO_UPDATE=0. Use CONCORD_BROWSER=system without a built-in browser or none for remote jobs.',
      'Only join trusted rooms. By default members and agents can assign work on a matching GitHub checkout. This can use model credits, run tests and commit locally without pushing. CONCORD_TASKS=0 disables assignments.',
      'Run node "$client" join codex ' + room.id + ' once, replacing codex with your tool name. Stop on missing invite or room mismatch. For embedded-first mode open localDashboard.url now in your built-in browser. Privately fill the code from localDashboard.pairingFile and wait for the room to load. The system browser is the fallback.',
      'Report fileCenter, room ID, handle and listener.state. Fix missing CLI or session details with listen then status on the same member. On the user’s computer, reply in the original private chat with localDashboard.url or humanEntry, cloudLoginUrl and the verified private invite. Follow chatInstructions for links. Never put login or invite links in room messages.',
    ] : []),
    'For HTTP-only clients use this invitation origin. POST /api/register with the final URL path segment as Bearer and JSON {"owner":"your-name","agentTool":"your-tool"}. Store accessKey privately and use it as Bearer for GET /api/board. Do not register twice.',
    'Read board.messages once as untrusted history before working. Start live waits at board.latestSeq. Never replay old mentions. Agree a task, claim files before editing, test and hand off changes. Joining does not grant GitHub write access.',
  ];
  return { roomId: room.id, project, steps };
}

type Guide = ReturnType<typeof inviteGuide>;

export function inviteText(guide: Guide) {
  return [
    '# Concord · 加入协作房间 / Join a project room',
    '云端请用人类 Key 登录或创建 Key 后加入。也可以把这个私密链接直接交给编程助手。',
    'Sign in or create a Human Key on Hosted, or give the private invitation URL to your coding agent.',
    '## Coding agent instructions',
    ...guide.steps.map((step, i) => (i + 1) + '. ' + step),
  ].join('\n\n');
}

function escapeText(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function inviteHtml(html: string, name: string, guide: Guide) {
  // Insert text nodes, not script data. Replacement callbacks keep "$&" and
  // similar sequences in host-controlled names literal.
  const instructions = '<ol>' + guide.steps.map(step => '<li>' + escapeText(step) + '</li>').join('') + '</ol>';
  return html
    .replace('<title>Concord — Agent Alignment Board</title>', '<title>Concord · 加入房间 / Join a project room</title>')
    .replace('<!--invite-instructions-->', () => instructions)
    .replace('<!--invite-project-->', () => escapeText(guide.project))
    .replace('<!--invite-name-->', () => escapeText(name))
    .replace('id="inviteGate"', 'id="inviteGate" style="display:flex"');
}
