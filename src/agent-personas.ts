import type { DatabaseSync } from 'node:sqlite';

// The short names and artwork are display data only. Never look up a
// recipient, prove ownership or join two memberships by either value.
export type AgentPersona = { nickname: string; portrait: number; label?: string };

// These names and syllable positions are fixed for existing installations.
// The generated series uses at least six letters and never repeats the list.
const names = `
  Orbit Pico Nori Luma Miso Taro Kiko Pip Boba Zuzu Fenn Tiko Yuki Dot Coco Byte
  Rumi Rio Lumi Tofu Koda Kumo Maple Sunny Robin Mint Wren Sky Momo Niko Pebbe Olive
  Finn Bean Moki Cleo Sage Onyx Zane Etta Juno Nell Flit Kiwi Nemo Rune Atlas Moss
  Blu Mika Opal Tilly Ace Faye Theo Uma Reed Rui Cosmo Max Fizz Iris Jun Aiko
  Alto Brio Dune Ella Hero Izzy Joy Kai Lux Neo Ori Paz Rose Sora Tess Vito
  Axel Bisc Coda Dove Fern Gale Hugo Inka Jade Ken Leo Mia Oak Puck Rae Sol
  Ash Bell Chip Dew Ember Fay Glen Hope Ivo Jett Kira Luca Nala Olli Remy Snow
  Aura Basil Cove Dash Eden Flo Goose Haze Ivy Jin Loki May Otto Pearl Rex Teo
`.trim().split(/\s+/);

const syllables = `
  ba be bi bo bu da de di do du fa fe fi fo fu ga ge gi go gu
  ka ke ki ko ku la le li lo lu ma me mi mo mu na ne ni no nu
  pa pe pi po pu ra re ri ro ru sa se si so su ta te ti to tu
  va ve vi vo vu ya ye yi yo yu za ze zi zo zu ha he hi ho hu
`.trim().split(/\s+/);

function nickname(slot:number) {
  if (slot < names.length) return names[slot];
  let n=slot-names.length, word='', offset=0;
  // Fixed-width syllables encode the entire sequence. Each digit selects
  // a distinct syllable for a given prefix, including after capacity grows.
  do {
    const index=(n%syllables.length + offset)%syllables.length;
    word+=syllables[index];
    offset=(index*13+31)%syllables.length;
    n=Math.floor(n/syllables.length);
  } while (word.length<6 || n);
  return word[0].toUpperCase()+word.slice(1);
}

export function personaFor(slot:number,label?:unknown):AgentPersona {
  if (!Number.isSafeInteger(slot) || slot<0) throw new Error('Invalid Agent appearance.');
  return {nickname:nickname(slot), portrait:slot,
    ...(typeof label==='string' && /^[a-zA-Z0-9_-]{1,24}$/.test(label) && {label})};
}

// Allocate once at enrollment, including members created by older releases.
// Human accounts, tokens, handles and the original device keys are untouched.
// The first verified link pins the owner's own cross-room appearance. Every
// peer still sees only that membership's independent room appearance.
export function installAgentPersonas(db:DatabaseSync, initial:readonly {member:string; portrait:number; label?:string}[] = []) {
  if (initial.length && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='agent_personas'").get())
    throw Error('Appearances have already been assigned.');
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_personas (
      slot INTEGER PRIMARY KEY AUTOINCREMENT,
      member TEXT NOT NULL UNIQUE REFERENCES members(id) ON DELETE CASCADE,
      anchor TEXT UNIQUE REFERENCES network_identities(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS agent_display_labels (
      member TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE, label TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS create_agent_persona AFTER INSERT ON members
    WHEN NEW.agent_tool <> 'human' BEGIN
      INSERT INTO agent_personas(member) VALUES(NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS anchor_agent_persona AFTER INSERT ON network_members
    WHEN NOT EXISTS (SELECT 1 FROM agent_personas WHERE anchor=NEW.agent_id) BEGIN
      UPDATE agent_personas SET anchor=NEW.agent_id WHERE member=NEW.member_id;
    END;

  `);
  // A reviewed preview can reserve slots once, before the first enrollment.
  // A label is local to the membership, even for the same verified owner.
  for (const {member,portrait,label} of initial) {
    const link=db.prepare('SELECT agent_id FROM network_members WHERE member_id=?').get(member);
    db.prepare('INSERT INTO agent_personas(slot,member,anchor) VALUES(?,?,?)')
      .run(portrait+1,member,link?.agent_id??null);
    if (label) db.prepare('INSERT INTO agent_display_labels VALUES(?,?)').run(member,label);
  }
  db.exec(`
    INSERT INTO agent_personas(member)
      SELECT m.id FROM members m WHERE m.agent_tool <> 'human'
      AND NOT EXISTS(SELECT 1 FROM agent_personas p WHERE p.member=m.id) ORDER BY m.rowid;
    UPDATE agent_personas SET anchor=(
      SELECT n.agent_id FROM network_members n WHERE n.member_id=agent_personas.member
    ) WHERE member IN (
      SELECT n.member_id FROM network_members n
      WHERE n.rowid=(SELECT MIN(link.rowid) FROM network_members link WHERE link.agent_id=n.agent_id)
      AND NOT EXISTS(SELECT 1 FROM agent_personas p WHERE p.anchor=n.agent_id)
    );
  `);
}

// The caller supplies a verified viewer from the dashboard session only.
// No anchor, underlying network ID, or other-room membership is projected.
export function roomPersonas(db:DatabaseSync,room:string,viewer?:string) {
  const rows=db.prepare(`
    SELECT m.id,COALESCE(own.slot,p.slot) AS slot,l.label FROM members m
    JOIN agent_personas p ON p.member=m.id
    LEFT JOIN agent_display_labels l ON l.member=m.id
    LEFT JOIN network_members n ON n.member_id=m.id
    LEFT JOIN network_identities i ON i.id=n.agent_id AND i.human_id=?
    LEFT JOIN agent_personas own ON own.anchor=i.id
    WHERE m.room_id=? AND m.revoked_at IS NULL AND m.agent_tool <> 'human'
  `).all(viewer??null,room);
  return new Map(rows.map(row=>[String(row.id),personaFor(Number(row.slot)-1,row.label)] as const));
}
