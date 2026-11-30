// Device health heatmap: one tile per monitored device, grouped and shaded by
// status and by how recently discovery saw it.

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

export const HEALTH_GROUPS = [
  ['network', 'Network'],
  ['site', 'Site'],
  ['type', 'Type'],
  ['rack', 'Rack'],
];
const STATUSES = ['online', 'offline', 'unknown'];
const STATUS_LABEL = { online: 'Online', offline: 'Offline', unknown: 'Not reporting' };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const FRESHNESS_BUCKETS = [
  ['Under 15 min', 15 * MINUTE],
  ['15–60 min', HOUR],
  ['1–24 hours', DAY],
  ['1–7 days', 7 * DAY],
  ['Over 7 days', Infinity],
];

export const healthStatus = (device) => (STATUSES.includes(device?.status) ? device.status : 'unknown');
const nameOf = (device) => device?.name || device?.hostname || device?.ip || 'Unnamed device';

function ipv4Number(value) {
  const octets = String(value || '').trim().split('.');
  if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet) || Number(octet) > 255)) return null;
  return octets.reduce((total, octet) => total * 256 + Number(octet), 0);
}

function subnetOf(cidr) {
  const [network, prefixText] = String(cidr || '').trim().split('/');
  const prefix = prefixText === undefined ? 32 : /^\d{1,2}$/.test(prefixText) ? Number(prefixText) : NaN;
  const base = ipv4Number(network);
  return base === null || !(prefix >= 0 && prefix <= 32) ? null : { base, prefix };
}

function inSubnet(address, subnet) {
  const size = 2 ** (32 - subnet.prefix);
  return Math.floor(address / size) === Math.floor(subnet.base / size);
}

export function seenAgo(device, now) {
  const seen = Date.parse(device?.lastSeenAt || '');
  return Number.isFinite(seen) ? Math.max(0, now - seen) : null;
}

// Brightness of an online tile: 4 is seen in the last 20 minutes, 1 is stale.
export function freshnessLevel(device, now) {
  const age = seenAgo(device, now);
  if (age === null) return 2;
  if (age < 20 * MINUTE) return 4;
  if (age < HOUR) return 3;
  if (age < 6 * HOUR) return 2;
  return 1;
}

// An assigned VLAN wins; otherwise the most specific documented VLAN at the
// device's own site that contains its address.
function vlanFor(device, vlans) {
  const assigned = device.vlanId && vlans.find((vlan) => vlan.id === device.vlanId);
  if (assigned) return assigned;
  const address = ipv4Number(device.ip);
  if (address === null) return null;
  let best = null;
  for (const vlan of vlans) {
    if (vlan.siteId && device.siteId && vlan.siteId !== device.siteId) continue;
    const subnet = vlan.subnet;
    if (!subnet || !inSubnet(address, subnet)) continue;
    if (!best || subnet.prefix > best.subnet.prefix) best = vlan;
  }
  return best;
}

function capitalize(value) {
  const text = String(value || '').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

function groupKey(device, groupBy, vlans) {
  if (groupBy === 'site') {
    return device.siteName ? { key: `site:${device.siteId || device.siteName}`, label: device.siteName, order: [0, device.siteName.toLowerCase()] }
      : { key: 'site:none', label: 'No site', order: [1, ''] };
  }
  if (groupBy === 'type') {
    const type = capitalize(device.type) || 'Device';
    return { key: `type:${type.toLowerCase()}`, label: type, order: [0, type.toLowerCase()] };
  }
  if (groupBy === 'rack') {
    return device.rackName ? { key: `rack:${device.rackId}`, label: device.rackName, meta: device.siteName || '', order: [0, device.rackName.toLowerCase()] }
      : { key: 'rack:none', label: 'Not in a rack', order: [1, ''] };
  }
  const vlan = vlanFor(device, vlans);
  if (vlan) {
    return { key: `vlan:${vlan.id}`, label: `VLAN ${vlan.number} · ${vlan.name || 'Unnamed'}`,
      meta: [vlan.cidr, vlan.siteName].filter(Boolean).join(' · '), order: [0, Number(vlan.number) || 0, vlan.cidr] };
  }
  const address = ipv4Number(device.ip);
  if (address !== null) {
    const network = String(device.ip).trim().split('.').slice(0, 3).join('.');
    return { key: `subnet:${network}`, label: `${network}.0/24`, meta: 'Not in a documented VLAN',
      order: [1, Math.floor(address / 256)] };
  }
  return { key: 'subnet:none', label: 'No IP address', order: [2, 0] };
}

function compareOrder(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index] ?? '';
    const b = right[index] ?? '';
    if (a === b) continue;
    return typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
  }
  return 0;
}

function compareDevices(left, right) {
  const a = ipv4Number(left.ip);
  const b = ipv4Number(right.ip);
  if (a !== null && b !== null && a !== b) return a - b;
  if ((a === null) !== (b === null)) return a === null ? 1 : -1;
  return nameOf(left).localeCompare(nameOf(right));
}

function countStatuses(devices) {
  const counts = { online: 0, offline: 0, unknown: 0 };
  for (const device of devices) counts[healthStatus(device)]++;
  return counts;
}

export function buildHealthModel({ devices = [], vlans = [], groupBy = 'network', now = Date.now(), isRackEquipment = () => false } = {}) {
  const monitored = devices.filter((device) => !isRackEquipment(device));
  const parsedVlans = vlans.map((vlan) => ({ ...vlan, cidr: vlan.subnet, subnet: subnetOf(vlan.subnet) }));
  const groups = new Map();
  for (const device of monitored) {
    const group = groupKey(device, groupBy, parsedVlans);
    if (!groups.has(group.key)) groups.set(group.key, { ...group, devices: [] });
    groups.get(group.key).devices.push(device);
  }
  const ordered = [...groups.values()].sort((a, b) => compareOrder(a.order, b.order));
  for (const group of ordered) {
    group.devices.sort(compareDevices);
    group.counts = countStatuses(group.devices);
  }
  const counts = countStatuses(monitored);
  const score = monitored.length ? Math.round((counts.online / monitored.length) * 100) : null;
  const freshness = FRESHNESS_BUCKETS.map(([label]) => ({ label, count: 0 }));
  let neverSeen = 0;
  for (const device of monitored) {
    const age = seenAgo(device, now);
    if (age === null) { neverSeen++; continue; }
    freshness[FRESHNESS_BUCKETS.findIndex(([, limit]) => age < limit)].count++;
  }
  freshness.push({ label: 'Never seen', count: neverSeen, never: true });
  const attention = monitored.filter((device) => healthStatus(device) !== 'online')
    .sort((a, b) => (seenAgo(a, now) ?? Infinity) - (seenAgo(b, now) ?? Infinity) || compareDevices(a, b));
  return { monitored, excluded: devices.length - monitored.length, groups: ordered, counts, score, freshness, attention };
}

export function healthGrade(score) {
  if (score === null) return { key: 'empty', label: 'No data' };
  if (score >= 95) return { key: 'healthy', label: 'Healthy' };
  if (score >= 80) return { key: 'degraded', label: 'Degraded' };
  return { key: 'risk', label: 'At risk' };
}

function percent(part, total) {
  return total ? (part / total) * 100 : 0;
}

function distributionBar(counts, total, className = '') {
  return `<span class="health-bar ${className}" aria-hidden="true">${STATUSES.map((status) => counts[status]
    ? `<i class="${status}" style="width:${percent(counts[status], total).toFixed(2)}%"></i>` : '').join('')}</span>`;
}

function gauge(score, grade, escape) {
  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  const filled = score === null ? 0 : (score / 100) * circumference;
  return `<div class="health-gauge ${grade.key}"><svg viewBox="0 0 132 132" role="img" aria-label="${escape(score === null ? 'No monitored devices' : `${score}% of monitored devices online`)}"><defs><linearGradient id="health-gauge-stroke" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" style="stop-color:var(--gauge-from)"/><stop offset="100%" style="stop-color:var(--gauge-to)"/></linearGradient></defs><circle class="track" cx="66" cy="66" r="${radius}"/><circle class="value" cx="66" cy="66" r="${radius}" stroke-dasharray="${filled.toFixed(2)} ${circumference.toFixed(2)}"/></svg><div class="health-gauge-label"><strong>${score === null ? '—' : score}<small>${score === null ? '' : '%'}</small></strong><span>online</span></div></div>`;
}

function tile(device, now, filter, escape, relativeDate) {
  const status = healthStatus(device);
  const level = status === 'online' ? freshnessLevel(device, now) : 0;
  const name = nameOf(device);
  const seen = relativeDate(device.lastSeenAt);
  const meta = [capitalize(device.type), device.siteName].filter(Boolean).join(' · ');
  const dim = filter !== 'all' && filter !== status;
  return `<button type="button" class="heat-tile ${status}${level ? ` level-${level}` : ''}${dim ? ' dim' : ''}" data-device="${escape(device.id)}" data-heat-tile data-name="${escape(name)}" data-ip="${escape(device.ip || 'No IP address')}" data-status="${status}" data-status-label="${escape(STATUS_LABEL[status])}" data-seen="${escape(seen)}" data-meta="${escape(meta)}" aria-label="${escape(`${name}, ${device.ip || 'no IP address'}, ${STATUS_LABEL[status]}, last seen ${seen}`)}"${dim ? ' tabindex="-1"' : ''}></button>`;
}

function groupMarkup(group, now, filter, escape, relativeDate) {
  const total = group.devices.length;
  const score = Math.round(percent(group.counts.online, total));
  const matches = filter === 'all' ? total : group.counts[filter];
  const issues = group.counts.offline + group.counts.unknown;
  return `<section class="heat-group${matches ? '' : ' dim'}"><header class="heat-group-head"><div class="heat-group-title"><strong>${escape(group.label)}</strong><span>${escape([group.meta, `${total.toLocaleString()} device${total === 1 ? '' : 's'}`].filter(Boolean).join(' · '))}</span></div><div class="heat-group-health">${issues ? `<span class="heat-group-issues">${issues.toLocaleString()} need${issues === 1 ? 's' : ''} attention</span>` : ''}${distributionBar(group.counts, total, 'compact')}<b class="${score >= 95 ? 'healthy' : score >= 80 ? 'degraded' : 'risk'}">${score}%</b></div></header><div class="heat-grid">${group.devices.map((device) => tile(device, now, filter, escape, relativeDate)).join('')}</div></section>`;
}

export function renderHealthMap({ devices = [], vlans = [], agents = [], groupBy = 'network', statusFilter = 'all', now = Date.now(),
  refreshedAt = null, refreshing = false, autoRefresh = true, esc, svg, dateAgo, isRackEquipment } = {}) {
  const escape = typeof esc === 'function' ? esc : escapeHtml;
  const icon = typeof svg === 'function' ? svg : () => '';
  const relativeDate = typeof dateAgo === 'function' ? dateAgo : (value) => String(value || 'Never');
  const group = HEALTH_GROUPS.some(([id]) => id === groupBy) ? groupBy : 'network';
  const filter = statusFilter === 'all' || STATUSES.includes(statusFilter) ? statusFilter : 'all';
  const model = buildHealthModel({ devices, vlans, groupBy: group, now, isRackEquipment });
  const { counts, monitored, score } = model;
  const total = monitored.length;
  const grade = healthGrade(score);
  const responding = total ? `${counts.online.toLocaleString()} of ${total.toLocaleString()} monitored devices are responding.` : 'No monitored devices yet.';
  const verdict = !total ? 'Connect an agent or add devices to see their health here.'
    : counts.offline + counts.unknown === 0 ? 'Every monitored device answered its most recent scan.'
      : `${counts.offline ? `${counts.offline.toLocaleString()} offline` : ''}${counts.offline && counts.unknown ? ' and ' : ''}${counts.unknown ? `${counts.unknown.toLocaleString()} not reporting` : ''}.`;
  const refreshed = refreshing ? 'Refreshing…' : refreshedAt ? `Updated ${relativeDate(new Date(refreshedAt).toISOString()).toLowerCase()}` : 'Live';
  const card = (status, title, detail) => `<button type="button" class="health-stat ${status}${counts[status] ? '' : ' zero'}${filter === status ? ' active' : ''}" data-action="health-filter" data-value="${filter === status ? 'all' : status}" aria-pressed="${filter === status}"><span class="health-stat-top"><i></i>${title}</span><strong>${counts[status].toLocaleString()}</strong><small>${detail}</small><span class="health-stat-share">${Math.round(percent(counts[status], total))}% of devices</span></button>`;
  const hero = `<section class="health-hero ${grade.key}"><div class="health-hero-glow" aria-hidden="true"></div><div class="health-hero-score">${gauge(score, grade, escape)}<div class="health-hero-copy"><span class="health-grade ${grade.key}"><i></i>${grade.label}</span><h2>${escape(responding)}</h2><p>${escape(verdict)}</p>${autoRefresh ? `<span class="health-live${refreshing ? ' busy' : ''}"><i></i>${escape(refreshed)} · refreshes every minute</span>` : ''}</div></div><div class="health-stats">${card('online', 'Online', 'Answered within their scan window')}${card('offline', 'Offline', 'Missed their expected scans')}${card('unknown', 'Not reporting', 'Agent silent or status not tracked')}</div></section>`;
  if (!total) {
    return `${hero}<section class="panel health-empty"><span>${icon('activity', 30)}</span><h3>Nothing to monitor yet</h3><p>Install an agent at a site, or add devices manually, and their health will appear on this map.</p><button class="btn primary" data-action="show-install">${icon('download')}Download agent</button></section>`;
  }
  const filters = [['all', 'All', total], ...STATUSES.map((status) => [status, STATUS_LABEL[status], counts[status]])];
  const controls = `<div class="heat-controls"><div class="heat-segment" role="group" aria-label="Group devices by">${HEALTH_GROUPS.map(([id, label]) => `<button type="button" class="${group === id ? 'active' : ''}" data-action="health-group" data-value="${id}" aria-pressed="${group === id}">${label}</button>`).join('')}</div><div class="heat-chips" role="group" aria-label="Highlight status">${filters.map(([id, label, count]) => `<button type="button" class="heat-chip ${id}${filter === id ? ' active' : ''}" data-action="health-filter" data-value="${id}" aria-pressed="${filter === id}">${id === 'all' ? '' : '<i></i>'}${label}<span>${count.toLocaleString()}</span></button>`).join('')}</div></div>`;
  const legend = `<div class="heat-legend"><span class="heat-legend-item"><span class="heat-scale">${[1, 2, 3, 4].map((level) => `<i class="heat-tile online level-${level}"></i>`).join('')}</span>Online, brighter when seen more recently</span><span class="heat-legend-item"><i class="heat-tile offline"></i>Offline</span><span class="heat-legend-item"><i class="heat-tile unknown"></i>Not reporting</span><span class="heat-legend-hint">Hover a tile for details · click to open the device</span></div>`;
  const map = `<section class="panel health-map"><div class="health-map-head"><div><p class="eyebrow">DEVICE HEATMAP</p><h2>Every device, at a glance.</h2><p>${escape(`${total.toLocaleString()} monitored device${total === 1 ? '' : 's'} in ${model.groups.length.toLocaleString()} group${model.groups.length === 1 ? '' : 's'}`)}${model.excluded ? escape(` · ${model.excluded.toLocaleString()} rack item${model.excluded === 1 ? '' : 's'} without network status not shown`) : ''}</p></div>${controls}</div><div class="heat-groups">${model.groups.map((item) => groupMarkup(item, now, filter, escape, relativeDate)).join('')}</div>${legend}</section>`;
  const attention = model.attention.slice(0, 6);
  const attentionPanel = `<section class="panel health-side-panel"><div class="health-side-head"><h3>Needs attention</h3>${model.attention.length ? `<span class="health-count risk">${model.attention.length.toLocaleString()}</span>` : ''}</div>${attention.length ? `<ul class="health-attention">${attention.map((device) => { const status = healthStatus(device); return `<li><button type="button" data-device="${escape(device.id)}"><i class="${status}"></i><span><strong>${escape(nameOf(device))}</strong><small>${escape([device.ip, device.siteName].filter(Boolean).join(' · ') || 'No IP address')}</small></span><em class="${status}">${escape(STATUS_LABEL[status])}<small>${escape(relativeDate(device.lastSeenAt))}</small></em></button></li>`; }).join('')}</ul>${model.attention.length > attention.length ? `<button type="button" class="health-more" data-action="health-filter" data-value="${counts.offline ? 'offline' : 'unknown'}">Highlight all ${model.attention.length.toLocaleString()} on the map</button>` : ''}` : `<div class="health-all-clear"><span>${icon('check', 20)}</span><strong>All clear</strong><p>Every monitored device is responding.</p></div>`}</section>`;
  const peak = Math.max(1, ...model.freshness.map((bucket) => bucket.count));
  const freshnessPanel = `<section class="panel health-side-panel"><div class="health-side-head"><h3>Last seen</h3><span class="health-side-note">by discovery</span></div><ul class="health-freshness">${model.freshness.map((bucket) => `<li class="${bucket.never ? 'never' : ''}"><span>${escape(bucket.label)}</span><span class="health-freshness-track"><i style="width:${percent(bucket.count, peak).toFixed(2)}%"></i></span><b>${bucket.count.toLocaleString()}</b></li>`).join('')}</ul></section>`;
  const collectors = agents.length ? `<section class="panel health-side-panel"><div class="health-side-head"><h3>Collectors</h3><button type="button" class="panel-link" data-page="agents">Agents</button></div><ul class="health-collectors">${agents.map((agent) => { const online = agent.status === 'online'; return `<li><i class="${online ? 'online' : 'offline'}"></i><span><strong>${escape(agent.name || agent.hostname || 'Agent')}</strong><small>${escape(agent.siteName || 'Agent')}</small></span><em class="${online ? 'online' : 'offline'}">${online ? 'Reporting' : 'Silent'}<small>${escape(relativeDate(agent.lastSeenAt))}</small></em></li>`; }).join('')}</ul></section>` : '';
  return `${hero}<div class="health-layout">${map}<aside class="health-side">${attentionPanel}${freshnessPanel}${collectors}</aside></div><div class="heat-tip" id="heat-tip" role="tooltip" hidden></div>`;
}

export function showHealthTip(tileElement) {
  const tip = document.getElementById('heat-tip');
  if (!tip || !tileElement) return;
  const { name, ip, status, statusLabel, seen, meta } = tileElement.dataset;
  tip.replaceChildren();
  const head = document.createElement('div');
  head.className = `heat-tip-status ${status}`;
  head.append(document.createElement('i'), document.createTextNode(statusLabel || ''));
  const title = Object.assign(document.createElement('strong'), { textContent: name || '' });
  const address = Object.assign(document.createElement('span'), { className: 'heat-tip-ip', textContent: ip || '' });
  const details = Object.assign(document.createElement('small'), { textContent: [meta, `Last seen ${String(seen || 'never').toLowerCase()}`].filter(Boolean).join(' · ') });
  tip.append(head, title, address, details);
  tip.hidden = false;
  const rect = tileElement.getBoundingClientRect();
  const width = tip.offsetWidth;
  const height = tip.offsetHeight;
  const left = Math.min(Math.max(12, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 12);
  const above = rect.top - height - 10;
  tip.style.left = `${left}px`;
  tip.style.top = `${above >= 12 ? above : rect.bottom + 10}px`;
  tip.classList.toggle('below', above < 12);
}

export function hideHealthTip() {
  const tip = document.getElementById('heat-tip');
  if (tip) tip.hidden = true;
}
