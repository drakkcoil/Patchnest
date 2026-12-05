import assert from 'node:assert/strict';
import test from 'node:test';
import { backupDevices, renderBackupModal, renderConfigBackups, suggestBackupDriver } from '../config-backups.js';

const esc = (value) => String(value ?? '');
const svg = () => '';
const pageHeader = (_kicker, title) => `<h1>${title}</h1>`;
const agents = [{ id: 'agent-east', name: 'East collector', siteId: 'east', version: '0.6.0' }];
const sites = [{ id: 'east', name: 'East' }];

test('switch OS suggestion does not mistake an Aruba CX or Cisco Nexus for a supported CLI adapter', () => {
  assert.equal(suggestBackupDriver({ vendor: 'Aruba', model: 'CX 6300' }), '');
  assert.equal(suggestBackupDriver({ vendor: 'Aruba', model: '2930F' }), 'aruba_aoss');
  assert.equal(suggestBackupDriver({ vendor: 'Cisco', model: 'Catalyst 9300' }), 'cisco_ios');
  assert.equal(suggestBackupDriver({ vendor: 'Cisco', model: 'Nexus 9300' }), '');
});

test('backup device list joins observed switches and configured targets by agent and IP', () => {
  const result = backupDevices({
    switches: [{ agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', systemName: 'CORE-1' }],
    targets: [{ id: 'target-1', agentId: 'agent-east', ip: '10.1.2.4', driver: 'aruba_aoss' }],
  }, agents);
  assert.equal(result.length, 1);
  assert.equal(result[0].systemName, 'CORE-1');
  assert.equal(result[0].target.id, 'target-1');
});

test('unassigned targets stay visible with their site and saved history after agent removal', () => {
  const result = backupDevices({ switches: [], targets: [{ id: 'saved-target', agentId: null,
    siteId: 'east', ip: '10.1.2.4', snapshotCount: 3 }] }, agents);
  assert.equal(result[0].key, 'unassigned:saved-target');
  assert.equal(result[0].siteId, 'east');
  assert.equal(result[0].target.snapshotCount, 3);
});

test('replacement agent discovery joins the unassigned target without splitting history', () => {
  const result = backupDevices({
    switches: [{ agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', systemName: 'CORE-1' }],
    targets: [{ id: 'saved-target', agentId: null, siteId: 'east', ip: '10.1.2.4',
      snapshotCount: 3 }],
  }, agents);
  assert.equal(result.length, 1);
  assert.equal(result[0].key, 'unassigned:saved-target');
  assert.equal(result[0].agentId, null);
  assert.equal(result[0].systemName, 'CORE-1');
  assert.equal(result[0].target.snapshotCount, 3);
});

test('unassigned target settings let an owner choose a replacement agent at the same site', () => {
  const html = renderBackupModal({ modal: { kind: 'backup-target', key: 'unassigned:saved-target' },
    backup: { profiles: [{ id: 'p1', siteId: 'east', name: 'Switch account', username: 'backup' }],
      targets: [{ id: 'saved-target', agentId: null, siteId: 'east', ip: '10.1.2.4',
        profileId: 'p1', driver: 'aruba_aoss', enabled: true }] },
    agents, sites, siteId: 'east', esc, svg });
  assert.match(html, /name="agentId"/);
  assert.match(html, /value="agent-east"/);
  assert.match(html, /Only agents at East/);
});

test('backup page explains changed SSH keys and does not mark their state as a normal success', () => {
  const html = renderConfigBackups({
    backup: { profiles: [{ id: 'profile-1', siteId: 'east', name: 'Switch account' }],
      switches: [{ agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', systemName: 'CORE-1' }],
      targets: [{ id: 'target-1', agentId: 'agent-east', ip: '10.1.2.4', driver: 'aruba_aoss',
        profileId: 'profile-1', enabled: true, status: 'pending_host_key',
        hostKeySha256: 'SHA256:old', candidateHostKeySha256: 'SHA256:new',
        lastSuccessAt: '2026-12-04T12:00:00Z' }], snapshots: {}, previews: {},
      selectedKey: 'agent-east:10.1.2.4', tab: 'devices', filter: 'all' },
    agents, sites, siteId: 'east', esc, svg, dateAgo: () => '1 day ago', pageHeader,
  });
  assert.match(html, /SSH host key changed/);
  assert.match(html, /Trust replacement/);
  assert.match(html, /Verify host key/);
  assert.match(html, /Previously trusted: SHA256:old/);
});

test('older site agents show an update requirement before backup actions', () => {
  const html = renderConfigBackups({
    backup: { profiles: [], switches: [{ agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4' }],
      targets: [], snapshots: {}, previews: {}, selectedKey: 'agent-east:10.1.2.4', tab: 'devices' },
    agents: [{ ...agents[0], version: '0.5.16' }], sites, siteId: 'east', esc, svg,
    dateAgo: () => '1 day ago', pageHeader,
  });
  assert.match(html, /Update this site agent to v0\.6\.0/);
});
