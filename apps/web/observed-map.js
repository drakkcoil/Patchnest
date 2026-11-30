const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

const portKey = (value) => String(value ?? '').trim().toLowerCase().slice(0, 100);
const displayName = (item) => item?.displayName || item?.systemName || item?.sourceName || item?.ip || 'Unknown switch';
const linkForSwitch = (link, sw) => {
  if (link.sourceIp === sw.ip) return link;
  if (link.remoteMgmtIp !== sw.ip && !(sw.deviceId && link.remoteDeviceId === sw.deviceId)) return null;
  return { ...link, sourceIp: sw.ip, sourceName: link.remoteName || sw.ip,
    sourceDeviceId: link.remoteDeviceId, localPort: link.remotePort,
    remoteName: link.sourceName || link.sourceIp, remoteMgmtIp: link.sourceIp,
    remotePort: link.localPort, remoteDeviceId: link.sourceDeviceId };
};

export function renderObservedMap({ topology, selectedSwitchIp, page = 0, refreshing = false, esc, svg, dateAgo, documentedCables = [] } = {}) {
  const escape = typeof esc === 'function' ? esc : escapeHtml;
  const icon = typeof svg === 'function' ? svg : () => '';
  const relativeDate = typeof dateAgo === 'function' ? dateAgo : (value) => String(value || 'Unknown');
  const switches = Array.isArray(topology?.switches) ? topology.switches : [];
  const links = Array.isArray(topology?.links) ? topology.links : [];
  const selected = switches.find((item) => item.ip === selectedSwitchIp) || switches[0];
  const loading = !topology;
  const error = topology?.error;
  const head = `<div class="observed-map-head"><div><p class="eyebrow">DISCOVERED CONNECTIONS</p><h2>A map from switch evidence.</h2><p>LLDP and CDP announce nearby equipment. MAC tables can suggest endpoints. Observations refresh with each agent report.</p></div><div class="observed-map-actions"><div class="observed-map-count"><strong>${links.length.toLocaleString()}</strong><span>observed ${links.length === 1 ? 'path' : 'paths'}</span></div><button type="button" class="btn small quiet" data-action="refresh-observed-topology" ${refreshing ? 'disabled' : ''}>${icon('activity', 14)}${refreshing ? 'Refreshing…' : 'Refresh'}</button></div></div>`;
  if (loading || error || !switches.length) {
    const message = error ? `Could not load observed connections: ${error}` : loading ? 'Loading switch connections…' : 'Configure a switch target and wait for a successful SNMP report to build this map.';
    return `<section class="panel observed-map" aria-label="Discovered connection map">${head}<div class="observed-map-empty"><span>${icon('network', 29)}</span><strong>${loading ? 'Reading discovery evidence' : error ? 'Discovery map unavailable' : 'No switch evidence yet'}</strong><p>${escape(message)}</p>${!loading && !error ? '<button class="btn quiet" data-page="agents">View agents</button>' : ''}</div></section>`;
  }

  const bySource = links.map((link) => linkForSwitch(link, selected)).filter(Boolean)
    .sort((a, b) => (a.confidence === 'possible') - (b.confidence === 'possible') ||
      String(a.localPort || '').localeCompare(String(b.localPort || ''), undefined, { numeric: true }));
  const pageSize = 8;
  const pageCount = Math.max(1, Math.ceil(bySource.length / pageSize));
  const currentPage = Math.min(Math.max(0, Number(page) || 0), pageCount - 1);
  const visible = bySource.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const height = Math.max(330, 116 + visible.length * 116);
  const switchY = Math.round(height / 2 - 58);
  const selectedStale = !Number.isFinite(Date.parse(selected.observedAt)) || Date.now() - Date.parse(selected.observedAt) > 24 * 60 * 60 * 1000;
  const known = links.filter((link) => link.confidence !== 'possible').length;
  const possible = links.length - known;
  const selectors = switches.map((item) => {
    const count = links.filter((link) => link.sourceIp === item.ip || link.remoteMgmtIp === item.ip ||
      (item.deviceId && link.remoteDeviceId === item.deviceId)).length;
    return `<button type="button" class="observed-switch ${item === selected ? 'selected' : ''}" data-observed-switch="${escape(item.ip)}" aria-pressed="${item === selected}"><span class="observed-switch-icon">${icon('switch', 18)}</span><span><strong>${escape(displayName(item))}</strong><small>${escape([item.vendor, item.model].filter(Boolean).join(' · ') || item.ip)}</small></span><em>${count}</em></button>`;
  }).join('');
  const sourceLabel = [selected.vendor, selected.model].filter(Boolean).join(' · ') || selected.ip;
  const source = `<div class="observed-source ${selectedStale ? 'stale' : ''}" style="top:${switchY}px"><span>${icon('switch', 23)}</span><small>SWITCH${selectedStale ? ' · OLDER SNAPSHOT' : ''}</small><strong title="${escape(displayName(selected))}">${escape(displayName(selected))}</strong><p>${escape(sourceLabel)}</p><code>${escape(selected.ip)}</code></div>`;
  const wires = visible.map((link, index) => {
    const targetY = 75 + index * 116 + 49;
    const sourceCenter = switchY + 58;
    const possibleLink = link.confidence === 'possible';
    return `<path class="observed-wire ${possibleLink ? 'possible' : 'neighbor'} ${link.stale ? 'stale' : ''}" d="M 295 ${sourceCenter} C 430 ${sourceCenter}, 430 ${targetY}, 590 ${targetY}" aria-hidden="true"/>`;
  }).join('');
  const cards = visible.map((link, index) => {
    const possibleLink = link.confidence === 'possible';
    const medium = { fiber: 'FIBER', copper: 'COPPER', twinax: 'DAC' }[link.medium] || '';
    const protocol = [possibleLink ? 'MAC TABLE' : String(link.protocol || 'neighbor').toUpperCase(), medium].filter(Boolean).join(' · ');
    const from = String(link.localPort || 'Unknown port');
    const to = String(link.remotePort || 'Port unknown');
    const sameCable = (cable, fromDevice, fromPort, toDevice, toPort) =>
      cable.fromDeviceId === fromDevice && cable.toDeviceId === toDevice &&
      portKey(cable.fromPort) === portKey(fromPort) && portKey(cable.toPort) === portKey(toPort);
    const saved = Boolean(link.cableId) || Boolean(link.sourceDeviceId && link.remoteDeviceId && documentedCables.some((cable) =>
      sameCable(cable, link.sourceDeviceId, link.localPort, link.remoteDeviceId, link.remotePort) ||
      sameCable(cable, link.remoteDeviceId, link.remotePort, link.sourceDeviceId, link.localPort)));
    const canDocument = !possibleLink && !saved && link.sourceDeviceId && link.remoteDeviceId && from !== 'Unknown port' && to !== 'Port unknown';
    return `<div class="observed-peer ${possibleLink ? 'possible' : ''} ${link.stale ? 'stale' : ''}" style="top:${75 + index * 116}px"><div class="observed-peer-top"><span class="observed-peer-name" title="${escape(link.remoteName || link.remoteMgmtIp || 'Unknown neighbor')}">${icon(link.remoteDeviceId ? 'devices' : 'network', 16)}<strong>${escape(link.remoteName || link.remoteMgmtIp || 'Unknown neighbor')}</strong></span><span class="observed-protocol ${possibleLink ? 'possible' : ''}">${escape(protocol)}</span></div><div class="observed-peer-ports"><span title="Switch port">${escape(from)}</span><i aria-hidden="true">→</i><span title="Neighbor port">${escape(to)}</span></div><div class="observed-peer-foot"><small>${escape(link.remoteMgmtIp || (possibleLink ? 'Inferred from learned MAC' : 'Address not reported'))}${link.stale ? ' · older snapshot' : ''}</small>${saved ? '<span class="observed-saved">Documented</span>' : canDocument ? `<button type="button" data-action="document-observed-link" data-id="${escape(link.id)}">Document cable ${icon('chevron', 13)}</button>` : ''}</div></div>`;
  }).join('');
  const paging = bySource.length > pageSize ? `<div class="observed-map-paging"><span>Showing ${currentPage * pageSize + 1}–${Math.min((currentPage + 1) * pageSize, bySource.length)} of ${bySource.length.toLocaleString()} paths</span><div><button type="button" class="btn small quiet" data-action="observed-map-page" data-page-number="${currentPage - 1}" ${currentPage === 0 ? 'disabled' : ''}>Previous</button><button type="button" class="btn small quiet" data-action="observed-map-page" data-page-number="${currentPage + 1}" ${currentPage >= pageCount - 1 ? 'disabled' : ''}>Next</button></div></div>` : '';
  const body = bySource.length
    ? `<div class="observed-map-scroll" tabindex="0" aria-label="Observed connection diagram; scroll to explore"><div class="observed-map-canvas" style="height:${height}px"><span class="observed-map-side-label source">SELECTED SWITCH</span><span class="observed-map-side-label peer">REPORTED NEIGHBORS & ENDPOINTS</span><svg class="observed-map-lines" viewBox="0 0 970 ${height}" preserveAspectRatio="xMinYMin meet" aria-hidden="true">${wires}</svg>${source}${cards}</div></div>${paging}`
    : `<div class="observed-map-no-links">${icon('link', 24)}<strong>No connection evidence from this switch yet</strong><p>Check its LLDP/CDP and forwarding table settings. Some equipment does not publish neighbor data through SNMP.</p></div>`;
  return `<section class="panel observed-map" aria-label="Discovered connection map">${head}<div class="observed-map-summary"><span><i class="observed-key neighbor"></i>${known.toLocaleString()} announced neighbors</span><span><i class="observed-key possible"></i>${possible.toLocaleString()} possible endpoints</span>${selected.error ? '<span class="observed-map-alert">Latest poll failed · showing last good snapshot</span>' : ''}<small>${selectedStale ? 'Older snapshot · ' : ''}Last seen ${escape(relativeDate(selected.observedAt))}</small></div><div class="observed-map-layout"><div class="observed-map-switches"><div class="observed-map-switches-head"><strong>Switches</strong><span>${switches.length}</span></div>${selectors}</div><div class="observed-map-stage">${body}</div></div><p class="observed-map-caption">Solid paths come from LLDP/CDP and are saved as cables when both ports are known. Dashed paths are MAC table hints and are not saved as cables. Delete a cable to keep that connection off the map.${topology?.truncated ? ' This overview is capped at 2,000 paths; inspect each switch in Agents for more.' : ''}</p></section>`;
}
