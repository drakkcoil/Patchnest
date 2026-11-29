import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export type PatchnestDatabase = DatabaseSync;
export const defaultDatabasePath = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../data/patchnest.sqlite');

export function openDatabase(path = process.env.PATCHNEST_DB_PATH ?? defaultDatabasePath): PatchnestDatabase {
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS racks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      site TEXT NOT NULL DEFAULT '',
      floor TEXT NOT NULL DEFAULT '',
      room TEXT NOT NULL DEFAULT '',
      height_u INTEGER NOT NULL DEFAULT 42 CHECK (height_u BETWEEN 1 AND 64),
      power_capacity_watts INTEGER NOT NULL DEFAULT 0 CHECK (power_capacity_watts >= 0),
      notes TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'demo')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      hostname TEXT NOT NULL,
      platform TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '',
      architecture TEXT NOT NULL DEFAULT '',
      install_type TEXT NOT NULL DEFAULT '',
      configured_networks_json TEXT NOT NULL DEFAULT '[]',
      scan_interval TEXT NOT NULL DEFAULT '',
      update_check_interval TEXT NOT NULL DEFAULT '',
      update_enabled INTEGER NOT NULL DEFAULT 0,
      update_state TEXT NOT NULL DEFAULT 'idle',
      update_error TEXT NOT NULL DEFAULT '',
      update_status_at TEXT,
      last_update_at TEXT,
      auto_update INTEGER NOT NULL DEFAULT 0,
      desired_version TEXT NOT NULL DEFAULT '',
      desired_version_at TEXT,
      token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT
    );
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      hostname TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      mac TEXT NOT NULL DEFAULT '',
      vendor TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      serial TEXT NOT NULL DEFAULT '',
      os TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'other',
      status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('online', 'offline', 'unknown')),
      rack_id TEXT REFERENCES racks(id) ON DELETE SET NULL,
      vlan_id TEXT REFERENCES vlans(id) ON DELETE SET NULL,
      rack_unit INTEGER,
      rack_height_u INTEGER NOT NULL DEFAULT 1 CHECK (rack_height_u BETWEEN 1 AND 64),
      power_draw_watts INTEGER NOT NULL DEFAULT 0 CHECK (power_draw_watts >= 0),
      ports_json TEXT NOT NULL DEFAULT '[]',
      services_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'agent', 'demo')),
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      observed_ip TEXT NOT NULL DEFAULT '',
      observed_mac TEXT NOT NULL DEFAULT '',
      observed_hostname TEXT NOT NULL DEFAULT '',
      observed_os TEXT NOT NULL DEFAULT '',
      first_seen_at TEXT,
      last_seen_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_devices_mac ON devices(mac);
    CREATE INDEX IF NOT EXISTS idx_devices_agent_ip ON devices(agent_id, ip);
    CREATE INDEX IF NOT EXISTS idx_devices_rack ON devices(rack_id);
    CREATE TABLE IF NOT EXISTS cables (
      id TEXT PRIMARY KEY,
      from_device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      from_port TEXT NOT NULL,
      to_device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      to_port TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'ethernet',
      color TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'demo')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vlans (
      id TEXT PRIMARY KEY,
      number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 4094),
      name TEXT NOT NULL,
      subnet TEXT NOT NULL DEFAULT '',
      gateway TEXT NOT NULL DEFAULT '',
      site TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'demo')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(site, number)
    );
    CREATE TABLE IF NOT EXISTS service_logs (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      performed_at TEXT NOT NULL,
      next_due_at TEXT,
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'demo')),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      observed_at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      host_count INTEGER NOT NULL,
      switch_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_received ON agent_runs(agent_id, received_at DESC);
    CREATE TABLE IF NOT EXISTS agent_configs (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 1,
      ciphertext TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS switch_snapshots (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      ip TEXT NOT NULL,
      system_name TEXT NOT NULL DEFAULT '',
      system_description TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      warnings_json TEXT NOT NULL DEFAULT '[]',
      interfaces_json TEXT NOT NULL DEFAULT '[]',
      neighbors_json TEXT NOT NULL DEFAULT '[]',
      fdb_json TEXT NOT NULL DEFAULT '[]',
      observed_at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, ip)
    );
    CREATE INDEX IF NOT EXISTS idx_switch_snapshots_received ON switch_snapshots(received_at DESC);
    CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('local', 'entra', 'ldap')),
      subject TEXT NOT NULL,
      username TEXT NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT,
      passkey_user_handle TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT,
      UNIQUE(provider, subject)
    );
    CREATE TABLE IF NOT EXISTS local_credentials (
      user_id TEXT PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
      username_fold TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      totp_secret_ciphertext TEXT,
      totp_last_step INTEGER NOT NULL DEFAULT -1
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      auth_method TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS auth_flows (
      id_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      user_id TEXT REFERENCES auth_users(id) ON DELETE CASCADE,
      session_id_hash TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_flows_expiry ON auth_flows(expires_at);
    CREATE TABLE IF NOT EXISTS auth_recovery_codes (
      user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      PRIMARY KEY(user_id, code_hash)
    );
    CREATE TABLE IF NOT EXISTS auth_passkeys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports_json TEXT NOT NULL DEFAULT '[]',
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auth_passkeys_user ON auth_passkeys(user_id);
  `);
  const rackColumns = db.prepare('PRAGMA table_info(racks)').all() as Array<{ name: string }>;
  const agentColumns = db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
  for (const [name, definition] of [
    ['architecture', "TEXT NOT NULL DEFAULT ''"],
    ['install_type', "TEXT NOT NULL DEFAULT ''"],
    ['configured_networks_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['scan_interval', "TEXT NOT NULL DEFAULT ''"],
    ['update_check_interval', "TEXT NOT NULL DEFAULT ''"],
    ['update_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['update_state', "TEXT NOT NULL DEFAULT 'idle'"],
    ['update_error', "TEXT NOT NULL DEFAULT ''"],
    ['update_status_at', 'TEXT'],
    ['last_update_at', 'TEXT'],
    ['auto_update', 'INTEGER NOT NULL DEFAULT 0'],
    ['desired_version', "TEXT NOT NULL DEFAULT ''"],
    ['desired_version_at', 'TEXT'],
  ] as const) {
    if (!agentColumns.some((column) => column.name === name)) db.exec(`ALTER TABLE agents ADD COLUMN ${name} ${definition}`);
  }
  if (!rackColumns.some((column) => column.name === 'floor')) {
    db.exec("ALTER TABLE racks ADD COLUMN floor TEXT NOT NULL DEFAULT ''");
  }
  const deviceColumns = db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string }>;
  if (!deviceColumns.some((column) => column.name === 'vlan_id')) {
    db.exec('ALTER TABLE devices ADD COLUMN vlan_id TEXT REFERENCES vlans(id) ON DELETE SET NULL');
  }
  for (const column of ['observed_ip', 'observed_mac', 'observed_hostname', 'observed_os']) {
    if (!deviceColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE devices ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
  }
  const runColumns = db.prepare('PRAGMA table_info(agent_runs)').all() as Array<{ name: string }>;
  if (!runColumns.some((column) => column.name === 'switch_count')) {
    db.exec('ALTER TABLE agent_runs ADD COLUMN switch_count INTEGER NOT NULL DEFAULT 0');
  }
  return db;
}
