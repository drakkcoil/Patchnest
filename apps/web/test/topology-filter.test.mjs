import assert from 'node:assert/strict';
import test from 'node:test';
import { addressInScope, configuredTopologyScopes, filterTopologyData } from '../topology-filter.js';

test('configured subnet choices include network plans and agent ranges without collapsing sites', () => {
  const scopes = configuredTopologyScopes({
    vlans: [{ siteId: 'east', subnet: '10.1.0.0/24' }, { siteId: 'west', subnet: '10.1.0.0/24' }],
    agents: [{ siteId: 'east', networks: ['10.1.0.0/24', '10.1.2.10-10.1.2.20'] }],
  });
  assert.equal(scopes.length, 3);
  assert.equal(scopes.filter((scope) => scope.scope === '10.1.0.0/24').length, 2);
  assert.ok(scopes.some((scope) => scope.siteId === 'east' && scope.scope === '10.1.2.10-10.1.2.20'));
});

test('subnet matching handles CIDRs, inclusive ranges, and individual addresses', () => {
  assert.equal(addressInScope('10.1.3.254', '10.1.2.0/23'), true);
  assert.equal(addressInScope('10.1.4.1', '10.1.2.0/23'), false);
  assert.equal(addressInScope('10.1.2.10', '10.1.2.10-10.1.2.20'), true);
  assert.equal(addressInScope('10.1.2.20', '10.1.2.10-10.1.2.20'), true);
  assert.equal(addressInScope('10.1.2.21', '10.1.2.10-10.1.2.20'), false);
  assert.equal(addressInScope('10.1.2.20', '10.1.2.20'), true);
  assert.equal(addressInScope('10.1.2.20', '10.1.2.20/33'), false);
});

test('combined filters retain only matching devices and cables with two visible ends', () => {
  const devices = [
    { id: 'core-east', type: 'switch', siteId: 'east', vlanId: 'v10e', ip: '10.1.2.4' },
    { id: 'edge-east', type: 'switch', siteId: 'east', vlanId: 'v10e', ip: '10.1.1.4', otherAddresses: ['10.1.2.19'] },
    { id: 'server-east', type: 'server', siteId: 'east', vlanId: 'v10e', ip: '10.1.2.8' },
    { id: 'core-west', type: 'switch', siteId: 'west', vlanId: 'v10w', ip: '10.1.2.4' },
  ];
  const cables = [
    { id: 'matching', fromDeviceId: 'core-east', toDeviceId: 'edge-east' },
    { id: 'hidden-type', fromDeviceId: 'core-east', toDeviceId: 'server-east' },
    { id: 'hidden-site', fromDeviceId: 'core-east', toDeviceId: 'core-west' },
  ];
  const scopes = configuredTopologyScopes({ agents: [{ siteId: 'east', networks: ['10.1.2.1-10.1.2.20'] }] });
  const result = filterTopologyData({ devices, cables, scopes,
    filters: { type: 'switch', subnet: scopes[0].key, vlan: 'v10e' } });
  assert.deepEqual(result.devices.map((device) => device.id), ['core-east', 'edge-east']);
  assert.deepEqual(result.cables.map((cable) => cable.id), ['matching']);
  assert.equal(result.active, true);
});

test('VLAN filter finds unassigned discoveries by site subnet without overriding explicit assignments', () => {
  const vlans = [{ id: 'management-east', siteId: 'east', subnet: '10.1.0.0/24' }];
  const devices = [
    { id: 'discovered', siteId: 'east', ip: '10.1.0.8' },
    { id: 'secondary', siteId: 'east', ip: '10.2.0.8', otherAddresses: ['10.1.0.9'] },
    { id: 'assigned-elsewhere', siteId: 'east', vlanId: 'services-east', ip: '10.1.0.10' },
    { id: 'other-site', siteId: 'west', ip: '10.1.0.11' },
    { id: 'assigned-no-ip', siteId: 'east', vlanId: 'management-east' },
  ];
  const result = filterTopologyData({ devices, vlans, filters: { vlan: 'management-east' } });
  assert.deepEqual(result.devices.map((device) => device.id), ['discovered', 'secondary', 'assigned-no-ip']);
});
