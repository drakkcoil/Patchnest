const cableColors = {
  blue: '#86a9f6', green: '#a9ed76', orange: '#f5b879', red: '#ed8d8e',
  purple: '#c3a0f2', yellow: '#e8d27c', white: '#d8e8e6', gray: '#9eb7b5',
  grey: '#9eb7b5', black: '#8caaa8',
};

export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

export const nameOf = (device) => device?.nameOverride || device?.name || device?.hostname || device?.ip || 'Unnamed device';
export const typeOf = (device) => String(device?.type || 'Device');
export const coreType = (device) => /switch|router|gateway|firewall|patch panel/i.test(typeOf(device));
export const iconOf = (device) => {
  const type = typeOf(device).toLowerCase();
  if (type.includes('switch') || type.includes('patch')) return 'switch';
  if (type.includes('router') || type.includes('gateway') || type.includes('firewall')) return 'router';
  if (type.includes('storage')) return 'storage';
  if (type.includes('server')) return 'server';
  return 'devices';
};
export const colorOf = (cable) => {
  const supplied = String(cable?.color || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(supplied)) return supplied;
  return cableColors[supplied.toLowerCase()] ||
    (/fiber/i.test(String(cable?.type || '')) ? '#c3a0f2' :
      /power/i.test(String(cable?.type || '')) ? '#f5b879' : '#8ed8ca');
};

export const nodeLocation = (device) => device?.rackName || device?.ip || device?.hostname || 'Documented device';
export const uniquePorts = (ports) => [...new Set(ports.map((port) => String(port || '').trim()).filter(Boolean))];

export function filterCableLinks(cables, devices, search) {
  const query = String(search || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!query) return cables;
  const byId = new Map(devices.map((device) => [String(device.id), device]));
  return cables.filter((cable) => {
    const from = byId.get(String(cable.fromDeviceId));
    const to = byId.get(String(cable.toDeviceId));
    const haystack = [cable.label, cable.type, cable.notes, cable.fromPort, cable.toPort,
      nameOf(from), from?.hostname, from?.ip, nameOf(to), to?.hostname, to?.ip]
      .map((value) => String(value || '').toLowerCase()).join(' ');
    return haystack.includes(query);
  });
}

export function nodeMarkup(node, position, linkedPorts, selected, escape, icon,
  { className = '', dataAttribute = 'data-device', label = 'View' } = {}) {
  const device = node.device;
  const type = typeOf(device);
  const status = ['online', 'offline'].includes(device?.status) ? device.status : 'unknown';
  const location = nodeLocation(device);
  const ports = uniquePorts(linkedPorts);
  return `<button type="button" class="cable-map-node ${className} ${selected ? 'is-selected' : ''}" style="left:${position.x}px;top:${position.y}px" ${dataAttribute}="${escape(device.id)}" aria-label="${escape(label)} ${escape(nameOf(device))}, ${escape(type)}">
    <div class="cable-map-node-top"><span class="cable-map-node-icon">${icon(iconOf(device), 18)}</span><span class="cable-map-node-type">${escape(type)}</span><i class="cable-map-node-status ${status}" aria-label="${status}"></i></div>
    <strong title="${escape(nameOf(device))}">${escape(nameOf(device))}</strong><small title="${escape(location)}">${escape(location)}</small>
    <div class="cable-map-node-ports" aria-label="Documented cable ports">${ports.slice(0, 3).map((port) => `<span title="${escape(port)}">${escape(port)}</span>`).join('')}${ports.length > 3 ? `<span>+${ports.length - 3}</span>` : ports.length ? '' : '<span class="no-port">No port label</span>'}</div>
  </button>`;
}

function pathFor(from, to, offset) {
  const width = 224, center = 55;
  const sourceY = from.y + center + offset;
  const targetY = to.y + center + offset;
  if (from.x !== to.x) {
    const sourceX = from.x < to.x ? from.x + width : from.x;
    const targetX = from.x < to.x ? to.x : to.x + width;
    const bend = (sourceX + targetX) / 2;
    return { d: `M ${sourceX} ${sourceY} C ${bend} ${sourceY}, ${bend} ${targetY}, ${targetX} ${targetY}`,
      labelX: bend, labelY: (sourceY + targetY) / 2 };
  }
  const onRight = from.x > 400;
  const x = onRight ? from.x : from.x + width;
  const loop = x + (onRight ? -1 : 1) * (116 + Math.abs(offset));
  return { d: `M ${x} ${sourceY} C ${loop} ${sourceY}, ${loop} ${targetY}, ${x} ${targetY}`,
    labelX: loop + (onRight ? 25 : -25), labelY: (sourceY + targetY) / 2 };
}

function visualLayout(nodes, links, focused = false) {
  const degree = new Map(nodes.map((node) => [node.id, 0]));
  for (const link of links) {
    degree.set(link.fromDeviceId, (degree.get(link.fromDeviceId) || 0) + 1);
    degree.set(link.toDeviceId, (degree.get(link.toDeviceId) || 0) + 1);
  }
  const ranked = [...nodes].sort((a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0) ||
    nameOf(a.device).localeCompare(nameOf(b.device)));
  let left = ranked.filter((node) => coreType(node.device));
  let right = ranked.filter((node) => !coreType(node.device));
  const coreColumn = Boolean(left.length && right.length);
  if (!left.length || !right.length) {
    left = ranked.filter((_, index) => index % 2 === 0);
    right = ranked.filter((_, index) => index % 2 === 1);
  }
  const positions = new Map();
  const rowHeight = 136;
  left.forEach((node, index) => positions.set(node.id, { x: 56, y: (focused ? 92 : 78) + index * rowHeight }));
  right.forEach((node, index) => positions.set(node.id, { x: 680, y: (focused ? 92 : 78) + index * rowHeight }));
  return { positions, coreColumn, height: focused ? 314 : Math.max(360, 120 + Math.max(left.length, right.length) * rowHeight) };
}

export function renderCableMap({ devices = [], cables = [], selectedCableId = null, search = '', esc, svg } = {}) {
  const escape = typeof esc === 'function' ? esc : escapeHtml;
  const icon = typeof svg === 'function' ? svg : () => '';
  const links = Array.isArray(cables) ? cables.filter((cable) => cable?.fromDeviceId && cable?.toDeviceId) : [];
  if (!links.length) return `<section class="panel cable-map" aria-label="Cable connection map"><div class="cable-map-head"><div><p class="eyebrow">VISUAL CONNECTIONS</p><h2>See every link.</h2><p>Map a cable to reveal its path between documented devices.</p></div></div><div class="cable-map-empty"><span>${icon('cable', 33)}</span><strong>No cable paths yet</strong><p>Add a cable with ports at both ends to draw the first connection.</p><button class="btn primary" data-action="new-cable">Add cable</button></div></section>`;

  const deviceList = Array.isArray(devices) ? devices : [];
  const deviceById = new Map(deviceList.map((device) => [String(device.id), device]));
  const matching = filterCableLinks(links, deviceList, search);
  const allIds = new Set(links.flatMap((link) => [String(link.fromDeviceId), String(link.toDeviceId)]));
  const focused = allIds.size > 8 || links.length > 10;
  const selected = matching.find((link) => String(link.id) === String(selectedCableId)) || matching[0] ||
    links.find((link) => String(link.id) === String(selectedCableId)) || links[0];
  const diagramLinks = focused ? [selected] : links;
  const involved = [...new Set(diagramLinks.flatMap((link) => [String(link.fromDeviceId), String(link.toDeviceId)]))];
  const nodes = involved.map((id) => ({ id, device: deviceById.get(id) || { id, name: 'Missing device', type: 'Unknown', status: 'unknown' } }));
  const selectedIds = new Set([String(selected.fromDeviceId), String(selected.toDeviceId)]);
  const { positions, coreColumn, height } = visualLayout(nodes, diagramLinks, focused);
  if (focused && selected.fromDeviceId !== selected.toDeviceId) {
    positions.set(String(selected.fromDeviceId), { x: 56, y: 92 });
    positions.set(String(selected.toDeviceId), { x: 680, y: 92 });
  }
  const linkedPorts = new Map(nodes.map((node) => [node.id, []]));
  for (const link of focused ? [selected] : links) {
    linkedPorts.get(String(link.fromDeviceId))?.push(link.fromPort);
    linkedPorts.get(String(link.toDeviceId))?.push(link.toPort);
  }
  const pairOf = (link) => [String(link.fromDeviceId), String(link.toDeviceId)].sort().join('|');
  const pairTotals = new Map();
  for (const link of diagramLinks) pairTotals.set(pairOf(link), (pairTotals.get(pairOf(link)) || 0) + 1);
  const parallels = new Map();
  const paths = diagramLinks.map((link) => {
    const from = positions.get(String(link.fromDeviceId));
    const to = positions.get(String(link.toDeviceId));
    if (!from || !to) return '';
    const pair = pairOf(link);
    const count = parallels.get(pair) || 0;
    parallels.set(pair, count + 1);
    const total = pairTotals.get(pair);
    const step = total > 1 ? Math.min(11, 80 / (total - 1)) : 0;
    const path = pathFor(from, to, (count - (total - 1) / 2) * step);
    const active = String(link.id) === String(selected.id);
    const markerText = String(link.label || link.type || 'Cable').slice(0, 22);
    const markerWidth = Math.max(68, Math.min(190, markerText.length * 7 + 24));
    const marker = active ? `<g class="cable-map-marker" data-cable-map-id="${escape(link.id)}" transform="translate(${path.labelX} ${path.labelY})"><rect x="${-markerWidth / 2}" y="-15" width="${markerWidth}" height="30" rx="10" stroke="${colorOf(link)}"/><text text-anchor="middle" dominant-baseline="middle">${escape(markerText)}</text></g>` : '';
    const title = `${link.label || 'Cable'}: ${nameOf(deviceById.get(String(link.fromDeviceId)))} ${link.fromPort || ''} to ${nameOf(deviceById.get(String(link.toDeviceId)))} ${link.toPort || ''}`;
    const hitWidth = total > 1 ? Math.min(20, Math.max(3, step - 1)) : 20;
    return `<path class="cable-map-wire ${active ? 'is-selected' : 'is-muted'}" d="${path.d}" stroke="${colorOf(link)}" aria-hidden="true"/><path class="cable-map-wire-hit" d="${path.d}" style="stroke-width:${hitWidth}" data-cable-map-id="${escape(link.id)}"><title>${escape(title)}</title></path>${marker}`;
  }).join('');
  const nodeCards = nodes.map((node) => nodeMarkup(node, positions.get(node.id), linkedPorts.get(node.id) || [],
    selectedIds.has(node.id), escape, icon)).join('');
  const list = matching.map((link) => linkListItem(link, deviceById, String(link.id) === String(selected.id), escape)).join('');
  const detail = cableDetailMarkup(selected, deviceById, escape, icon);
  const query = String(search || '').trim();
  const focusNote = focused ? `<div class="cable-map-focus-note" role="status"><span class="cable-map-focus-icon">${icon('link', 17)}</span><div><strong>One route in focus</strong><span>${links.length - 1} other ${links.length === 2 ? 'connection is' : 'connections are'} available in the searchable list below.</span></div></div>` : '';
  const matchLabel = query ? `${matching.length} of ${links.length} links` : `${links.length} links`;
  const indexContent = matching.length ? list : '<div class="cable-map-no-results"><strong>No matching connections</strong><span>Try a device name, IP, port, or cable label. The previous route remains visible above.</span></div>';
  const mobileRoute = `<div class="cable-map-mobile-route" style="--cable-map-route-color:${colorOf(selected)}"><div class="cable-map-mobile-end"><span>FROM DEVICE</span><strong>${escape(nameOf(deviceById.get(String(selected.fromDeviceId))))}</strong><small>${escape(selected.fromPort || 'Port not set')}</small></div><div class="cable-map-mobile-path"><i></i><span>${escape(selected.label || selected.type || 'Cable')}</span></div><div class="cable-map-mobile-end"><span>TO DEVICE</span><strong>${escape(nameOf(deviceById.get(String(selected.toDeviceId))))}</strong><small>${escape(selected.toPort || 'Port not set')}</small></div></div>`;
  return `<section class="panel cable-map cable-map--connections ${focused ? 'is-focused' : ''}" aria-label="Cable connection map"><div class="cable-map-head"><div><p class="eyebrow">VISUAL CONNECTIONS</p><h2>Trace a connection.</h2><p>Choose any documented cable to see its path and port labels.</p></div><div class="cable-map-count"><strong>${links.length}</strong><span>mapped ${links.length === 1 ? 'link' : 'links'}</span></div></div>${focusNote}${mobileRoute}<div class="cable-map-scroll" tabindex="0" aria-label="${focused ? 'Focused cable route' : 'Visual cable diagram; scroll to explore'}"><div class="cable-map-canvas" style="height:${height}px"><div class="cable-map-column-label left">${focused ? 'FROM DEVICE' : coreColumn ? 'CORE &amp; DISTRIBUTION' : 'DOCUMENTED DEVICES'}</div><div class="cable-map-column-label right">${focused ? 'TO DEVICE' : coreColumn ? 'CONNECTED EQUIPMENT' : 'LINKED DEVICES'}</div><svg class="cable-map-lines" viewBox="0 0 960 ${height}" preserveAspectRatio="xMinYMin meet" aria-hidden="true"><defs><filter id="cable-map-glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="4" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>${paths}</svg>${nodeCards}</div></div><div class="cable-map-bottom"><div class="cable-map-index"><div class="cable-map-index-head"><div><strong>Documented links</strong><span>Search and choose a route to trace</span></div><span class="cable-map-index-count">${matchLabel}</span></div><label class="cable-map-search"><span class="sr-only">Search connections</span>${icon('search', 16)}<input id="cable-map-search" type="search" autocomplete="off" placeholder="Device, IP, port, or cable" value="${escape(search)}" aria-label="Search connections"></label><div class="cable-map-links" aria-label="Documented connections">${indexContent}</div></div>${detail}</div><p class="cable-map-caption">Paths reflect saved cable records. Search the list to trace any connection.</p></section>`;
}

export function linkListItem(link, deviceById, active, escape, action = 'select-cable-map') {
  const from = deviceById.get(String(link.fromDeviceId));
  const to = deviceById.get(String(link.toDeviceId));
  return `<button type="button" class="cable-map-link ${active ? 'is-selected' : ''}" data-action="${escape(action)}" data-id="${escape(link.id)}" aria-pressed="${active}"><i style="background:${colorOf(link)}"></i><span><strong>${escape(link.label || 'Unlabeled cable')}</strong><small>${escape(nameOf(from))} → ${escape(nameOf(to))}</small></span><span class="cable-map-link-media">${escape(link.type || 'Cable')}</span></button>`;
}

export function cableDetailMarkup(selected, deviceById, escape, icon) {
  const from = deviceById.get(String(selected.fromDeviceId));
  const to = deviceById.get(String(selected.toDeviceId));
  const selectedColor = colorOf(selected);
  return `<div class="cable-map-detail"><div class="cable-map-detail-top"><span class="cable-map-detail-icon" style="color:${selectedColor}">${icon('cable', 20)}</span><div><p class="eyebrow">SELECTED CONNECTION</p><h3>${escape(selected.label || 'Unlabeled cable')}</h3></div><span class="cable-map-media">${escape(selected.type || 'Cable')}</span></div><div class="cable-map-route"><div><small>FROM</small><strong>${escape(nameOf(from))}</strong><span>${escape(selected.fromPort || 'Port not set')}</span></div><i style="--cable-map-route-color:${selectedColor}"></i><div><small>TO</small><strong>${escape(nameOf(to))}</strong><span>${escape(selected.toPort || 'Port not set')}</span></div></div>${selected.notes ? `<p class="cable-map-notes">${escape(selected.notes)}</p>` : ''}<div class="cable-map-detail-actions"><button class="btn small quiet" data-action="edit-cable" data-id="${escape(selected.id)}">${icon('edit', 15)}Edit cable</button><button class="btn small quiet" data-action="delete-cable" data-id="${escape(selected.id)}">${icon('trash', 15)}Delete</button></div></div>`;
}
