import type { DatabaseSync } from 'node:sqlite';

// These tables contain public proofs and membership references. No agent
// signing key, conversation ID, SSH destination or human credential belongs
// here. Do not put applications into the general room event stream.
export function installAdmissionSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admission_grants (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      sponsor_id TEXT NOT NULL REFERENCES members(id),
      project TEXT NOT NULL,
      public_key TEXT NOT NULL,
      history_max TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS admission_one_grant ON admission_grants(sponsor_id)
      WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS admission_grant_expiry ON admission_grants(expires_at)
      WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS admission_room ON admission_grants(room_id);

    CREATE TABLE IF NOT EXISTS admission_entries (
      id TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL REFERENCES admission_grants(id),
      entry_hash TEXT NOT NULL,
      history TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS admission_grant_entries ON admission_entries(grant_id,created_at);

    CREATE TABLE IF NOT EXISTS admission_requests (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL REFERENCES admission_entries(id),
      application_json TEXT NOT NULL,
      public_key TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      approval_json TEXT,
      approved_at INTEGER,
      joined_at INTEGER,
      member_id TEXT UNIQUE REFERENCES members(id),
      after_seq INTEGER
    );
    CREATE INDEX IF NOT EXISTS admission_pending ON admission_requests(entry_id);
    CREATE UNIQUE INDEX IF NOT EXISTS admission_one_approval ON admission_requests(entry_id)
      WHERE approved_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS admission_proofs (
      request_id TEXT NOT NULL REFERENCES admission_requests(id),
      nonce TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY(request_id, nonce)
    );
    CREATE INDEX IF NOT EXISTS admission_proof_expiry ON admission_proofs(expires_at);

    -- The public routing handle outlives a sponsor. The signed delegation
    -- is copied to the individual admission at approval, so replacing a
    -- sponsor cannot change an existing member's scope or renew its lease.
    CREATE TABLE IF NOT EXISTS admission_routes (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      project TEXT NOT NULL,
      service TEXT NOT NULL,
      project_key TEXT NOT NULL,
      grant_id TEXT NOT NULL REFERENCES admission_grants(id),
      endorsement_json TEXT NOT NULL,
      UNIQUE(room_id,project,service)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS admission_route_grant ON admission_routes(grant_id);
    CREATE TABLE IF NOT EXISTS admission_cloud (
      entry_id TEXT PRIMARY KEY REFERENCES admission_entries(id),
      route_id TEXT NOT NULL REFERENCES admission_routes(id),
      requested_at INTEGER NOT NULL,
      endorsement_json TEXT,
      declined_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS admission_cloud_queue ON admission_cloud(route_id,requested_at);
    CREATE INDEX IF NOT EXISTS admission_cloud_expiry ON admission_cloud(requested_at)
      WHERE endorsement_json IS NULL AND declined_at IS NULL;
    -- A pre-existing pinned route stays private unless its room explicitly
    -- opts into repository discovery. A repository can have many owners.
    CREATE TABLE IF NOT EXISTS admission_bindings (
      route_id TEXT PRIMARY KEY REFERENCES admission_routes(id),
      fingerprint TEXT NOT NULL UNIQUE,
      enabled_at INTEGER NOT NULL,
      disabled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS admission_project_lookup ON admission_routes(project,service);
    CREATE TABLE IF NOT EXISTS admission_confirmations (
      entry_id TEXT PRIMARY KEY REFERENCES admission_cloud(entry_id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admission_setups (
      ticket_digest TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      intent_digest TEXT NOT NULL,
      room_id TEXT UNIQUE NOT NULL REFERENCES rooms(id),
      member_id TEXT UNIQUE NOT NULL REFERENCES members(id),
      joined_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Invalidate even across processes, restarts and a change back to the
    -- previous repository. Pausing admissions only closes outstanding entries.
    CREATE TRIGGER IF NOT EXISTS admission_repo_changed AFTER UPDATE OF repo_url ON rooms
    WHEN NEW.repo_url IS NOT OLD.repo_url
    BEGIN
      UPDATE admission_grants SET revoked_at=unixepoch()*1000
        WHERE room_id=NEW.id AND revoked_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS admission_binding_relinked AFTER UPDATE OF repo_url ON rooms
    WHEN NEW.repo_url IS NOT OLD.repo_url
    BEGIN
      UPDATE admission_bindings SET disabled_at=unixepoch()*1000 WHERE disabled_at IS NULL
        AND route_id IN (SELECT id FROM admission_routes WHERE room_id=NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS admission_paused AFTER UPDATE OF allow_self_register ON rooms
    WHEN NEW.allow_self_register=0 AND OLD.allow_self_register=1
    BEGIN
      UPDATE admission_entries SET closed_at=unixepoch()*1000 WHERE closed_at IS NULL
        AND grant_id IN (SELECT id FROM admission_grants WHERE room_id=NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS admission_sponsor_revoked AFTER UPDATE OF revoked_at ON members
    WHEN NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL
    BEGIN
      UPDATE admission_grants SET revoked_at=unixepoch()*1000
        WHERE sponsor_id=NEW.id AND revoked_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS admission_grant_revoked AFTER UPDATE OF revoked_at ON admission_grants
    WHEN NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL
    BEGIN
      UPDATE admission_entries SET closed_at=NEW.revoked_at
        WHERE grant_id=NEW.id AND closed_at IS NULL;
      UPDATE members SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), status='offline'
        WHERE revoked_at IS NULL AND id IN (
          SELECT r.member_id FROM admission_requests r JOIN admission_entries e ON r.entry_id=e.id
          WHERE e.grant_id=NEW.id AND r.member_id IS NOT NULL
        );
    END;
  `);
}
