import type { PatchnestDatabase } from './db.js';

const stamp = '2026-01-01T00:00:00.000Z';
const racks = [
  ['demo-rack-core', 'Core Rack', 'Demo Lab', 'B1', 'Server room', 42, 6000, 'Primary network and compute rack'],
  ['demo-rack-edge', 'Edge Rack', 'Demo Lab', '1', 'Network closet', 24, 3000, 'Access switching and edge equipment'],
] as const;
const devices = [
  ['demo-device-fw', 'Fortinet FortiGate 100F', 'fw-01', '10.20.0.1', '00:09:0f:aa:01:01', 'Fortinet', 'FortiGate 100F', 'firewall', 'demo-rack-core', 40, 1, 68],
  ['demo-device-core', 'Cisco Catalyst 9300', 'core-sw-01', '10.20.0.2', '00:1b:54:aa:01:02', 'Cisco', 'Catalyst 9300', 'switch', 'demo-rack-core', 37, 1, 310],
  ['demo-device-virt', 'Dell PowerEdge R750', 'hv-01', '10.20.0.20', 'b8:ca:3a:aa:01:03', 'Dell', 'PowerEdge R750', 'server', 'demo-rack-core', 32, 2, 740],
  ['demo-device-virt2', 'Dell PowerEdge R750', 'hv-02', '10.20.0.21', 'b8:ca:3a:aa:01:04', 'Dell', 'PowerEdge R750', 'server', 'demo-rack-core', 29, 2, 710],
  ['demo-device-nas', 'Synology RS3621RPxs', 'nas-01', '10.20.0.30', '00:11:32:aa:01:05', 'Synology', 'RS3621RPxs', 'storage', 'demo-rack-core', 24, 2, 380],
  ['demo-device-ups', 'APC Smart-UPS 3000', 'ups-01', '10.20.0.50', '00:c0:b7:aa:01:06', 'APC', 'Smart-UPS 3000', 'power', 'demo-rack-core', 3, 2, 60],
  ['demo-device-edge', 'Ubiquiti UniFi Pro 48', 'edge-sw-01', '10.20.0.3', '74:ac:b9:aa:01:07', 'Ubiquiti', 'UniFi Pro 48', 'switch', 'demo-rack-edge', 21, 1, 220],
  ['demo-device-pdu', 'APC Rack PDU', 'pdu-01', '10.20.0.51', '00:c0:b7:aa:01:08', 'APC', 'AP8853', 'power', 'demo-rack-edge', 18, 1, 15],
  ['demo-device-backup', 'Dell PowerEdge R350', 'backup-01', '10.20.0.31', 'b8:ca:3a:aa:01:09', 'Dell', 'PowerEdge R350', 'server', 'demo-rack-edge', 14, 1, 280],
] as const;
const cables = [
  ['demo-cable-1', 'demo-device-fw', 'port1', 'demo-device-core', 'Gi1/0/1', 'WAN handoff', 'ethernet', '#50b8c7'],
  ['demo-cable-2', 'demo-device-core', 'Gi1/0/2', 'demo-device-virt', 'NIC1', 'Compute uplink 1', 'ethernet', '#60a5fa'],
  ['demo-cable-3', 'demo-device-core', 'Gi1/0/3', 'demo-device-virt2', 'NIC1', 'Compute uplink 2', 'ethernet', '#60a5fa'],
  ['demo-cable-4', 'demo-device-core', 'Gi1/0/4', 'demo-device-nas', 'LAN1', 'Storage uplink', 'ethernet', '#a78bfa'],
  ['demo-cable-5', 'demo-device-core', 'Gi1/0/48', 'demo-device-edge', 'SFP+1', 'Edge trunk', 'fiber', '#f59e0b'],
  ['demo-cable-6', 'demo-device-edge', 'Gi1/0/24', 'demo-device-backup', 'NIC1', 'Backup network', 'ethernet', '#60a5fa'],
] as const;
const vlans = [
  ['demo-vlan-10', 10, 'Management', '10.20.0.0/24', '10.20.0.1'],
  ['demo-vlan-20', 20, 'Servers', '10.20.20.0/24', '10.20.20.1'],
  ['demo-vlan-30', 30, 'Storage', '10.20.30.0/24', '10.20.30.1'],
  ['demo-vlan-40', 40, 'Guest', '10.20.40.0/24', '10.20.40.1'],
] as const;

export function seedDemo(db: PatchnestDatabase): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const rack = db.prepare(`INSERT OR IGNORE INTO racks
      (id,name,site,floor,room,height_u,power_capacity_watts,notes,source,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,'demo',?,?)`);
    for (const row of racks) rack.run(...row, stamp, stamp);
    const device = db.prepare(`INSERT OR IGNORE INTO devices
      (id,name,hostname,ip,mac,vendor,model,type,status,rack_id,rack_unit,rack_height_u,power_draw_watts,
       ports_json,services_json,source,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,'online',?,?,?,?,?,?,'demo',?,?)`);
    for (const [id, name, hostname, ip, mac, vendor, model, type, rackId, unit, height, watts] of devices) {
      device.run(id, name, hostname, ip, mac, vendor, model, type, rackId, unit, height, watts, '[22,443]', '["ssh","https"]', stamp, stamp);
    }
    const cable = db.prepare(`INSERT OR IGNORE INTO cables
      (id,from_device_id,from_port,to_device_id,to_port,label,type,color,source,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,'demo',?,?)`);
    for (const row of cables) cable.run(...row, stamp, stamp);
    const vlan = db.prepare(`INSERT OR IGNORE INTO vlans
      (id,number,name,subnet,gateway,site,source,created_at,updated_at)
      VALUES (?,?,?,?,?,'Demo Lab','demo',?,?)`);
    for (const row of vlans) vlan.run(...row, stamp, stamp);
    db.prepare("UPDATE devices SET vlan_id = 'demo-vlan-10' WHERE source = 'demo' AND vlan_id IS NULL").run();
    db.prepare(`INSERT OR IGNORE INTO service_logs
      (id,device_id,title,details,performed_at,next_due_at,source,created_at)
      VALUES ('demo-log-1','demo-device-fw','Firmware review','Reviewed security patches and backed up config',
      '2026-01-14T12:00:00.000Z','2026-04-14T12:00:00.000Z','demo',?)`).run(stamp);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function clearDemo(db: PatchnestDatabase): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['service_logs', 'cables', 'devices', 'vlans', 'racks']) {
      db.prepare(`DELETE FROM ${table} WHERE source = 'demo'`).run();
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
