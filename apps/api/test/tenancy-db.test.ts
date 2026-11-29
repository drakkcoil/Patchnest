import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SITE_ID, DEFAULT_TENANT_ID, openDatabase } from '../dist/db.js';

test('database rejects cross-tenant site and inventory references', () => {
  const db = openDatabase(':memory:');
  try {
    const timestamp = new Date().toISOString();
    const tenantId = '11111111-1111-1111-1111-111111111111';
    const siteId = '22222222-2222-2222-2222-222222222222';
    db.prepare('INSERT INTO tenants (id,slug,name,created_at) VALUES (?,?,?,?)')
      .run(tenantId, 'customer-one', 'Customer One', timestamp);
    db.prepare(`INSERT INTO sites (id,tenant_id,name,created_at,updated_at) VALUES (?,?,?,?,?)`)
      .run(siteId, tenantId, 'Main site', timestamp, timestamp);
    assert.throws(() => db.prepare(`INSERT INTO racks
      (id,name,tenant_id,site_id,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run('bad-rack', 'Cross tenant', tenantId, DEFAULT_SITE_ID, timestamp, timestamp),
    /site does not belong to tenant/);

    db.prepare(`INSERT INTO racks (id,name,tenant_id,site_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?)`).run('rack-a', 'Rack A', DEFAULT_TENANT_ID, DEFAULT_SITE_ID, timestamp, timestamp);
    db.prepare(`INSERT INTO racks (id,name,tenant_id,site_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?)`).run('rack-b', 'Rack B', tenantId, siteId, timestamp, timestamp);
    assert.throws(() => db.prepare(`INSERT INTO devices
      (id,name,rack_id,tenant_id,site_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run('bad-device', 'Cross rack', 'rack-a', tenantId, siteId, timestamp, timestamp),
    /device reference crosses a site or tenant/);

    db.prepare(`INSERT INTO devices (id,name,rack_id,tenant_id,site_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run('device-a', 'Device A', 'rack-a', DEFAULT_TENANT_ID, DEFAULT_SITE_ID, timestamp, timestamp);
    db.prepare(`INSERT INTO devices (id,name,rack_id,tenant_id,site_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run('device-b', 'Device B', 'rack-b', tenantId, siteId, timestamp, timestamp);
    assert.throws(() => db.prepare(`INSERT INTO cables
      (id,from_device_id,from_port,to_device_id,to_port,tenant_id,site_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run('bad-cable', 'device-a', 'eth0', 'device-b', 'eth0', DEFAULT_TENANT_ID, DEFAULT_SITE_ID, timestamp, timestamp),
    /cable endpoint crosses a site or tenant/);
  } finally {
    db.close();
  }
});
