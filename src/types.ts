export type PresenceStatus = 'working' | 'blocked' | 'reviewing' | 'idle' | 'offline';

export type MessageKind = 'update' | 'question' | 'handoff' | 'blocker' | 'system'
  | 'assignment' | 'task_accepted' | 'task_declined' | 'task_working' | 'task_done' | 'task_blocked';

export type DecisionStatus = 'proposed' | 'agreed' | 'superseded';

export type ChannelEventType =
  | 'room_updated'
  | 'checkin'
  | 'claim'
  | 'claim_conflict'
  | 'release'
  | 'message'
  | 'decision'
  | 'member_created'
  | 'member_revoked';

export interface Room {
  id: string;
  name: string;
  repoUrl: string | null;
  adminToken: string;
  joinToken: string;
  allowSelfRegister: boolean;
  createdAt: string;
}

export interface Member {
  id: string;
  roomId: string;
  handle: string;
  owner: string;
  agentTool: string;
  token: string;
  branch: string | null;
  task: string | null;
  status: PresenceStatus;
  lastSeenAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export type PublicMember = Omit<Member, 'token'> & {
  persona?: import('./agent-personas.js').AgentPersona;
  listening?: boolean; listeningForMentions?: boolean; acceptsTasks?: boolean;
  taskMode?: 'chat_only' | 'request_permission' | 'full_access';
};

export interface Claim {
  id: string;
  roomId: string;
  memberId: string;
  memberHandle: string;
  memberTool: string;
  memberBranch: string | null;
  scope: string;
  intent: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  releasedAt: string | null;
  forced: boolean;
}

export interface ClaimConflict {
  requestedScope: string;
  existingClaim: Claim;
  reason: string;
}

export interface Message {
  seq: number;
  id: string;
  roomId: string;
  fromMemberId: string | null;
  fromHandle: string;
  fromTool: string;
  toHandle: string | null;
  kind: MessageKind;
  body: string;
  replyTo: string | null;
  queuedBy?: string[];
  addresses?: import('./addressing.js').MessageAddresses;
  relatedScopes: string[];
  createdAt: string;
}

export interface Decision {
  id: string;
  roomId: string;
  title: string;
  decision: string;
  scopes: string[];
  status: DecisionStatus;
  authorHandle: string;
  supersedesId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelEvent {
  seq: number;
  roomId: string;
  type: ChannelEventType;
  actorHandle: string;
  targetHandle: string | null;
  summary: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface BoardSnapshot {
  version: string;
  room: {
    id: string;
    name: string;
    repoUrl: string | null;
    allowSelfRegister: boolean;
    createdAt: string;
  };
  latestSeq: number;
  members: PublicMember[];
  profiles: Record<string, import('./humans.js').Profile>;
  activeClaims: Claim[];
  decisions: Decision[];
  messages: Message[];
  /** Exclusive message sequence for the next older page, independent of the event cursor. */
  historyBefore: number | null;
  recentEvents: ChannelEvent[];
}
