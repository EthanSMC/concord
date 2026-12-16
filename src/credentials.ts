import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface StoredAgentCredential {
  serverUrl: string;
  roomId: string;
  roomName: string;
  memberId: string;
  handle: string;
  owner: string;
  agentTool: string;
  accessKey: string;
  createdAt: string;
}

interface CredentialsFile {
  version: 1;
  sessions: StoredAgentCredential[];
}

export function defaultCredentialsPath(): string {
  return path.join(os.homedir(), '.concord', 'credentials.json');
}

export function loadCredentials(filePath = defaultCredentialsPath()): StoredAgentCredential[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CredentialsFile>;
    return Array.isArray(parsed.sessions) ? parsed.sessions : [];
  } catch {
    return [];
  }
}

export function saveCredential(
  cred: StoredAgentCredential,
  filePath = defaultCredentialsPath()
): string {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const existing = loadCredentials(filePath).filter(
    (s) => !(s.serverUrl === cred.serverUrl && s.memberId === cred.memberId)
  );
  existing.push(cred);
  const payload: CredentialsFile = {
    version: 1,
    sessions: existing,
  };
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return filePath;
}

export function maskSecret(secret: string): string {
  if (secret.length <= 10) return '***';
  return `${secret.slice(0, 7)}...${secret.slice(-4)}`;
}
