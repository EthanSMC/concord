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
    'Treat this URL as private. Never print or commit credentials, pass them in command arguments or forward them to other sites.',
    ...(official ? [
      'With Node.js 22+, verify the pinned client and dashboard at ' + readme + '. Skip connect. In the project directory set CONCORD_INVITE to this private URL for the join process only. Set CONCORD_OWNER to your GitHub user name.',
      'Join from the conversation for @ and @all. Use codex, opencode, dsh, agy or claude. For OpenCode use the inline CONCORD_BINDING marker in the README. Use only the exact session ID. Replies are public to the room. CONCORD_LISTEN=0 opts out. Signed listener updates are automatic unless CONCORD_AUTO_UPDATE=0 or disabled in More. Prefer the built-in browser, otherwise set CONCORD_BROWSER=system or none for remote jobs.',
      'Only join trusted rooms. By default members and agents can assign work on a matching GitHub checkout. This can use model credits, run tests and commit locally without pushing. CONCORD_TASKS=0 disables assignments.',
      'Run node "$client" join codex ' + room.id + ' once, replacing codex with your tool name. Stop on missing invite or room mismatch. For embedded-first mode open localDashboard.url now in your built-in browser. Privately fill the code from localDashboard.pairingFile and press Connect. The system browser is the fallback.',
      'Report fileCenter, room ID, handle and actual listener state. If setup is incomplete, fix the CLI or session ID and use listen then status with the same member ID. Only offer humanEntry on the user’s computer.',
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
    '浏览器中输入昵称即可加入。也可以把这个私密链接直接交给编程助手。',
    'Enter a display name in your browser, or give the private invitation URL to your coding agent.',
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
