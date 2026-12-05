import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export type PatchnestDatabase = DatabaseSync;
export const DEFAULT_TENANT_ID = '00000000-0000-0000-0000-000000000001';
export const DEFAULT_SITE_ID = '00000000-0000-0000-0000-000000000002';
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
      applied_config_revision INTEGER,
      total_authorized_hosts INTEGER,
      max_hosts INTEGER,
      device_freshness_ms INTEGER NOT NULL DEFAULT 1800000,
      device_freshness_capped INTEGER NOT NULL DEFAULT 0,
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
      name_override TEXT,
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
      rack_item INTEGER NOT NULL DEFAULT 0 CHECK (rack_item IN (0, 1)),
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
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'demo', 'agent')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cable_suppressions (
      tenant_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      device_a_id TEXT NOT NULL,
      port_a TEXT NOT NULL,
      device_b_id TEXT NOT NULL,
      port_b TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, site_id, device_a_id, port_a, device_b_id, port_b)
    );
    CREATE TABLE IF NOT EXISTS topology_positions (
      tenant_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      x INTEGER NOT NULL,
      y INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, scope, device_id)
    );
    CREATE INDEX IF NOT EXISTS idx_topology_positions_device ON topology_positions(device_id);
    CREATE TABLE IF NOT EXISTS device_addresses (
      device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      ip TEXT NOT NULL,
      mac TEXT NOT NULL DEFAULT '',
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (device_id, ip)
    );
    CREATE INDEX IF NOT EXISTS idx_device_addresses_ip ON device_addresses(ip);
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
    CREATE TABLE IF NOT EXISTS agent_events (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      category TEXT NOT NULL CHECK (category IN ('agent', 'configuration', 'discovery', 'switch', 'update')),
      code TEXT NOT NULL,
      message TEXT NOT NULL,
      target_ip TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_events_agent_received ON agent_events(agent_id, received_at DESC);
    CREATE TABLE IF NOT EXISTS agent_configs (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 1,
      ciphertext TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS config_backup_profiles (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      username TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22 CHECK (port BETWEEN 1 AND 65535),
      auth_type TEXT NOT NULL CHECK (auth_type IN ('password', 'privateKey')),
      credential_ciphertext TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (tenant_id, site_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_config_backup_profiles_site ON config_backup_profiles(tenant_id, site_id);
    CREATE TABLE IF NOT EXISTS config_backup_targets (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      ip TEXT NOT NULL,
      driver TEXT NOT NULL,
      profile_id TEXT NOT NULL REFERENCES config_backup_profiles(id) ON DELETE RESTRICT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      interval_minutes INTEGER NOT NULL DEFAULT 1440 CHECK (interval_minutes BETWEEN 60 AND 10080),
      host_key_sha256 TEXT NOT NULL DEFAULT '',
      candidate_host_key_sha256 TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'not_started',
      last_error_code TEXT NOT NULL DEFAULT '',
      last_error_message TEXT NOT NULL DEFAULT '',
      last_attempt_at TEXT,
      last_success_at TEXT,
      last_changed_at TEXT,
      next_due_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (agent_id, ip)
    );
    CREATE INDEX IF NOT EXISTS idx_config_backup_targets_due ON config_backup_targets(agent_id, enabled, next_due_at);
    CREATE TABLE IF NOT EXISTS config_backup_jobs (
      id TEXT PRIMARY KEY,
      target_id TEXT NOT NULL REFERENCES config_backup_targets(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'success', 'failed')),
      manual INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      leased_at TEXT,
      lease_until TEXT,
      completed_at TEXT,
      error_code TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_config_backup_jobs_agent_state ON config_backup_jobs(agent_id, state, created_at);
    CREATE TABLE IF NOT EXISTS config_backup_snapshots (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES config_backup_targets(id) ON DELETE CASCADE,
      job_id TEXT REFERENCES config_backup_jobs(id) ON DELETE SET NULL,
      content_ciphertext TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      captured_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_config_backup_snapshots_target ON config_backup_snapshots(target_id, captured_at DESC);
    CREATE TABLE IF NOT EXISTS config_backup_audit (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      actor_user_id TEXT REFERENCES auth_users(id) ON DELETE SET NULL,
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      target_id TEXT,
      action TEXT NOT NULL,
      at TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_config_backup_audit_tenant_at ON config_backup_audit(tenant_id, at DESC);
    CREATE TABLE IF NOT EXISTS switch_snapshots (
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      ip TEXT NOT NULL,
      system_name TEXT NOT NULL DEFAULT '',
      system_description TEXT NOT NULL DEFAULT '',
      identity_json TEXT NOT NULL DEFAULT '{}',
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
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sites (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      code TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      enrollment_key_hash TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, name)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sites_code ON sites(tenant_id, code) WHERE code <> '';
    CREATE TABLE IF NOT EXISTS tenant_memberships (
      user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
      created_at TEXT NOT NULL,
      PRIMARY KEY(user_id, tenant_id)
    );
    CREATE TABLE IF NOT EXISTS tenant_invites (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_by TEXT REFERENCES auth_users(id) ON DELETE SET NULL,
      created_by TEXT REFERENCES auth_users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tenant_invites_tenant ON tenant_invites(tenant_id, expires_at);
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const rackColumns = db.prepare('PRAGMA table_info(racks)').all() as Array<{ name: string }>;
  const agentColumns = db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
  for (const [name, definition] of [
    ['architecture', "TEXT NOT NULL DEFAULT ''"],
    ['install_type', "TEXT NOT NULL DEFAULT ''"],
    ['configured_networks_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['scan_interval', "TEXT NOT NULL DEFAULT ''"],
    ['applied_config_revision', 'INTEGER'],
    ['total_authorized_hosts', 'INTEGER'],
    ['max_hosts', 'INTEGER'],
    ['device_freshness_ms', 'INTEGER NOT NULL DEFAULT 1800000'],
    ['device_freshness_capped', 'INTEGER NOT NULL DEFAULT 0'],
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
  if (!deviceColumns.some((column) => column.name === 'name_override')) {
    db.exec('ALTER TABLE devices ADD COLUMN name_override TEXT');
  }
  if (!deviceColumns.some((column) => column.name === 'vlan_id')) {
    db.exec('ALTER TABLE devices ADD COLUMN vlan_id TEXT REFERENCES vlans(id) ON DELETE SET NULL');
  }
  for (const column of ['observed_ip', 'observed_mac', 'observed_hostname', 'observed_os']) {
    if (!deviceColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE devices ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
  }
  if (!deviceColumns.some((column) => column.name === 'rack_item')) {
    db.exec('ALTER TABLE devices ADD COLUMN rack_item INTEGER NOT NULL DEFAULT 0 CHECK (rack_item IN (0, 1))');
    // Items placed from the rack equipment catalog before the flag existed.
    db.exec(`UPDATE devices SET rack_item = 1 WHERE source IN ('manual', 'demo') AND ip = '' AND mac = ''
      AND agent_id IS NULL AND first_seen_at IS NULL AND (LOWER(type) IN ('cable manager', 'brush panel', 'blanking panel',
        'rack shelf', 'patch panel', 'rackmount pdu', 'fan panel', 'rack drawer', 'rack accessory')
        OR (LOWER(type) = 'ups' AND name = 'Rackmount UPS') OR (LOWER(type) = 'kvm console' AND name = 'Rack KVM console'))`);
  }
  const runColumns = db.prepare('PRAGMA table_info(agent_runs)').all() as Array<{ name: string }>;
  if (!runColumns.some((column) => column.name === 'switch_count')) {
    db.exec('ALTER TABLE agent_runs ADD COLUMN switch_count INTEGER NOT NULL DEFAULT 0');
  }
  const switchColumns = db.prepare('PRAGMA table_info(switch_snapshots)').all() as Array<{ name: string }>;
  if (!switchColumns.some((column) => column.name === 'identity_json')) {
    db.exec("ALTER TABLE switch_snapshots ADD COLUMN identity_json TEXT NOT NULL DEFAULT '{}'");
  }
  const tenancyMigrated = db.prepare("SELECT 1 FROM schema_migrations WHERE name = 'tenancy-v1'").get();
  if (!tenancyMigrated) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const timestamp = new Date().toISOString();
      db.prepare('INSERT OR IGNORE INTO tenants (id,slug,name,created_at) VALUES (?,?,?,?)')
        .run(DEFAULT_TENANT_ID, 'default', 'Primary workspace', timestamp);
      db.prepare(`INSERT OR IGNORE INTO sites
        (id,tenant_id,name,code,location,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
        .run(DEFAULT_SITE_ID, DEFAULT_TENANT_ID, 'Main site', 'main', '', timestamp, timestamp);
      for (const table of ['racks', 'devices', 'cables', 'vlans', 'service_logs', 'agents']) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === 'tenant_id')) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '${DEFAULT_TENANT_ID}'`);
        }
        if (!columns.some((column) => column.name === 'site_id')) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN site_id TEXT NOT NULL DEFAULT '${DEFAULT_SITE_ID}'`);
        }
      }
      const userColumns = db.prepare('PRAGMA table_info(auth_users)').all() as Array<{ name: string }>;
      if (!userColumns.some((column) => column.name === 'is_platform_admin')) {
        db.exec('ALTER TABLE auth_users ADD COLUMN is_platform_admin INTEGER NOT NULL DEFAULT 0');
      }
      const legacySiteNames = db.prepare(`SELECT DISTINCT TRIM(site) AS name FROM racks WHERE TRIM(site) <> ''
        UNION SELECT DISTINCT TRIM(site) AS name FROM vlans WHERE TRIM(site) <> ''`).all() as Array<{ name: string }>;
      if (legacySiteNames.some(({ name }) => name.toLowerCase() === 'main site')) {
        const names = new Set(legacySiteNames.map(({ name }) => name.toLowerCase()));
        let defaultName = 'Main site (unassigned)';
        let suffix = 2;
        while (names.has(defaultName.toLowerCase())) defaultName = `Main site (unassigned ${suffix++})`;
        db.prepare('UPDATE sites SET name = ? WHERE id = ?').run(defaultName, DEFAULT_SITE_ID);
      }
      for (const { name } of legacySiteNames) {
        let site = db.prepare('SELECT id FROM sites WHERE tenant_id = ? AND name = ? COLLATE NOCASE')
          .get(DEFAULT_TENANT_ID, name) as { id: string } | undefined;
        if (!site) {
          const siteId = randomUUID();
          db.prepare(`INSERT INTO sites
            (id,tenant_id,name,code,location,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
            .run(siteId, DEFAULT_TENANT_ID, name, '', '', timestamp, timestamp);
          site = { id: siteId };
        }
        db.prepare('UPDATE racks SET site_id = ? WHERE TRIM(site) = ?').run(site.id, name);
        db.prepare('UPDATE vlans SET site_id = ? WHERE TRIM(site) = ?').run(site.id, name);
      }
      db.exec(`
        UPDATE devices SET site_id = COALESCE(
          (SELECT r.site_id FROM racks r WHERE r.id = devices.rack_id),
          (SELECT a.site_id FROM agents a WHERE a.id = devices.agent_id),
          (SELECT v.site_id FROM vlans v WHERE v.id = devices.vlan_id), site_id);
        UPDATE cables SET site_id = COALESCE(
          (SELECT d.site_id FROM devices d WHERE d.id = cables.from_device_id), site_id);
        UPDATE service_logs SET site_id = COALESCE(
          (SELECT d.site_id FROM devices d WHERE d.id = service_logs.device_id), site_id);
      `);
      const firstLocal = db.prepare(`SELECT u.id FROM auth_users u
        JOIN local_credentials c ON c.user_id = u.id ORDER BY u.created_at LIMIT 1`).get() as { id: string } | undefined;
      if (firstLocal) db.prepare('UPDATE auth_users SET is_platform_admin = 1 WHERE id = ?').run(firstLocal.id);
      db.prepare(`INSERT OR IGNORE INTO tenant_memberships (user_id,tenant_id,role,created_at)
        SELECT id, ?, 'owner', ? FROM auth_users`).run(DEFAULT_TENANT_ID, timestamp);
      db.prepare('INSERT INTO schema_migrations (name,applied_at) VALUES (?,?)').run('tenancy-v1', timestamp);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      db.close();
      throw error;
    }
  }
  const cableDefinition = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cables'").get() as { sql?: string } | undefined;
  if (!String(cableDefinition?.sql || '').includes("'agent'")) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_sites_no_delete_with_data;
        CREATE TABLE cables_agent_source (
          id TEXT PRIMARY KEY,
          from_device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
          from_port TEXT NOT NULL,
          to_device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
          to_port TEXT NOT NULL,
          label TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL DEFAULT 'ethernet',
          color TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'demo', 'agent')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          tenant_id TEXT NOT NULL DEFAULT '${DEFAULT_TENANT_ID}',
          site_id TEXT NOT NULL DEFAULT '${DEFAULT_SITE_ID}'
        );
        INSERT INTO cables_agent_source (
          id, from_device_id, from_port, to_device_id, to_port, label, type, color, notes,
          source, created_at, updated_at, tenant_id, site_id)
        SELECT id, from_device_id, from_port, to_device_id, to_port, label, type, color, notes,
          source, created_at, updated_at, tenant_id, site_id FROM cables;
        DROP TABLE cables;
        ALTER TABLE cables_agent_source RENAME TO cables;
      `);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      db.close();
      throw error;
    }
  }
  for (const table of ['racks', 'devices', 'cables', 'vlans', 'service_logs', 'agents']) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_tenant_site ON ${table}(tenant_id, site_id)`);
    for (const action of ['INSERT', 'UPDATE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS trg_${table}_${action.toLowerCase()}_site
        BEFORE ${action} ON ${table}
        WHEN NOT EXISTS (SELECT 1 FROM sites WHERE id = NEW.site_id AND tenant_id = NEW.tenant_id)
        BEGIN SELECT RAISE(ABORT, 'site does not belong to tenant'); END`);
    }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sites_name_nocase ON sites(tenant_id, name COLLATE NOCASE)');
  for (const action of ['INSERT', 'UPDATE']) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_devices_${action.toLowerCase()}_references
      BEFORE ${action} ON devices
      WHEN (NEW.rack_id IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM racks WHERE id = NEW.rack_id AND tenant_id = NEW.tenant_id AND site_id = NEW.site_id))
        OR (NEW.vlan_id IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM vlans WHERE id = NEW.vlan_id AND tenant_id = NEW.tenant_id))
        OR (NEW.agent_id IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM agents WHERE id = NEW.agent_id AND tenant_id = NEW.tenant_id AND site_id = NEW.site_id))
      BEGIN SELECT RAISE(ABORT, 'device reference crosses a site or tenant'); END;
      CREATE TRIGGER IF NOT EXISTS trg_cables_${action.toLowerCase()}_references
      BEFORE ${action} ON cables
      WHEN NOT EXISTS (SELECT 1 FROM devices WHERE id = NEW.from_device_id
          AND tenant_id = NEW.tenant_id AND site_id = NEW.site_id)
        OR NOT EXISTS (SELECT 1 FROM devices WHERE id = NEW.to_device_id
          AND tenant_id = NEW.tenant_id AND site_id = NEW.site_id)
      BEGIN SELECT RAISE(ABORT, 'cable endpoint crosses a site or tenant'); END;
      CREATE TRIGGER IF NOT EXISTS trg_service_logs_${action.toLowerCase()}_references
      BEFORE ${action} ON service_logs
      WHEN NOT EXISTS (SELECT 1 FROM devices WHERE id = NEW.device_id
          AND tenant_id = NEW.tenant_id AND site_id = NEW.site_id)
      BEGIN SELECT RAISE(ABORT, 'service log device crosses a site or tenant'); END;
    `);
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_sites_no_tenant_move BEFORE UPDATE OF tenant_id ON sites
    WHEN OLD.tenant_id <> NEW.tenant_id
    BEGIN SELECT RAISE(ABORT, 'site cannot move between tenants'); END;
    CREATE TRIGGER IF NOT EXISTS trg_sites_no_delete_with_data BEFORE DELETE ON sites
    WHEN EXISTS (SELECT 1 FROM racks WHERE site_id = OLD.id)
      OR EXISTS (SELECT 1 FROM devices WHERE site_id = OLD.id)
      OR EXISTS (SELECT 1 FROM cables WHERE site_id = OLD.id)
      OR EXISTS (SELECT 1 FROM vlans WHERE site_id = OLD.id)
      OR EXISTS (SELECT 1 FROM service_logs WHERE site_id = OLD.id)
      OR EXISTS (SELECT 1 FROM agents WHERE site_id = OLD.id)
    BEGIN SELECT RAISE(ABORT, 'site contains inventory or agents'); END;
  `);
  return db;
}
