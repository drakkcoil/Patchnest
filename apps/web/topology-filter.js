const ipv4Number = (value) => {
  const octets = String(value || '').trim().split('.');
  if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet) || Number(octet) > 255)) return null;
  return octets.reduce((total, octet) => total * 256 + Number(octet), 0);
};

export function addressInScope(address, scope) {
  const ip = ipv4Number(address);
  if (ip === null) return false;
  const text = String(scope || '').trim();
  if (text.includes('-')) {
    const parts = text.split('-');
    if (parts.length !== 2) return false;
    const start = ipv4Number(parts[0]);
    const end = ipv4Number(parts[1]);
    return start !== null && end !== null && start <= ip && ip <= end;
  }
  const [network, prefixText, extra] = text.split('/');
  if (extra !== undefined) return false;
  const base = ipv4Number(network);
  const prefix = prefixText === undefined ? 32 : /^\d{1,2}$/.test(prefixText) ? Number(prefixText) : NaN;
  if (base === null || !(prefix >= 0 && prefix <= 32)) return false;
  const size = 2 ** (32 - prefix);
  return Math.floor(ip / size) === Math.floor(base / size);
}

export function configuredTopologyScopes({ vlans = [], agents = [] } = {}) {
  const scopes = new Map();
  const add = (siteId, value) => {
    const scope = String(value || '').trim();
    if (!scope) return;
    const site = String(siteId || '');
    const key = `${encodeURIComponent(site)}|${encodeURIComponent(scope)}`;
    if (!scopes.has(key)) scopes.set(key, { key, siteId: site, scope });
  };
  for (const vlan of vlans) add(vlan.siteId, vlan.subnet);
  for (const agent of agents) for (const scope of Array.isArray(agent.networks) ? agent.networks : []) add(agent.siteId, scope);
  return [...scopes.values()].sort((a, b) => a.scope.localeCompare(b.scope, undefined, { numeric: true }) ||
    a.siteId.localeCompare(b.siteId));
}

export function filterTopologyData({ devices = [], cables = [], vlans = [], filters = {}, scopes = [] } = {}) {
  const type = String(filters.type || 'all').toLowerCase();
  const vlan = String(filters.vlan || 'all');
  const subnet = String(filters.subnet || 'all');
  const selectedScope = subnet === 'all' ? null : scopes.find((item) => item.key === subnet);
  const selectedVlan = vlan === 'all' ? null : vlans.find((item) => String(item.id) === vlan);
  const active = type !== 'all' || vlan !== 'all' || subnet !== 'all';
  const visibleDevices = devices.filter((device) => {
    const addresses = [device.ip, device.observedIp, ...(Array.isArray(device.otherAddresses) ? device.otherAddresses : [])];
    if (type !== 'all' && String(device.type || 'Device').trim().toLowerCase() !== type) return false;
    if (vlan !== 'all') {
      const assigned = String(device.vlanId || '');
      if (assigned) {
        if (assigned !== vlan) return false;
      } else if (!selectedVlan || (selectedVlan.siteId && String(device.siteId || '') !== String(selectedVlan.siteId)) ||
        !addresses.some((address) => addressInScope(address, selectedVlan.subnet))) return false;
    }
    if (subnet !== 'all') {
      if (!selectedScope || (selectedScope.siteId && String(device.siteId || '') !== selectedScope.siteId)) return false;
      if (!addresses.some((address) => addressInScope(address, selectedScope.scope))) return false;
    }
    return true;
  });
  const ids = new Set(visibleDevices.map((device) => String(device.id)));
  const visibleCables = cables.filter((cable) => ids.has(String(cable.fromDeviceId)) && ids.has(String(cable.toDeviceId)));
  return { devices: visibleDevices, cables: visibleCables, active };
}
