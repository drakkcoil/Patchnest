import assert from 'node:assert/strict';
import test from 'node:test';
import { backupBulkCandidates, backupDevices, backupKeyReview, renderBackupModal,
  renderConfigBackups, suggestBackupDriver } from '../config-backups.js';

const esc = (value) => String(value ?? '');
const svg = () => '';
const pageHeader = (_kicker, title) => `<h1>${title}</h1>`;
const agents = [{ id: 'agent-east', name: 'East collector', siteId: 'east', version: '0.6.0' }];
const sites = [{ id: 'east', name: 'East' }];

test('switch OS suggestion selects Aruba AOS-CX without mistaking AOS-S or Cisco Nexus', () => {
  assert.equal(suggestBackupDriver({ vendor: 'Aruba', model: 'CX 6300' }), 'aruba_aoscx');
  assert.equal(suggestBackupDriver({ vendor: 'Aruba', model: '6300M' }), 'aruba_aoscx');
  assert.equal(suggestBackupDriver({ vendor: 'Aruba', model: '5420' }), 'aruba_aoscx');
  assert.equal(suggestBackupDriver({ vendor: 'Aruba', model: '10000' }), 'aruba_aoscx');
  assert.equal(suggestBackupDriver({ vendor: 'Aruba', model: '2930F' }), 'aruba_aoss');
  assert.equal(suggestBackupDriver({ vendor: 'Cisco', model: 'Catalyst 9300' }), 'cisco_ios');
  assert.equal(suggestBackupDriver({ vendor: 'Cisco', model: 'Nexus 9300' }), '');
});

test('Comware 7 is suggested from firmware evidence or the JG933A model and requires a capable agent', () => {
  assert.equal(suggestBackupDriver({ systemDescription: 'HPE Comware Platform Software, Software Version 7.1.045, Release 3113P05' }), 'hpe_comware7');
  assert.equal(suggestBackupDriver({ model: 'JG933A' }), 'hpe_comware7');
  assert.equal(suggestBackupDriver({ vendor: 'HPE', model: '5120', systemDescription: 'Comware Software, Version 5.20' }), '');
  assert.equal(suggestBackupDriver({ vendor: 'HPE', model: '5130' }), '');

  const backup = {
    profiles: [{ id: 'profile-east', siteId: 'east', name: 'Switch account', username: 'ops' }],
    switches: [{ agentId: 'agent-east', siteId: 'east', ip: '192.0.2.10', model: 'JG933A', systemName: 'Lab switch' }],
    targets: [], selectedKey: 'agent-east:192.0.2.10',
  };
  const renderOptions = (version) => ({ backup, agents: [{ ...agents[0], version }], sites, siteId: 'east',
    esc, svg, dateAgo: () => 'Just now', pageHeader });
  const setup = renderBackupModal({ ...renderOptions('0.6.4'), modal: { kind: 'backup-target', key: backup.selectedKey } });
  assert.match(setup, /value="hpe_comware7" selected>HPE Comware 7 · display current-configuration/);
  const oldAgent = renderConfigBackups(renderOptions('0.6.3'));
  assert.match(oldAgent, /Suggested platform <strong>HPE Comware 7/);
  assert.match(oldAgent, /Update this site agent to v0\.6\.4/);

  const bulk = (version) => renderBackupModal({ ...renderOptions(version), modal: { kind: 'backup-bulk-targets', agentId: 'agent-east' } });
  assert.match(bulk('0.6.3'), /value="hpe_comware7" selected disabled/);
  assert.match(bulk('0.6.4'), /value="hpe_comware7" selected\s*>/);
});

test('AOS-CX needs the newer agent and backup failures identify the capture stage', () => {
  const backup = { profiles: [{ id: 'profile-1', siteId: 'east', name: 'Aruba AOS-S' }],
    switches: [{ agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', vendor: 'Aruba',
      model: 'CX 6300', systemName: 'CORE-CX' }], targets: [], snapshots: {}, previews: {},
    selectedKey: 'agent-east:10.1.2.4', tab: 'devices', filter: 'all' };
  const suggested = renderConfigBackups({ backup, agents, sites, siteId: 'east', esc, svg,
    dateAgo: () => '1 day ago', pageHeader });
  assert.match(suggested, /Suggested platform <strong>Aruba AOS-CX<\/strong>/);
  assert.match(suggested, /Update this site agent to v0\.6\.1/);
  const setup = renderBackupModal({ modal: { kind: 'backup-target', key: 'agent-east:10.1.2.4' },
    backup, agents, sites, siteId: 'east', esc, svg });
  assert.match(setup, /Aruba AOS-CX needs agent v0\.6\.1 or later/);
  assert.match(setup, /selected agent reports v0\.6\.0/);
  assert.match(setup, /Switch operating system above controls the CLI commands/);
  assert.match(setup, /id="backup-target-cx-access-hint"[^>]*>For AOS-CX, use an SSH account authorized for show running-config/);
  assert.match(setup, /no page command may require manager or admin access/);
  const failed = renderConfigBackups({ backup: { ...backup, targets: [{ id: 'target-cx',
    agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', driver: 'aruba_aoscx',
    profileId: 'profile-1', enabled: true, status: 'failed', lastErrorCode: 'config_prompt_timeout',
    lastErrorMessage: 'The agent did not receive a final CLI prompt.' }] },
    agents: [{ ...agents[0], version: '0.6.1' }], sites, siteId: 'east', esc, svg,
    dateAgo: () => '1 day ago', pageHeader });
  assert.match(failed, /Backup failed during configuration read/);
  assert.match(failed, /final CLI prompt/);
  assert.match(failed, /Credentials only; OS set separately/);
  assert.match(failed, /Aruba AOS-CX/);
  assert.doesNotMatch(failed, /Update this site agent to v0\.6\.1/);
});

test('saved AOS-S paging errors offer an agent update only until the site agent is updated', () => {
  const backup = { targets: [{ id: 'target-aoss', agentId: 'agent-east', siteId: 'east',
    ip: '10.1.2.4', driver: 'aruba_aoss', enabled: true, status: 'failed',
    lastErrorCode: 'paging_prompt_timeout', lastErrorMessage: 'The switch did not return a CLI prompt.' }],
    selectedKey: 'agent-east:10.1.2.4', tab: 'devices', filter: 'all' };
  const render = (version) => renderConfigBackups({ backup, agents: [{ ...agents[0], version }],
    sites, siteId: 'east', esc, svg, dateAgo: () => '1 day ago', pageHeader });
  const oldAgent = render('0.6.2');
  assert.match(oldAgent, /Backup failed during paging setup/);
  assert.match(oldAgent, /Update the site agent to v0\.6\.3 or later/);
  assert.match(oldAgent, /data-page="agents">Open Agents/);
  const updatedAgent = render('0.6.3');
  assert.match(updatedAgent, /Retry with the updated site agent/);
  assert.doesNotMatch(updatedAgent, /data-page="agents">Open Agents/);
});

test('Comware login diagnostics identify the switch CLI stage and offer a targeted update', () => {
  const target = { id: 'target-comware', agentId: 'agent-east', siteId: 'east',
    ip: '192.0.2.10', driver: 'hpe_comware7', enabled: true, status: 'failed', hostKeySha256: 'SHA256:pinned' };
  const render = (version, lastErrorCode, lastErrorMessage) => renderConfigBackups({
    backup: { targets: [{ ...target, lastErrorCode, lastErrorMessage }], selectedKey: 'agent-east:192.0.2.10' },
    agents: [{ ...agents[0], version }], sites, siteId: 'east', esc, svg, dateAgo: () => 'Just now', pageHeader,
  });
  const oldAgent = render('0.6.4', 'login_prompt_timeout', 'The switch did not present a recognizable CLI prompt.');
  assert.match(oldAgent, /Backup failed during switch CLI login/);
  assert.match(oldAgent, /Update the site agent to v0\.6\.5 or later for improved Comware login compatibility/);
  assert.match(oldAgent, /data-page="agents">Open Agents/);
  assert.match(oldAgent, /data-action="backup-run" data-id="target-comware">Back up now/);
  const confirmation = render('0.6.5', 'login_confirmation_required', 'The switch requires interactive confirmation.');
  assert.match(confirmation, /Backup failed during switch CLI login/);
  assert.match(confirmation, /The switch requires interactive confirmation/);
  assert.doesNotMatch(confirmation, /improved Comware login compatibility/);
});

test('backup page animates active configuration reads and distinguishes queueing and SSH probes', () => {
  const target = { id: 'target-aoss', agentId: 'agent-east', siteId: 'east',
    ip: '10.1.2.4', driver: 'aruba_aoss', enabled: true, hostKeySha256: 'SHA256:pinned' };
  const snapshot = { id: 'saved-snapshot', capturedAt: '2026-12-05T18:39:10Z', byteSize: 5000, changed: true };
  const render = (changes, requestingTargetIds, filter = 'all') => renderConfigBackups({
    backup: { targets: [{ ...target, ...changes }], snapshots: { [target.id]: [snapshot] },
      requestingTargetIds, filter, selectedKey: 'agent-east:10.1.2.4' },
    agents, sites, siteId: 'east', esc, svg, dateAgo: () => 'Just now', pageHeader,
  });

  const queued = render({ status: 'queued' });
  assert.match(queued, /backup-status--blue"[^>]*><i aria-hidden="true"><\/i>Queued/);
  assert.match(queued, /data-action="backup-run"[^>]*disabled>Waiting for agent/);
  assert.doesNotMatch(queued, /backup-status--collecting/);

  const collecting = render({ status: 'running' });
  assert.equal(collecting.match(/backup-status--collecting/g)?.length, 2);
  assert.match(collecting, /data-action="backup-run"[^>]*disabled>Collecting…/);
  assert.match(collecting, /Last success<\/span><strong>Just now/);
  assert.match(collecting, /1 saved version/);
  assert.match(render({ status: 'running' }, undefined, 'attention'), /data-action="backup-run"[^>]*disabled>Collecting…/);

  const checking = render({ status: 'running', hostKeySha256: '' });
  assert.match(checking, /Checking SSH key/);
  assert.doesNotMatch(checking, /backup-status--collecting/);

  const finished = render({ status: 'healthy', lastSuccessAt: snapshot.capturedAt });
  assert.match(finished, /backup-status--green"[^>]*><i aria-hidden="true"><\/i>Backed up/);
  assert.match(finished, /data-action="backup-run" data-id="target-aoss">Back up now/);
  assert.doesNotMatch(finished, /backup-status--collecting/);

  const requesting = render({ status: 'healthy' }, new Set([target.id]));
  assert.match(requesting, /data-action="backup-run"[^>]*disabled>Queuing…/);
  assert.doesNotMatch(requesting, /backup-status--collecting/);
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
  assert.match(html, /id="backup-target-cx-access-hint" hidden/);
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

test('bulk setup lists only unconfigured switches on the selected agent and flags old AOS-CX agents', () => {
  const scopeAgents = [{ ...agents[0], version: '0.6.0' },
    { id: 'agent-west', name: 'West collector', siteId: 'west', version: '0.6.1' }];
  const backup = { profiles: [{ id: 'profile-east', siteId: 'east', name: 'Switch account', username: 'ops' }],
    switches: [
      { agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', vendor: 'Aruba', model: '2930F', systemName: 'AOS-S' },
      { agentId: 'agent-east', siteId: 'east', ip: '10.1.2.5', vendor: 'Aruba', model: 'CX 6300', systemName: 'AOS-CX' },
      { agentId: 'agent-east', siteId: 'east', ip: '10.1.2.6', vendor: 'Unknown', systemName: 'Manual OS' },
      { agentId: 'agent-west', siteId: 'west', ip: '10.2.2.4', vendor: 'Aruba', model: '2930F' },
    ],
    targets: [{ id: 'configured', agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', driver: 'aruba_aoss' }],
  };
  assert.deepEqual(backupBulkCandidates(backup, scopeAgents, 'agent-east').map((item) => item.ip),
    ['10.1.2.5', '10.1.2.6']);
  const html = renderBackupModal({ modal: { kind: 'backup-bulk-targets', agentId: 'agent-east' },
    backup, agents: scopeAgents, sites: [...sites, { id: 'west', name: 'West' }], siteId: 'east', esc, svg });
  assert.match(html, /Set up discovered switches/);
  assert.match(html, /10\.1\.2\.5/);
  assert.match(html, /10\.1\.2\.6/);
  assert.doesNotMatch(html, /data-bulk-row="agent-east:10\.1\.2\.4"/);
  assert.doesNotMatch(html, /10\.2\.2\.4/);
  assert.match(html, /AOS-CX needs agent v0\.6\.1/);
  assert.match(html, /data-bulk-row="agent-east:10\.1\.2\.5"[^>]*>\s*<label[^>]*><input[^>]*disabled/);
  assert.match(html, /Choose this switch's OS/);
});

test('bulk fingerprint review shows exact first-seen keys and separates changed identities', () => {
  const backup = { profiles: [], switches: [
    { agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', systemName: 'CORE-NEW' },
    { agentId: 'agent-east', siteId: 'east', ip: '10.1.2.5', systemName: 'CORE-CHANGED' },
    { agentId: 'agent-east', siteId: 'east', ip: '10.1.2.6', systemName: 'WAITING' },
    { agentId: 'agent-east', siteId: 'east', ip: '10.1.2.7', systemName: 'FAILED' },
    { agentId: 'agent-east', siteId: 'east', ip: '10.1.2.8', systemName: 'NOT CONFIGURED' },
  ], targets: [
    { id: 'new', agentId: 'agent-east', siteId: 'east', ip: '10.1.2.4', enabled: true, status: 'pending_host_key',
      candidateHostKeySha256: 'SHA256:first', hostKeySha256: '', lastErrorCode: 'host_key_untrusted' },
    { id: 'changed', agentId: 'agent-east', siteId: 'east', ip: '10.1.2.5', enabled: true, status: 'pending_host_key',
      candidateHostKeySha256: 'SHA256:replacement', hostKeySha256: 'SHA256:old', lastErrorCode: 'host_key_changed' },
    { id: 'waiting', agentId: 'agent-east', siteId: 'east', ip: '10.1.2.6', enabled: true },
    { id: 'failed', agentId: 'agent-east', siteId: 'east', ip: '10.1.2.7', enabled: true,
      lastErrorCode: 'connection_failed' },
  ], snapshots: {}, previews: {}, selectedKey: 'agent-east:10.1.2.4', tab: 'devices' };
  const review = backupKeyReview(backup, agents, 'east');
  assert.deepEqual(review.firstSeen.map((item) => item.ip), ['10.1.2.4']);
  assert.deepEqual(review.changed.map((item) => item.ip), ['10.1.2.5']);
  assert.equal(review.waiting, 1);
  assert.equal(review.failed, 1);
  const html = renderBackupModal({ modal: { kind: 'backup-key-review' }, backup,
    agents, sites, siteId: 'east', esc, svg });
  assert.match(html, /data-fingerprint="SHA256:first"/);
  assert.match(html, /East collector · 10\.1\.2\.4/);
  assert.match(html, /Previously trusted<\/small><code>SHA256:old<\/code>/);
  assert.match(html, /Now reported<\/small><code>SHA256:replacement<\/code>/);
  assert.match(html, /Review individually/);
  assert.doesNotMatch(html, /data-fingerprint="SHA256:replacement"/);
  assert.match(html, /1 awaiting check/);
  assert.match(html, /1 failed/);
  const page = renderConfigBackups({ backup, agents, sites, siteId: 'east', esc, svg,
    dateAgo: () => 'now', pageHeader: (_kicker, _title, _intro, actions) => actions });
  assert.match(page, /Set up multiple/);
  assert.match(page, /2 SSH identities ready for review/);
  assert.match(page, /Review fingerprints/);
});
