import assert from 'node:assert/strict';
import test from 'node:test';
import { filterCableLinks, renderCableMap } from '../cable-map.js';

const devices = [
  { id: 'core', name: 'Core switch', ip: '10.1.2.4', type: 'switch' },
  ...Array.from({ length: 24 }, (_, index) => ({
    id: `node-${index + 1}`,
    name: `Node ${index + 1}`,
    ip: `10.1.2.${index + 10}`,
    type: 'server',
  })),
];
const cables = devices.slice(1).map((device, index) => ({
  id: `c${index + 1}`,
  label: `Uplink ${index + 1}`,
  fromDeviceId: 'core',
  fromPort: `Gi1/0/${index + 1}`,
  toDeviceId: device.id,
  toPort: 'eth0',
  type: 'Ethernet',
}));

test('dense cable maps focus one selected path while retaining a searchable index', () => {
  const html = renderCableMap({ devices, cables, selectedCableId: 'c1', search: 'node 17' });
  assert.match(html, /One route in focus/);
  assert.match(html, /23 other connections are available/);
  assert.equal((html.match(/class="cable-map-node /g) || []).length, 2);
  assert.equal((html.match(/class="cable-map-wire is-selected"/g) || []).length, 1);
  assert.match(html, /1 of 24 links/);
  assert.match(html, /data-id="c17"/);
  assert.doesNotMatch(html, /data-id="c16"/);
  assert.match(html, /SELECTED CONNECTION<\/p><h3>Uplink 17/);
  assert.match(html, /id="cable-map-search"/);
});

test('connection search matches either device, address, port, and label', () => {
  assert.deepEqual(filterCableLinks(cables, devices, '10.1.2.26').map((link) => link.id), ['c17']);
  assert.deepEqual(filterCableLinks(cables, devices, 'Gi1/0/17').map((link) => link.id), ['c17']);
  assert.deepEqual(filterCableLinks(cables, devices, 'Uplink 4').map((link) => link.id), ['c4']);
  assert.deepEqual(filterCableLinks(cables, devices, 'no such device'), []);
});

test('small maps still show all documented routes', () => {
  const html = renderCableMap({ devices: devices.slice(0, 3), cables: cables.slice(0, 2) });
  assert.doesNotMatch(html, /One route in focus/);
  assert.equal((html.match(/class="cable-map-wire /g) || []).length, 2);
});
