import { cableDetailMarkup, colorOf, escapeHtml, iconOf, linkListItem, nameOf, nodeLocation, nodeMarkup, typeOf } from './cable-map.js';

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 110;
export const MAX_COORDINATE = 50000;
const GAP_X = 96;
const GAP_Y = 26;
const PAD = 48;
const MAX_ROWS = 8;
const SNAP = 8;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 520;

const snap = (value) => Math.round(value / SNAP) * SNAP;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const tier = (device) => {
  const type = typeOf(device);
  if (/router|gateway|firewall/i.test(type)) return 3;
  if (/switch/i.test(type)) return 2;
  if (/patch panel/i.test(type)) return 1;
  return 0;
};

function autoLayout(nodes, links, top = PAD) {
  const ids = new Set(nodes.map((node) => node.id));
  const neighbors = new Map(nodes.map((node) => [node.id, new Set()]));
  for (const link of links) {
    if (!ids.has(link.fromId) || !ids.has(link.toId) || link.fromId === link.toId) continue;
    neighbors.get(link.fromId).add(link.toId);
    neighbors.get(link.toId).add(link.fromId);
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const order = (a, b) => tier(byId.get(b).device) - tier(byId.get(a).device) ||
    neighbors.get(b).size - neighbors.get(a).size ||
    nameOf(byId.get(a).device).localeCompare(nameOf(byId.get(b).device));
  const ranked = nodes.map((node) => node.id).sort(order);
  const positions = new Map();
  const seen = new Set();
  const isolated = [];
  const rowHeight = NODE_HEIGHT + GAP_Y;
  let cursorY = top;
  for (const root of ranked) {
    if (seen.has(root)) continue;
    if (!neighbors.get(root).size) {
      seen.add(root);
      isolated.push(root);
      continue;
    }
    const levels = [[root]];
    seen.add(root);
    while (true) {
      const next = [];
      for (const id of levels[levels.length - 1]) {
        for (const neighbor of [...neighbors.get(id)].sort(order)) {
          if (seen.has(neighbor)) continue;
          seen.add(neighbor);
          next.push(neighbor);
        }
      }
      if (!next.length) break;
      levels.push(next);
    }
    const columns = levels.flatMap((level) => {
      const chunks = [];
      for (let index = 0; index < level.length; index += MAX_ROWS) chunks.push(level.slice(index, index + MAX_ROWS));
      return chunks;
    });
    const tallest = Math.max(...columns.map((column) => column.length));
    columns.forEach((column, columnIndex) => {
      const offset = ((tallest - column.length) * rowHeight) / 2;
      column.forEach((id, row) => positions.set(id, {
        x: snap(PAD + columnIndex * (NODE_WIDTH + GAP_X)),
        y: snap(cursorY + offset + row * rowHeight),
      }));
    });
    cursorY += tallest * rowHeight + 56;
  }
  const perRow = 4;
  isolated.forEach((id, index) => positions.set(id, {
    x: snap(PAD + (index % perRow) * (NODE_WIDTH + GAP_X / 2)),
    y: snap(cursorY + Math.floor(index / perRow) * rowHeight),
  }));
  return positions;
}

export function buildTopology({ devices = [], cables = [], saved = {}, showUnconnected = false,
  isPassive = () => false } = {}) {
  const deviceById = new Map((Array.isArray(devices) ? devices : []).map((device) => [String(device.id), device]));
  const cableLinks = (Array.isArray(cables) ? cables : []).filter((cable) => cable?.fromDeviceId && cable?.toDeviceId);
  const connected = new Set(cableLinks.flatMap((cable) => [String(cable.fromDeviceId), String(cable.toDeviceId)]));
  for (const id of connected) {
    if (!deviceById.has(id)) deviceById.set(id, { id, name: 'Missing device', type: 'Unknown', status: 'unknown' });
  }
  const unconnected = [...deviceById.values()].filter((device) => !connected.has(String(device.id)) && !isPassive(device));
  const nodeIds = [...connected, ...(showUnconnected ? unconnected.map((device) => String(device.id)) : [])];
  const nodes = nodeIds.map((id) => ({ id, device: deviceById.get(id) }));

  const pairOf = (cable) => [String(cable.fromDeviceId), String(cable.toDeviceId)].sort().join('|');
  const pairTotals = new Map();
  for (const cable of cableLinks) pairTotals.set(pairOf(cable), (pairTotals.get(pairOf(cable)) || 0) + 1);
  const pairSeen = new Map();
  const links = cableLinks.map((cable) => {
    const pair = pairOf(cable);
    const index = pairSeen.get(pair) || 0;
    pairSeen.set(pair, index + 1);
    const total = pairTotals.get(pair);
    const step = total > 1 ? Math.min(12, 80 / (total - 1)) : 0;
    return { id: String(cable.id), cable, fromId: String(cable.fromDeviceId), toId: String(cable.toDeviceId),
      offset: (index - (total - 1) / 2) * step };
  });

  const savedPositions = saved && typeof saved === 'object' ? saved : {};
  const placed = nodes.filter((node) => savedPositions[node.id]);
  const unplaced = nodes.filter((node) => !savedPositions[node.id]);
  const positions = new Map();
  for (const node of placed) {
    const { x, y } = savedPositions[node.id];
    positions.set(node.id, { x: clamp(Number(x) || 0, 0, MAX_COORDINATE), y: clamp(Number(y) || 0, 0, MAX_COORDINATE) });
  }
  if (unplaced.length) {
    const below = placed.length ? Math.max(...[...positions.values()].map((position) => position.y + NODE_HEIGHT)) + 72 : PAD;
    for (const [id, position] of autoLayout(unplaced, links, below)) positions.set(id, position);
  }
  const linkedPorts = new Map(nodes.map((node) => [node.id, []]));
  for (const link of links) {
    linkedPorts.get(link.fromId)?.push(link.cable.fromPort);
    linkedPorts.get(link.toId)?.push(link.cable.toPort);
  }
  const extent = [...positions.values()];
  const size = {
    width: Math.max(MIN_WIDTH, ...extent.map((position) => position.x + NODE_WIDTH + PAD * 2)),
    height: Math.max(MIN_HEIGHT, ...extent.map((position) => position.y + NODE_HEIGHT + PAD * 2)),
  };
  return { nodes, links, positions, deviceById, linkedPorts, size,
    unconnectedCount: unconnected.length, customized: placed.length > 0 };
}

const cubicMidpoint = (a, b, c, d) => (a + 3 * b + 3 * c + d) / 8;

export function topologyWirePath(from, to, offset = 0) {
  const width = NODE_WIDTH, height = NODE_HEIGHT;
  if (from === to || (from.x === to.x && from.y === to.y)) {
    const x = from.x + width, y1 = from.y + 32 + offset, y2 = from.y + height - 32 + offset;
    return { d: `M ${x} ${y1} C ${x + 90} ${y1}, ${x + 90} ${y2}, ${x} ${y2}`, points: [x, y1, x + 90, y1, x + 90, y2, x, y2],
      labelX: x + 68, labelY: (y1 + y2) / 2 };
  }
  const fromCenterX = from.x + width / 2, fromCenterY = from.y + height / 2;
  const toCenterX = to.x + width / 2, toCenterY = to.y + height / 2;
  const gap = Math.max(to.x - (from.x + width), from.x - (to.x + width));
  const verticalGap = Math.max(to.y - (from.y + height), from.y - (to.y + height));
  let points;
  if (gap >= 24 || verticalGap < 24) {
    const rightward = toCenterX >= fromCenterX;
    const sx = rightward ? from.x + width : from.x;
    const tx = rightward ? to.x : to.x + width;
    const sy = fromCenterY + offset, ty = toCenterY + offset;
    const bend = Math.max(48, Math.abs(tx - sx) / 2) * (rightward ? 1 : -1);
    points = [sx, sy, sx + bend, sy, tx - bend, ty, tx, ty];
  } else {
    const downward = toCenterY >= fromCenterY;
    const sy = downward ? from.y + height : from.y;
    const ty = downward ? to.y : to.y + height;
    const sx = fromCenterX + offset, tx = toCenterX + offset;
    const bend = Math.max(40, Math.abs(ty - sy) / 2) * (downward ? 1 : -1);
    points = [sx, sy, sx, sy + bend, tx, ty - bend, tx, ty];
  }
  const [x0, y0, x1, y1, x2, y2, x3, y3] = points.map((value) => Math.round(value * 10) / 10);
  return { d: `M ${x0} ${y0} C ${x1} ${y1}, ${x2} ${y2}, ${x3} ${y3}`, points: [x0, y0, x1, y1, x2, y2, x3, y3],
    labelX: cubicMidpoint(x0, x1, x2, x3), labelY: cubicMidpoint(y0, y1, y2, y3) };
}

function markerMarkup(link, path, escape) {
  const text = String(link.cable.label || link.cable.type || 'Cable').slice(0, 22);
  const width = Math.max(68, Math.min(190, text.length * 7 + 24));
  return `<g class="cable-map-marker" data-topology-wire="${escape(link.id)}" data-topology-cable="${escape(link.id)}" transform="translate(${path.labelX} ${path.labelY})"><rect x="${-width / 2}" y="-15" width="${width}" height="30" rx="10" stroke="${colorOf(link.cable)}"/><text text-anchor="middle" dominant-baseline="middle">${escape(text)}</text></g>`;
}

function deviceDetailMarkup(device, links, escape, icon) {
  const status = ['online', 'offline'].includes(device?.status) ? device.status : 'unknown';
  const facts = [
    ['IP address', device?.ip || '—'],
    ['Status', status.charAt(0).toUpperCase() + status.slice(1)],
    ['Location', nodeLocation(device)],
    ['Connections', String(links.length)],
  ];
  const missing = device?.name === 'Missing device' && !device?.ip;
  return `<div class="cable-map-detail topology-device-detail"><div class="cable-map-detail-top"><span class="cable-map-detail-icon">${icon(iconOf(device), 20)}</span><div><p class="eyebrow">SELECTED DEVICE</p><h3>${escape(nameOf(device))}</h3></div><span class="cable-map-media">${escape(typeOf(device))}</span></div><dl class="topology-facts">${facts.map(([label, value]) => `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`).join('')}</dl><div class="cable-map-detail-actions">${missing ? '' : `<button class="btn small quiet" data-device="${escape(device.id)}">${device.rackItem ? `${icon('rack', 15)}Open in Racks` : `${icon('devices', 15)}Open in Devices`}</button>`}<button class="btn small quiet" data-action="new-cable">${icon('plus', 15)}Add cable</button></div></div>`;
}

export const MIN_ZOOM = 0.3;
export const MAX_ZOOM = 1.5;
export const clampZoom = (zoom) => Math.round(clamp(Number(zoom) || 1, MIN_ZOOM, MAX_ZOOM) * 100) / 100;

/** Zoom that shows every device inside a viewport of the given size, never enlarging past 100%. */
export function fitZoom(view, viewportWidth, viewportHeight, minimum = MIN_ZOOM) {
  if (!view.positions.size || viewportWidth <= 0 || viewportHeight <= 0) return 1;
  const fitted = Math.floor(Math.min(1, viewportWidth / view.size.width, viewportHeight / view.size.height) * 100) / 100;
  return clampZoom(Math.max(minimum, fitted));
}

/** Changes zoom on the rendered map, keeping the content under (anchorX, anchorY) in place. */
export function applyTopologyZoom(scroll, view, zoom, anchorX = scroll.clientWidth / 2, anchorY = scroll.clientHeight / 2) {
  const previous = view.zoom || 1;
  const next = clampZoom(zoom);
  const canvas = scroll.querySelector('.topology-canvas');
  const sizer = scroll.querySelector('.topology-zoom');
  if (!canvas || !sizer || next === previous) return previous;
  const contentX = (scroll.scrollLeft + anchorX - sizer.offsetLeft) / previous;
  const contentY = (scroll.scrollTop + anchorY - sizer.offsetTop) / previous;
  view.zoom = next;
  canvas.style.transform = `scale(${next})`;
  sizer.style.width = `${Math.ceil(view.size.width * next)}px`;
  sizer.style.height = `${Math.ceil(view.size.height * next)}px`;
  scroll.scrollLeft = contentX * next + sizer.offsetLeft - anchorX;
  scroll.scrollTop = contentY * next + sizer.offsetTop - anchorY;
  const root = scroll.closest('.topology-map');
  const level = root?.querySelector('.topology-zoom-level');
  if (level) level.textContent = `${Math.round(next * 100)}%`;
  const zoomOut = root?.querySelector('[data-action="topology-zoom-out"]');
  const zoomIn = root?.querySelector('[data-action="topology-zoom-in"]');
  if (zoomOut) zoomOut.disabled = next <= MIN_ZOOM;
  if (zoomIn) zoomIn.disabled = next >= MAX_ZOOM;
  return next;
}

/** Pans the map by dragging its background, or with the middle mouse button anywhere. */
export function beginTopologyPan(event, view) {
  const scroll = event.target.closest('.topology-scroll');
  if (!scroll || event.pointerType === 'touch') return false;
  const middle = event.button === 1;
  if (!middle && (event.button !== 0 || event.target.closest('[data-topology-device], .cable-map-marker'))) return false;
  if (middle) event.preventDefault();
  const origin = { x: event.clientX, y: event.clientY, left: scroll.scrollLeft, top: scroll.scrollTop };
  let moved = false;
  const move = (moveEvent) => {
    if (moveEvent.pointerId !== event.pointerId) return;
    const dx = moveEvent.clientX - origin.x, dy = moveEvent.clientY - origin.y;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    if (!moved) {
      moved = true;
      scroll.classList.add('is-panning');
      try { scroll.setPointerCapture(event.pointerId); } catch { /* capture is best effort */ }
    }
    moveEvent.preventDefault();
    scroll.scrollLeft = origin.left - dx;
    scroll.scrollTop = origin.top - dy;
  };
  const finish = (endEvent) => {
    if (endEvent.pointerId !== event.pointerId) return;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    scroll.classList.remove('is-panning');
    if (!moved) return;
    view.suppressClick = true;
    setTimeout(() => { view.suppressClick = false; }, 0);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  return true;
}

export function renderTopologyMap(view, { selectedCableId = null, selectedDeviceId = null, showUnconnected = false,
  loading = false, saveState = '', zoom = 1, fullscreen = false, filtersActive = false, filterControls = '', esc, svg } = {}) {
  const escape = typeof esc === 'function' ? esc : escapeHtml;
  const icon = typeof svg === 'function' ? svg : () => '';
  const scale = clampZoom(zoom);
  view.zoom = scale;
  const toggle = !filtersActive && view.unconnectedCount ? `<label class="topology-toggle"><input type="checkbox" id="topology-show-unconnected" ${showUnconnected ? 'checked' : ''}><span>Show unconnected devices (${view.unconnectedCount})</span></label>` : '';
  const zoomControls = view.nodes.length && !loading ? `<div class="topology-zoom-controls" role="group" aria-label="Zoom"><button type="button" data-action="topology-zoom-out" aria-label="Zoom out" ${scale <= MIN_ZOOM ? 'disabled' : ''}>−</button><button type="button" class="topology-zoom-level" data-action="topology-zoom-reset" aria-label="Reset zoom to 100%">${Math.round(scale * 100)}%</button><button type="button" data-action="topology-zoom-in" aria-label="Zoom in" ${scale >= MAX_ZOOM ? 'disabled' : ''}>+</button><button type="button" data-action="topology-zoom-fit">Fit</button></div>` : '';
  const ready = view.nodes.length && !loading;
  const fullscreenLabel = fullscreen ? 'Exit full screen' : 'Full screen';
  const fullscreenButton = ready ? `<button type="button" class="topology-head-button" data-action="topology-fullscreen" aria-pressed="${fullscreen}">${icon(fullscreen ? 'collapse' : 'expand', 15)}${fullscreenLabel}</button>` : '';
  const exportButton = ready && fullscreen ? `<button type="button" class="topology-head-button" data-action="topology-export-pdf">${icon('download', 15)}Export PDF</button>` : '';
  const head = (count) => `<div class="cable-map-head topology-head"><div><p class="eyebrow">NETWORK TOPOLOGY</p><h2>Arrange your network.</h2><p>Drag devices to place them, drag the background to pan, and scroll to zoom.</p></div><div class="topology-head-side">${count}${zoomControls}${toggle}${fullscreenButton}${exportButton}<span class="topology-save-state" role="status" aria-live="polite">${escape(saveState)}</span></div></div>`;
  const sectionClass = `panel cable-map topology-map${fullscreen ? ' is-fullscreen' : ''}`;
  if (loading) return `<section class="${sectionClass}" aria-label="Network topology">${head('')}${filterControls}<div class="cable-map-empty"><span>${icon('network', 33)}</span><strong>Loading layout</strong><p>Fetching saved device positions…</p></div></section>`;
  if (!view.nodes.length) return `<section class="${sectionClass}" aria-label="Network topology">${head('')}${filterControls}<div class="cable-map-empty"><span>${icon('network', 33)}</span><strong>${filtersActive ? 'No devices match these filters' : 'No connections to map yet'}</strong><p>${filtersActive ? 'Choose a different device type, subnet, or VLAN to see more of the map.' : view.unconnectedCount ? 'Show unconnected devices to arrange them, or add a cable to draw the first link.' : 'Add a cable with ports at both ends to draw the first connection.'}</p><button class="btn primary" data-action="${filtersActive ? 'topology-clear-filters' : 'new-cable'}">${filtersActive ? 'Clear filters' : 'Add cable'}</button></div></section>`;

  const selectedCable = view.links.find((link) => link.id === String(selectedCableId)) || null;
  const selectedDevice = !selectedCable && selectedDeviceId ? view.deviceById.get(String(selectedDeviceId)) : null;
  const highlighted = new Set(selectedCable ? [selectedCable.fromId, selectedCable.toId] : selectedDevice ? [String(selectedDevice.id)] : []);
  const anySelection = Boolean(selectedCable || selectedDevice);
  const paths = view.links.map((link) => {
    const from = view.positions.get(link.fromId);
    const to = view.positions.get(link.toId);
    if (!from || !to) return '';
    const path = topologyWirePath(from, to, link.offset);
    const active = selectedCable ? link.id === selectedCable.id
      : selectedDevice ? link.fromId === String(selectedDevice.id) || link.toId === String(selectedDevice.id) : false;
    const state = active ? 'is-selected' : anySelection ? 'is-muted' : 'is-idle';
    const cable = link.cable;
    const title = `${cable.label || 'Cable'}: ${nameOf(view.deviceById.get(link.fromId))} ${cable.fromPort || ''} to ${nameOf(view.deviceById.get(link.toId))} ${cable.toPort || ''}`;
    return `<path class="cable-map-wire ${state}" d="${path.d}" stroke="${colorOf(cable)}" data-topology-wire="${escape(link.id)}" aria-hidden="true"/><path class="cable-map-wire-hit" d="${path.d}" data-topology-wire="${escape(link.id)}" data-topology-cable="${escape(link.id)}"><title>${escape(title)}</title></path>${selectedCable && active ? markerMarkup(link, path, escape) : ''}`;
  }).join('');
  const nodeCards = view.nodes.map((node) => nodeMarkup(node, view.positions.get(node.id), view.linkedPorts.get(node.id) || [],
    highlighted.has(node.id), escape, icon, { className: 'topology-node', dataAttribute: 'data-topology-device', label: 'Select' })).join('');
  const deviceLinks = selectedDevice ? view.links.filter((link) => link.fromId === String(selectedDevice.id) || link.toId === String(selectedDevice.id)) : view.links;
  const list = deviceLinks.map((link) => linkListItem(link.cable, view.deviceById, Boolean(selectedCable && link.id === selectedCable.id), escape, 'select-topology-cable')).join('');
  const detail = selectedCable ? cableDetailMarkup(selectedCable.cable, view.deviceById, escape, icon)
    : selectedDevice ? deviceDetailMarkup(selectedDevice, deviceLinks, escape, icon)
      : `<div class="cable-map-detail topology-hint"><div class="cable-map-detail-top"><span class="cable-map-detail-icon">${icon('network', 20)}</span><div><p class="eyebrow">ARRANGE THE MAP</p><h3>Select a device or cable</h3></div></div><p class="cable-map-notes">Drag a device to move it. Select one to trace its cables, or use the arrow keys to nudge it. Hold Shift to move farther.</p></div>`;
  const indexTitle = selectedDevice ? `Connections on ${nameOf(selectedDevice)}` : 'Documented links';
  const count = `<div class="cable-map-count"><strong>${view.nodes.length}</strong><span>${view.nodes.length === 1 ? 'device' : 'devices'}</span></div><div class="cable-map-count"><strong>${view.links.length}</strong><span>${view.links.length === 1 ? 'link' : 'links'}</span></div>`;
  const { width, height } = view.size;
  return `<section class="${sectionClass}" aria-label="Network topology">${head(count)}${filterControls}<div class="cable-map-scroll topology-scroll" tabindex="0" aria-label="Network topology diagram; drag devices to arrange"><div class="topology-zoom" style="width:${Math.ceil(width * scale)}px;height:${Math.ceil(height * scale)}px"><div class="cable-map-canvas topology-canvas" style="width:${width}px;height:${height}px;transform:scale(${scale})"><svg class="cable-map-lines topology-lines" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true"><defs><filter id="topology-glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="4" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>${paths}</svg>${nodeCards}</div></div></div><div class="cable-map-bottom"><div class="cable-map-index"><div class="cable-map-index-head"><strong>${escape(indexTitle)}</strong><span>${selectedDevice ? `${deviceLinks.length} ${deviceLinks.length === 1 ? 'cable' : 'cables'}` : 'Select a cable to trace it'}</span></div><div class="cable-map-links">${list || '<p class="topology-no-links">No cables on this device.</p>'}</div></div>${detail}</div><p class="cable-map-caption">${escape(topologyCaption(view.customized))}</p></section>`;
}

export function topologyCaption(customized) {
  return `${customized ? 'Device positions are saved for this site view and shared with everyone in the workspace.'
    : 'Arranged automatically. Move a device to save a custom layout for this site view.'} Lines and port names come from cable records.`;
}

function updateWires(canvas, view, links) {
  for (const link of links) {
    const from = view.positions.get(link.fromId);
    const to = view.positions.get(link.toId);
    if (!from || !to) continue;
    const path = topologyWirePath(from, to, link.offset);
    for (const element of canvas.querySelectorAll('[data-topology-wire]')) {
      if (element.dataset.topologyWire !== link.id) continue;
      if (element.tagName.toLowerCase() === 'path') element.setAttribute('d', path.d);
      else element.setAttribute('transform', `translate(${path.labelX} ${path.labelY})`);
    }
  }
}

function growCanvas(canvas, view, position) {
  const width = Math.max(view.size.width, position.x + NODE_WIDTH + PAD * 2);
  const height = Math.max(view.size.height, position.y + NODE_HEIGHT + PAD * 2);
  if (width === view.size.width && height === view.size.height) return;
  view.size = { width, height };
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const sizer = canvas.parentElement?.classList.contains('topology-zoom') ? canvas.parentElement : null;
  if (sizer) {
    sizer.style.width = `${Math.ceil(width * (view.zoom || 1))}px`;
    sizer.style.height = `${Math.ceil(height * (view.zoom || 1))}px`;
  }
  const lines = canvas.querySelector('.topology-lines');
  lines?.setAttribute('width', String(width));
  lines?.setAttribute('height', String(height));
  lines?.setAttribute('viewBox', `0 0 ${width} ${height}`);
}

/** Moves a device on screen and redraws its cables without re-rendering the page. */
export function moveTopologyNode(node, view, id, position) {
  const canvas = node.closest('.topology-canvas');
  const next = { x: clamp(Math.round(position.x), 0, MAX_COORDINATE), y: clamp(Math.round(position.y), 0, MAX_COORDINATE) };
  view.positions.set(id, next);
  node.style.left = `${next.x}px`;
  node.style.top = `${next.y}px`;
  if (canvas) {
    growCanvas(canvas, view, next);
    updateWires(canvas, view, view.links.filter((link) => link.fromId === id || link.toId === id));
  }
  return next;
}

export function beginTopologyDrag(event, view, { onDrop } = {}) {
  const node = event.target.closest('[data-topology-device]');
  if (!node || event.button !== 0) return false;
  const id = node.dataset.topologyDevice;
  const start = view.positions.get(id);
  const scroll = node.closest('.topology-scroll');
  if (!start || !scroll) return false;
  const origin = { x: start.x, y: start.y, clientX: event.clientX, clientY: event.clientY,
    left: scroll.scrollLeft, top: scroll.scrollTop };
  let moved = false;
  try { node.setPointerCapture(event.pointerId); } catch { /* capture is best effort */ }
  const move = (moveEvent) => {
    if (moveEvent.pointerId !== event.pointerId) return;
    const bounds = scroll.getBoundingClientRect();
    if (moved) {
      if (moveEvent.clientX > bounds.right - 40) scroll.scrollLeft += 16;
      else if (moveEvent.clientX < bounds.left + 40) scroll.scrollLeft -= 16;
      if (moveEvent.clientY > bounds.bottom - 40) scroll.scrollTop += 16;
      else if (moveEvent.clientY < bounds.top + 40) scroll.scrollTop -= 16;
    }
    const zoom = view.zoom || 1;
    const screenX = moveEvent.clientX - origin.clientX + scroll.scrollLeft - origin.left;
    const screenY = moveEvent.clientY - origin.clientY + scroll.scrollTop - origin.top;
    if (!moved && Math.hypot(screenX, screenY) < 4) return;
    const dx = screenX / zoom, dy = screenY / zoom;
    if (!moved) {
      moved = true;
      node.classList.add('is-dragging');
      document.body.classList.add('topology-dragging');
    }
    moveEvent.preventDefault();
    moveTopologyNode(node, view, id, { x: origin.x + dx, y: origin.y + dy });
  };
  const finish = (endEvent) => {
    if (endEvent.pointerId !== event.pointerId) return;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    node.classList.remove('is-dragging');
    document.body.classList.remove('topology-dragging');
    if (!moved) return;
    view.suppressClick = true;
    setTimeout(() => { view.suppressClick = false; }, 0);
    const current = view.positions.get(id);
    const placed = moveTopologyNode(node, view, id, { x: snap(current.x), y: snap(current.y) });
    onDrop?.(id, placed);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  return true;
}

export function topologyPositionsPayload(view) {
  return view.nodes.map((node) => {
    const position = view.positions.get(node.id);
    return { deviceId: node.id, x: clamp(Math.round(position.x), 0, MAX_COORDINATE), y: clamp(Math.round(position.y), 0, MAX_COORDINATE) };
  });
}
