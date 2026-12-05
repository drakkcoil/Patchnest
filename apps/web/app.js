import { filterCableLinks, renderCableMap } from "./cable-map.js";
import { hideHealthTip, renderHealthMap, showHealthTip } from "./health-map.js";
import { renderObservedMap } from "./observed-map.js";
import { applyTopologyZoom, beginTopologyDrag, beginTopologyPan, buildTopology, clampZoom, fitZoom, moveTopologyNode,
  renderTopologyMap, topologyCaption, topologyPositionsPayload } from "./topology-map.js";
import { configuredTopologyScopes, filterTopologyData } from "./topology-filter.js";
import { downloadTopologyPdf } from "./topology-pdf.js";
import { backupDevices, backupDrivers, backupInProgress, renderBackupModal, renderConfigBackups } from "./config-backups.js";

const API_BASE = window.PATCHNEST_API_BASE || "";
const app = document.getElementById("app");
const icons = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  heatmap: '<rect x="3" y="3" width="4" height="4" rx="1"/><rect x="10" y="3" width="4" height="4" rx="1"/><rect x="17" y="3" width="4" height="4" rx="1"/><rect x="3" y="10" width="4" height="4" rx="1"/><rect x="10" y="10" width="4" height="4" rx="1"/><rect x="17" y="10" width="4" height="4" rx="1"/><rect x="3" y="17" width="4" height="4" rx="1"/><rect x="10" y="17" width="4" height="4" rx="1"/><path d="M17 19h4"/>',
  rack: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M4 8h16M4 14h16"/><path d="M8 5h.01M8 11h.01M8 17h.01"/>',
  devices:
    '<rect x="3" y="3" width="18" height="13" rx="2"/><path d="M8 21h8M12 16v5"/>',
  cable:
    '<path d="M7 6h9a4 4 0 0 1 4 4v3a4 4 0 0 1-4 4H8"/><path d="M7 3v6M4 4v4M8 14v6M5 15v4"/>',
  network:
    '<rect x="9" y="2" width="6" height="5" rx="1"/><rect x="2" y="17" width="6" height="5" rx="1"/><rect x="16" y="17" width="6" height="5" rx="1"/><path d="M12 7v5M5 17v-5h14v5"/>',
  agent:
    '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M7 21h10M12 18v3M7 9l2 2-2 2M12 13h4"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06-1.91 1.91-.06-.06A1.65 1.65 0 0 0 16 18.4a1.65 1.65 0 0 0-1 .6V21H9v-2a1.65 1.65 0 0 0-1-.6 1.65 1.65 0 0 0-1.82.33l-.06.06-1.91-1.91.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-.6-1H2v-4h2a1.65 1.65 0 0 0 .6-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06 1.91-1.91.06.06A1.65 1.65 0 0 0 8 5.6a1.65 1.65 0 0 0 1-.6V3h6v2a1.65 1.65 0 0 0 1 .6 1.65 1.65 0 0 0 1.82-.33l.06-.06 1.91 1.91-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 .6 1h2v4h-2a1.65 1.65 0 0 0-.6 1z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4 2v-8z"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  exit: '<path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M14 16l4-4-4-4M8 12h10"/>',
  bolt: '<path d="m13 2-9 12h7l-1 8 10-12h-7z"/>',
  activity: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  location:
    '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0z"/><circle cx="12" cy="10" r="2"/>',
  server:
    '<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01M12 6.5h5M12 17.5h5"/>',
  switch:
    '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 10h2M11 10h2M16 10h2M6 14h2M11 14h2M16 14h2"/>',
  router:
    '<rect x="3" y="11" width="18" height="9" rx="2"/><path d="M7 11V4m10 7V4M5 5l2-2 2 2M15 5l2-2 2 2M7 16h.01M11 16h.01"/>',
  storage:
    '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 2 4 3 9 3s9-1 9-3V5M3 12c0 2 4 3 9 3s9-1 9-3"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L9 17l-4 1 1-4z"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15M10 10v7M14 10v7"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  download: '<path d="M12 3v12m0 0 4-4m-4 4-4-4M4 17v4h16v-4"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 10v7M12 7h.01"/>',
  link: '<path d="M10 13a5 5 0 0 0 7 .5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 15v2"/>',
  cube: '<path d="M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  collapse: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  topology: '<rect x="2" y="3" width="7" height="5" rx="1"/><rect x="15" y="3" width="7" height="5" rx="1"/><rect x="8.5" y="16" width="7" height="5" rx="1"/><path d="M9 5.5h6M5.5 8v3.5h13V8M12 11.5V16"/>',
  backup: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/><path d="m16 17 2 2 4-4"/>',
};
const svg = (name, size = 20) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.cube}</svg>`;
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const byId = (id, list) => list.find((item) => String(item.id) === String(id));
const n = (v) => Number(v || 0).toLocaleString();
const dateAgo = (raw) => {
  if (!raw) return "Never";
  const diff = Math.max(0, Date.now() - new Date(raw).getTime());
  if (!Number.isFinite(diff)) return "—";
  if (diff < 60000) return "Just now";
  if (diff < 3600000) return `${Math.floor(diff / 60000)} min ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} hr ago`;
  return `${Math.floor(diff / 86400000)} d ago`;
};
const rackEquipmentPresets = [
  { key: "server-1u", group: "Servers & storage", label: "Server · 1U", name: "Rack server", type: "server", heightU: 1, icon: "server", description: "A compact 1U rackmount server." },
  { key: "server-2u", group: "Servers & storage", label: "Server · 2U", name: "Rack server", type: "server", heightU: 2, icon: "server", description: "General-purpose server with more drive bays." },
  { key: "server-4u", group: "Servers & storage", label: "Server · 4U", name: "Rack server", type: "server", heightU: 4, icon: "server", description: "Storage-dense or GPU server chassis." },
  { key: "storage-2u", group: "Servers & storage", label: "Storage array · 2U", name: "Storage array", type: "storage", heightU: 2, icon: "storage", description: "NAS, SAN controller or disk shelf." },
  { key: "switch-1u", group: "Networking", label: "Network switch · 1U", name: "Network switch", type: "switch", heightU: 1, icon: "switch", description: "Access or top-of-rack switch." },
  { key: "router-1u", group: "Networking", label: "Router · 1U", name: "Router", type: "router", heightU: 1, icon: "router", description: "WAN edge or core router." },
  { key: "firewall-1u", group: "Networking", label: "Firewall · 1U", name: "Firewall", type: "firewall", heightU: 1, icon: "router", description: "Security appliance at the network edge." },
  { key: "patch-panel", group: "Networking", label: "Patch panel", name: "Patch panel", type: "patch panel", heightU: 1, icon: "switch", description: "Document structured cabling." },
  { key: "fiber-enclosure", group: "Networking", label: "Fiber enclosure · 1U", name: "Fiber enclosure", type: "fiber enclosure", heightU: 1, icon: "cable", description: "Terminate and splice fiber runs." },
  { key: "ups", group: "Power & management", label: "UPS · 2U", name: "Rackmount UPS", type: "UPS", heightU: 2, icon: "bolt", description: "Reserve space for protected power." },
  { key: "rackmount-pdu", group: "Power & management", label: "Horizontal PDU · 1U", name: "Horizontal rackmount PDU", type: "rackmount PDU", heightU: 1, icon: "bolt", description: "A rackmount power strip." },
  { key: "kvm-switch", group: "Power & management", label: "KVM switch · 1U", name: "KVM switch", type: "KVM switch", heightU: 1, icon: "switch", description: "Share one console across servers." },
  { key: "kvm-console", group: "Power & management", label: "KVM console", name: "Rack KVM console", type: "KVM console", heightU: 1, icon: "devices", description: "Map a slide-out local console." },
  { key: "console-server", group: "Power & management", label: "Console server · 1U", name: "Console server", type: "console server", heightU: 1, icon: "devices", description: "Out-of-band serial access." },
  { key: "cable-manager-1u", group: "Cabling & accessories", label: "Cable manager · 1U", name: "Horizontal cable manager", type: "cable manager", heightU: 1, icon: "cable", description: "Guide patch cords across the rack." },
  { key: "cable-manager-2u", group: "Cabling & accessories", label: "Cable manager · 2U", name: "Horizontal cable manager", type: "cable manager", heightU: 2, icon: "cable", description: "Extra room for dense cable runs." },
  { key: "brush-panel", group: "Cabling & accessories", label: "Brush panel", name: "Brush panel", type: "brush panel", heightU: 1, icon: "cable", description: "Pass cables through a tidy opening." },
  { key: "blanking-panel", group: "Cabling & accessories", label: "Blanking panel", name: "Blanking panel", type: "blanking panel", heightU: 1, icon: "rack", description: "Fill an unused unit for airflow." },
  { key: "rack-shelf", group: "Cabling & accessories", label: "Fixed shelf", name: "Fixed rack shelf", type: "rack shelf", heightU: 2, icon: "rack", description: "Support loose or non-rackmount gear." },
  { key: "fan-panel", group: "Cabling & accessories", label: "Fan panel", name: "Rack fan panel", type: "fan panel", heightU: 1, icon: "activity", description: "Add ventilation equipment." },
  { key: "rack-drawer", group: "Cabling & accessories", label: "Rack drawer", name: "Rack drawer", type: "rack drawer", heightU: 2, icon: "rack", description: "Store tools and small parts." },
  { key: "custom", group: "Cabling & accessories", label: "Custom rack item", name: "Custom rack item", type: "rack accessory", heightU: 1, icon: "cube", description: "Name and size anything else." },
];
const passiveRackTypes = new Set(["cable manager", "brush panel", "blanking panel", "rack shelf", "patch panel", "fiber enclosure", "rackmount pdu", "fan panel", "rack drawer", "rack accessory"]);
const cableableRackTypes = new Set(["patch panel", "fiber enclosure", "rackmount pdu"]);
const isPassiveRackItem = (device) => passiveRackTypes.has(deviceType(device));
const isRackItem = (device) => Boolean(device?.rackItem);
const isRackEquipment = (device) => isRackItem(device) || isPassiveRackItem(device);
const demoData = () => {
  const now = Date.now();
  const racks = [
    {
      id: "r1",
      name: "Main rack",
      site: "Home lab",
      room: "Server room",
      heightU: 24,
      powerCapacityWatts: 2200,
      notes: "Primary network and compute rack",
    },
    {
      id: "r2",
      name: "Network cabinet",
      site: "Home lab",
      room: "Utility closet",
      heightU: 12,
      powerCapacityWatts: 900,
      notes: "Patch and gateway equipment",
    },
  ];
  const devices = [
    {
      id: "d1",
      name: "core-switch-01",
      hostname: "core-switch-01",
      ip: "192.168.1.2",
      vlanId: "v1",
      mac: "6C:1A:6F:12:34:01",
      vendor: "Ubiquiti",
      model: "USW Pro 24",
      type: "switch",
      status: "online",
      rackId: "r1",
      rackUnit: 20,
      rackHeightU: 1,
      powerDrawWatts: 42,
      source: "demo",
      lastSeenAt: new Date(now - 120000).toISOString(),
      ports: [22, 80, 443],
      services: ["ssh", "http", "https"],
      notes: "Core aggregation switch",
    },
    {
      id: "d2",
      name: "compute-node-01",
      hostname: "compute-node-01",
      ip: "192.168.1.10",
      vlanId: "v1",
      mac: "D8:5E:D3:1A:40:11",
      vendor: "Dell",
      model: "PowerEdge R740",
      type: "server",
      status: "online",
      rackId: "r1",
      rackUnit: 15,
      rackHeightU: 2,
      powerDrawWatts: 325,
      source: "demo",
      lastSeenAt: new Date(now - 180000).toISOString(),
      ports: [22, 443],
      services: ["ssh", "https"],
      notes: "Proxmox cluster node",
    },
    {
      id: "d3",
      name: "nas-primary",
      hostname: "nas-primary",
      ip: "192.168.1.20",
      vlanId: "v1",
      mac: "D8:5E:D3:1A:40:22",
      vendor: "Synology",
      model: "RS1221+",
      type: "storage",
      status: "online",
      rackId: "r1",
      rackUnit: 11,
      rackHeightU: 2,
      powerDrawWatts: 112,
      source: "demo",
      lastSeenAt: new Date(now - 300000).toISOString(),
      ports: [80, 443, 5000],
      services: ["http", "https"],
      notes: "Shared storage and backups",
    },
    {
      id: "d4",
      name: "gateway-01",
      hostname: "gateway-01",
      ip: "192.168.1.1",
      vlanId: "v1",
      mac: "74:83:C2:8E:22:50",
      vendor: "Ubiquiti",
      model: "UDM Pro",
      type: "router",
      status: "online",
      rackId: "r2",
      rackUnit: 10,
      rackHeightU: 1,
      powerDrawWatts: 38,
      source: "demo",
      lastSeenAt: new Date(now - 110000).toISOString(),
      ports: [53, 80, 443],
      services: ["dns", "https"],
      notes: "Primary gateway",
    },
    {
      id: "d5",
      name: "patch-panel-a",
      hostname: "",
      ip: "",
      mac: "",
      vendor: "",
      model: "24 port",
      type: "patch panel",
      status: "unknown",
      rackId: "r2",
      rackUnit: 12,
      rackHeightU: 1,
      powerDrawWatts: 0,
      rackItem: true,
      source: "demo",
      lastSeenAt: null,
      ports: [],
      services: [],
      notes: "Structured cabling",
    },
    {
      id: "d7",
      name: "patch-panel-core",
      model: "24-port copper",
      type: "patch panel",
      status: "unknown",
      rackId: "r1",
      rackUnit: 23,
      rackHeightU: 1,
      powerDrawWatts: 0,
      rackItem: true,
      source: "demo",
      ports: [],
      services: [],
      notes: "Core structured cabling",
    },
    {
      id: "d8",
      name: "rack-ups-01",
      vendor: "APC",
      model: "Smart-UPS",
      type: "UPS",
      status: "online",
      rackId: "r1",
      rackUnit: 2,
      rackHeightU: 2,
      powerDrawWatts: 45,
      source: "demo",
      ports: [],
      services: [],
      notes: "Protected power for core equipment",
    },
    {
      id: "d9",
      name: "Horizontal cable manager",
      type: "cable manager",
      status: "unknown",
      rackId: "r1",
      rackUnit: 21,
      rackHeightU: 1,
      powerDrawWatts: 0,
      rackItem: true,
      source: "demo",
      ports: [],
      services: [],
      notes: "Routes patch cords below the patch panel",
    },
    {
      id: "d6",
      name: "lab-mini-02",
      hostname: "lab-mini-02",
      ip: "192.168.20.32",
      vlanId: "v2",
      mac: "98:FA:9B:22:10:02",
      vendor: "Lenovo",
      model: "ThinkCentre Tiny",
      type: "server",
      status: "offline",
      rackId: null,
      rackUnit: null,
      rackHeightU: 1,
      powerDrawWatts: 35,
      source: "demo",
      lastSeenAt: new Date(now - 86400000).toISOString(),
      ports: [22],
      services: ["ssh"],
      notes: "",
    },
  ];
  const cables = [
    {
      id: "c1",
      label: "C-001",
      fromDeviceId: "d4",
      fromPort: "LAN 1",
      toDeviceId: "d1",
      toPort: "Port 1",
      type: "Cat6A",
      color: "green",
      notes: "Gateway uplink",
    },
    {
      id: "c2",
      label: "C-002",
      fromDeviceId: "d1",
      fromPort: "Port 5",
      toDeviceId: "d2",
      toPort: "NIC 1",
      type: "Cat6A",
      color: "blue",
      notes: "",
    },
    {
      id: "c3",
      label: "C-003",
      fromDeviceId: "d1",
      fromPort: "Port 6",
      toDeviceId: "d3",
      toPort: "LAN 1",
      type: "Cat6A",
      color: "blue",
      notes: "",
    },
    {
      id: "c4",
      label: "C-004",
      fromDeviceId: "d7",
      fromPort: "Jack 24",
      toDeviceId: "d1",
      toPort: "Port 24",
      type: "Cat6A",
      color: "green",
      notes: "Patch panel uplink",
    },
    {
      id: "c5",
      label: "P-001",
      fromDeviceId: "d8",
      fromPort: "Outlet 1",
      toDeviceId: "d2",
      toPort: "PSU 1",
      type: "Power",
      color: "amber",
      notes: "Protected server power",
    },
  ];
  const vlans = [
    {
      id: "v1",
      number: 1,
      name: "Management",
      subnet: "192.168.1.0/24",
      gateway: "192.168.1.1",
      site: "Home lab",
      notes: "Core infrastructure",
    },
    {
      id: "v2",
      number: 20,
      name: "Services",
      subnet: "192.168.20.0/24",
      gateway: "192.168.20.1",
      site: "Home lab",
      notes: "Application hosts",
    },
    {
      id: "v3",
      number: 30,
      name: "IoT",
      subnet: "192.168.30.0/24",
      gateway: "192.168.30.1",
      site: "Home lab",
      notes: "Isolated devices",
    },
  ];
  const agents = [
    {
      id: "a1",
      name: "homelab-probe",
      hostname: "lab-mini-01",
      os: "linux",
      platform: "linux",
      arch: "amd64",
      version: "0.4.0",
      installType: "systemd",
      networks: ["192.168.1.0/24", "192.168.20.0/24"],
      scanInterval: "15m",
      updateCheckInterval: "2m0s",
      updateStatusAt: new Date(now - 110000).toISOString(),
      updateEnabled: true,
      updateState: "succeeded",
      autoUpdate: true,
      desiredVersion: null,
      lastUpdateAt: new Date(now - 2 * 86400000).toISOString(),
      status: "online",
      lastSeenAt: new Date(now - 110000).toISOString(),
      lastIp: "192.168.1.15",
      scanCidrs: ["192.168.1.0/24", "192.168.20.0/24"],
    },
  ];
  const serviceLogs = [
    {
      id: "l1",
      deviceId: "d2",
      title: "Firmware update",
      details: "Updated BIOS and remote management firmware.",
      performedAt: new Date(now - 7 * 86400000).toISOString(),
      nextDueAt: null,
    },
    {
      id: "l2",
      deviceId: "d3",
      title: "Drive health check",
      details: "All drives healthy.",
      performedAt: new Date(now - 14 * 86400000).toISOString(),
      nextDueAt: null,
    },
  ];
  return {
    devices,
    racks,
    cables,
    vlans,
    agents,
    serviceLogs,
    summary: {
      devices: { total: devices.filter((d) => !d.rackItem).length, online: 4, offline: 1, unknown: 1 },
      agents: { total: 1, online: 1 },
      racks: { total: 2, occupiedUnits: 7, totalUnits: 36 },
      cables: { total: 3 },
      vlans: { total: 3 },
      power: { drawWatts: 552, capacityWatts: 3100 },
    },
  };
};
function emptyBackupData() {
  return { profiles: [], targets: [], switches: [], snapshots: {}, previews: {}, selectedKey: null,
    selectedSnapshotId: null, tab: "devices", search: "", filter: "all", loading: false,
    historyLoading: false, error: null, forbidden: false, requestingTargetIds: new Set(),
    loadRevision: 0, historyRevision: 0, statusRefreshPending: false, statusRefreshedAt: 0 };
}
const state = {
  page: "overview",
  data: demoData(),
  demo: false,
  apiError: false,
  loading: true,
  needsAuth: false,
  authOptions: null,
  authUser: null,
  authView: "login",
  authMethod: "local",
  tenancy: null,
  selectedTenantId: null,
  selectedSiteId: "all",
  tenantVlans: [],
  siteLoading: false,
  noWorkspaceAccess: false,
  passkeys: [],
  securityLoading: false,
  tlsSettings: null,
  tlsLoading: false,
  tlsError: null,
  tlsModeChoice: null,
  tlsPollTimer: null,
  tlsTrust: null,
  tlsTrustLoading: false,
  search: "",
  filter: "all",
  healthGroup: "network",
  healthStatus: "all",
  healthRefreshedAt: null,
  healthRefreshing: false,
  selectedRackId: null,
  selectedCableId: null,
  cableMapSearch: "",
  rackPlacingDeviceId: null,
  rackDraggingDeviceId: null,
  selectedDeviceId: null,
  selectedAgentId: null,
  selectedSwitchIp: null,
  topologyExpanded: { neighbors: false, interfaces: false, fdb: false },
  topologyInterfaceSearch: "",
  topologyInterfaceFilter: "all",
  agentTopologies: {},
  topologyLoading: false,
  observedTopology: null,
  observedLoading: false,
  selectedObservedSwitchIp: null,
  observedPage: 0,
  topologyLayouts: {},
  topologyShowUnconnected: false,
  topologyFilters: { type: "all", subnet: "all", vlan: "all" },
  topologyCableId: null,
  topologyDeviceId: null,
  topologySaveState: "",
  topologyZoom: 1,
  topologyZoomAuto: true,
  topologyFullscreen: false,
  agentActivity: {},
  activityFilter: "all",
  activityExpanded: false,
  agentReleases: [],
  backupData: emptyBackupData(),
  releaseLoading: false,
  releaseError: null,
  releasesLoaded: false,
  demoAgentConfigs: {},
  modal: null,
  mobileOpen: false,
  accountMenuOpen: null,
  toast: null,
};
const navPrimary = [
  ["overview", "grid", "Overview"],
  ["health", "heatmap", "Health"],
  ["racks", "rack", "Racks"],
  ["devices", "devices", "Devices"],
  ["cables", "cable", "Cables"],
  ["topology", "topology", "Topology"],
  ["network", "network", "Network"],
  ["backups", "backup", "Backups"],
  ["agents", "agent", "Agents"],
  ["sites", "location", "Sites"],
];
async function api(path, options = {}) {
  const { tenantScoped = true, tenantId, ...fetchOptions } = options;
  const activeTenant = tenantId || (tenantScoped ? state.selectedTenantId : null);
  const target = new URL(`${API_BASE}${path}`, location.href);
  if (target.protocol !== "https:")
    throw new Error("Patchnest requires HTTPS. Open the secure app URL to connect.");
  const response = await fetch(target, {
    ...fetchOptions,
    credentials: API_BASE ? "include" : "same-origin",
    cache: "no-store",
    headers: {
      ...(fetchOptions.body ? { "Content-Type": "application/json" } : {}),
      ...(activeTenant ? { "X-Patchnest-Tenant-ID": activeTenant } : {}),
      ...(fetchOptions.headers || {}),
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(
      body.error || body.message || `Request failed (${response.status})`,
    );
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}
function sampleAgentTopology() {
  return {
    total: 1,
    switches: [{
      ip: "192.168.1.2",
      systemName: "core-switch-01",
      systemDescription: "Sample managed switch",
      vendor: "Ubiquiti",
      model: "USW Pro 24",
      serial: "DEMO-SW-001",
      sysObjectId: "1.3.6.1.4.1.41112.1.5",
      systemLocation: "Main rack",
      observedAt: new Date(Date.now() - 120000).toISOString(),
      interfaces: [
        { ifIndex: 1, name: "Gi1/0/1", alias: "Gateway uplink", operStatus: "up", speedBps: 1000000000 },
        { ifIndex: 5, name: "Gi1/0/5", alias: "Compute node", operStatus: "up", speedBps: 1000000000 },
        { ifIndex: 12, name: "Gi1/0/12", alias: "Storage", operStatus: "up", speedBps: 1000000000 },
      ],
      neighbors: [
        { protocol: "lldp", localIfIndex: 1, localPort: "Gi1/0/1", remoteSystemName: "gateway-01", remotePortId: "LAN 1", remoteMgmtIp: "192.168.1.1" },
        { protocol: "lldp", localIfIndex: 5, localPort: "Gi1/0/5", remoteSystemName: "compute-node-01", remotePortId: "eno1", remoteMgmtIp: "192.168.1.10" },
      ],
      fdb: [
        { mac: "74:83:C2:8E:22:50", bridgePort: 1, ifIndex: 1, vlan: 10 },
        { mac: "D8:5E:D3:1A:40:11", bridgePort: 5, ifIndex: 5, vlan: 20 },
      ],
    }],
  };
}
async function loadObservedTopology() {
  const tenantId = state.selectedTenantId;
  const siteId = state.selectedSiteId;
  if (state.demo) {
    const sample = sampleAgentTopology().switches[0];
    state.observedTopology = {
      switches: [{ ...sample, displayName: sample.systemName, siteId: "demo-main", agentName: "Sample agent" }],
      links: sample.neighbors.map((neighbor, index) => ({
        id: `demo-neighbor-${index}`, sourceIp: sample.ip, sourceName: sample.systemName,
        sourceDeviceId: "d1", localPort: neighbor.localPort,
        remoteName: neighbor.remoteSystemName, remoteMgmtIp: neighbor.remoteMgmtIp,
        remotePort: neighbor.remotePortId, remoteDeviceId: index === 0 ? "d4" : "d2",
        protocol: neighbor.protocol, confidence: "neighbor", observedAt: sample.observedAt,
      })),
    };
    if (state.page === "cables") render();
    return;
  }
  state.observedLoading = true;
  if (state.page === "cables") render();
  try {
    const [result, cables] = await Promise.all([
      api(`/api/topology/observed${siteQuery()}`),
      api(`/api/cables${siteQuery()}`),
    ]);
    if (tenantId === state.selectedTenantId && siteId === state.selectedSiteId) {
      state.observedTopology = result;
      state.data.cables = cables.items || [];
      if (state.data.summary?.cables) state.data.summary.cables.total = state.data.cables.length;
    }
  } catch (err) {
    if (tenantId === state.selectedTenantId && siteId === state.selectedSiteId)
      state.observedTopology = { switches: [], links: [], error: err.message };
  } finally {
    if (tenantId === state.selectedTenantId && siteId === state.selectedSiteId) {
      state.observedLoading = false;
      if (state.page === "cables") render();
    }
  }
}
async function loadAgentTopology(id) {
  if (!id) return;
  if (state.demo) {
    state.agentTopologies[id] = sampleAgentTopology();
    if (!state.modal) render();
    return;
  }
  state.topologyLoading = true;
  if (!state.modal) render();
  try {
    state.agentTopologies[id] = await api(`/api/agents/${encodeURIComponent(id)}/topology`);
  } catch (err) {
    state.agentTopologies[id] = { switches: [], total: 0, error: err.message };
  } finally {
    state.topologyLoading = false;
    if (!state.modal) render();
  }
}
async function loadAgentActivity(id) {
  if (!id) return;
  const previous = state.agentActivity[id] || { events: [], runs: [] };
  if (state.demo) {
    const now = new Date().toISOString();
    state.agentActivity[id] = { events: [
      { id: "sample-report", at: now, level: "info", category: "discovery", message: "Discovery report accepted: 3 hosts and 1 switch." },
      { id: "sample-switch", at: now, level: "info", category: "switch", targetIp: "192.168.1.2", message: "Switch responded to SNMP and reported interfaces and neighbors." },
    ], runs: [{ id: "sample-run", receivedAt: now, hostCount: 3, switchCount: 1 }], loading: false };
    if (!state.modal) render();
    return;
  }
  state.agentActivity[id] = { ...previous, loading: true, error: null };
  if (!state.modal) render();
  const [eventsResult, runsResult] = await Promise.allSettled([
    api(`/api/agents/${encodeURIComponent(id)}/events?limit=100`),
    api(`/api/agents/${encodeURIComponent(id)}/runs`),
  ]);
  const errors = [];
  const events = eventsResult.status === "fulfilled" ? eventsResult.value.items || [] : previous.events;
  const runs = runsResult.status === "fulfilled" ? runsResult.value.items || [] : previous.runs;
  if (eventsResult.status === "rejected") errors.push(`Events: ${eventsResult.reason?.message || eventsResult.reason}`);
  if (runsResult.status === "rejected") errors.push(`Scans: ${runsResult.reason?.message || runsResult.reason}`);
  state.agentActivity[id] = { events, runs, total: eventsResult.status === "fulfilled" ? eventsResult.value.total : previous.total,
    loading: false, error: errors.join(" · ") || null,
    loadedAt: new Date().toISOString() };
  if (!state.modal) render();
}
async function loadAgentStatus() {
  if (state.demo) { render(); return; }
  const tenantId = state.selectedTenantId;
  const siteId = state.selectedSiteId;
  try {
    const result = await api(`/api/agents${siteQuery()}`);
    if (tenantId === state.selectedTenantId && siteId === state.selectedSiteId) {
      state.data.agents = result.items || [];
      render();
    }
  } catch (err) {
    notify(`Agent status could not be refreshed: ${err.message}`, true);
  }
}
async function loadAgentReleases(force = false) {
  if (state.releasesLoaded && !force) return;
  if (state.demo) {
    const base = "https://github.com/drakkcoil/Patchnest/releases/download/v0.6.0/";
    state.agentReleases = [{ version: "0.6.0", tag: "v0.6.0", url: "https://github.com/drakkcoil/Patchnest/releases/tag/v0.6.0", assets: {
      "Patchnest-Agent-Setup-amd64.exe": `${base}Patchnest-Agent-Setup-amd64.exe`,
      "Patchnest-Agent-Setup-arm64.exe": `${base}Patchnest-Agent-Setup-arm64.exe`,
      "install-linux.sh": `${base}install-linux.sh`,
      "patchnest-agent-linux-amd64": `${base}patchnest-agent-linux-amd64`,
      "patchnest-agent-linux-arm64": `${base}patchnest-agent-linux-arm64`,
      "LICENSE": `${base}LICENSE`,
      "SHA256SUMS": `${base}SHA256SUMS`,
    } }];
    state.releasesLoaded = true;
    render();
    return;
  }
  state.releaseLoading = true;
  state.releaseError = null;
  render();
  try {
    const result = await api("/api/agent-releases");
    state.agentReleases = result.items || [];
    state.releasesLoaded = true;
  } catch (err) {
    state.releaseError = err.message;
    state.releasesLoaded = false;
  } finally {
    state.releaseLoading = false;
    render();
  }
}
async function loadBackups() {
  const tenantId = state.selectedTenantId;
  const siteId = state.selectedSiteId;
  const backup = state.backupData;
  const revision = ++backup.loadRevision;
  const isCurrent = () => state.backupData === backup && state.selectedTenantId === tenantId &&
    state.selectedSiteId === siteId && revision === backup.loadRevision;
  if (state.demo) {
    backup.switches = sampleAgentTopology().switches.map((device) => ({ ...device,
      agentId: "a1", siteId: "demo-main", displayName: device.systemName }));
    backup.error = null;
    backup.loading = false;
    if (!backup.selectedKey) backup.selectedKey = "a1:192.168.1.2";
    if (state.page === "backups") render();
    return;
  }
  backup.loading = true;
  backup.error = null;
  if (state.page === "backups") render();
  try {
    const [summary, observed] = await Promise.all([
      api("/api/config-backups"),
      api(`/api/topology/observed${siteQuery()}`),
    ]);
    if (!isCurrent()) return;
    backup.profiles = summary.profiles || [];
    backup.targets = summary.targets || [];
    backup.switches = observed.switches || [];
    backup.forbidden = false;
    backup.statusRefreshedAt = Date.now();
    const devices = backupDevices(backup, state.data.agents)
      .filter((device) => siteId === "all" || device.siteId === siteId);
    if (!devices.some((device) => device.key === backup.selectedKey)) {
      backup.selectedKey = devices[0]?.key || null;
      backup.selectedSnapshotId = null;
    }
    const selected = devices.find((device) => device.key === backup.selectedKey);
    if (selected?.target) void loadBackupHistory(selected.target.id);
  } catch (err) {
    if (!isCurrent()) return;
    backup.forbidden = err.status === 403;
    backup.error = backup.forbidden ? null : err.message;
  } finally {
    if (isCurrent()) {
      backup.loading = false;
      if (state.page === "backups") render();
    }
  }
}
function backupStatusVisible() {
  return state.page === "backups" && !state.demo && !state.loading && !state.needsAuth &&
    !state.noWorkspaceAccess && !state.modal && !state.mobileOpen && !state.accountMenuOpen &&
    document.visibilityState === "visible";
}
function renderBackupView() {
  return renderConfigBackups({ backup: state.backupData, agents: state.data.agents,
    sites: state.tenancy?.sites || [], siteId: state.selectedSiteId, esc, svg, dateAgo, pageHeader });
}
function renderBackupProgress() {
  const view = document.getElementById("backup-view");
  if (!view || !backupStatusVisible()) return;
  const active = document.activeElement;
  let focusSelector;
  if (view.contains(active)) {
    const attribute = ["id", "data-backup-device", "data-backup-snapshot", "data-action"]
      .find((name) => active.hasAttribute(name));
    if (attribute) {
      focusSelector = `[${attribute}="${CSS.escape(active.getAttribute(attribute))}"]`;
      for (const name of ["data-id", "data-key", "data-tab", "data-filter"]) {
        if (active.hasAttribute(name)) focusSelector += `[${name}="${CSS.escape(active.getAttribute(name))}"]`;
      }
    }
  }
  const selection = active?.id === "backup-search" ? [active.selectionStart, active.selectionEnd] : null;
  const scroll = [".backup-device-rows", ".backup-code"].map((selector) => {
    const area = view.querySelector(selector);
    return [selector, area?.scrollTop || 0, area?.scrollLeft || 0];
  });
  const outerScroll = window.scrollY;
  view.innerHTML = renderBackupView();
  for (const [selector, top, left] of scroll) {
    const area = view.querySelector(selector);
    if (area) { area.scrollTop = top; area.scrollLeft = left; }
  }
  const control = focusSelector && view.querySelector(focusSelector);
  if (control && !control.disabled) {
    control.focus({ preventScroll: true });
    if (selection) control.setSelectionRange(...selection);
  }
  if (window.scrollY !== outerScroll) window.scrollTo(0, outerScroll);
}
async function refreshBackupStatuses({ force = false } = {}) {
  const backup = state.backupData;
  if (!backupStatusVisible() || backup.loading || backup.forbidden || backup.statusRefreshPending ||
      backup.requestingTargetIds.size) return;
  const visibleTargets = () => backup.targets.filter((target) => state.selectedSiteId === "all" || target.siteId === state.selectedSiteId);
  const previous = visibleTargets();
  if (!force && !previous.some(backupInProgress) && Date.now() - backup.statusRefreshedAt < 15000) return;
  const revision = backup.loadRevision;
  const siteId = state.selectedSiteId;
  const tenantId = state.selectedTenantId;
  const isCurrent = () => state.backupData === backup && state.selectedSiteId === siteId &&
    state.selectedTenantId === tenantId && backup.loadRevision === revision && backupStatusVisible();
  backup.statusRefreshPending = true;
  try {
    const result = await api("/api/config-backups/targets", { signal: AbortSignal.timeout(10000) });
    if (!isCurrent()) return;
    backup.targets = result.targets || [];
    const next = visibleTargets();
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    const selected = backupDevices(backup, state.data.agents).find((device) => device.key === backup.selectedKey);
    const target = selected?.target;
    const prior = previous.find((item) => item.id === target?.id);
    if (target?.lastSuccessAt && (target.lastSuccessAt !== prior?.lastSuccessAt ||
        target.snapshotCount !== prior?.snapshotCount)) {
      void loadBackupHistory(target.id, { background: true });
    }
    renderBackupProgress();
  } catch (err) {
    if (isCurrent() && err.status === 403) {
      backup.forbidden = true;
      renderBackupProgress();
    }
  } finally {
    backup.statusRefreshPending = false;
    backup.statusRefreshedAt = Date.now();
  }
}
async function loadBackupHistory(targetId, { background = false } = {}) {
  const tenantId = state.selectedTenantId;
  const backup = state.backupData;
  const selectedKey = backup.selectedKey;
  const revision = ++backup.historyRevision;
  const isCurrent = () => tenantId === state.selectedTenantId && state.backupData === backup &&
    backup.selectedKey === selectedKey && backup.historyRevision === revision;
  if (!background) {
    backup.historyLoading = true;
    if (state.page === "backups") render();
  }
  try {
    const result = await api(`/api/config-backups/targets/${encodeURIComponent(targetId)}/snapshots`);
    if (!isCurrent()) return;
    backup.snapshots[targetId] = result.items || [];
    if (!backup.snapshots[targetId].some((snapshot) => snapshot.id === backup.selectedSnapshotId)) {
      backup.selectedSnapshotId = backup.snapshots[targetId][0]?.id || null;
    }
    if (backup.selectedSnapshotId) void loadBackupPreview(backup.selectedSnapshotId, { background });
  } catch (err) {
    if (isCurrent() && !background) backup.error = `Backup history: ${err.message}`;
  } finally {
    if (isCurrent()) {
      backup.historyLoading = false;
      if (background) renderBackupProgress();
      else if (state.page === "backups") render();
    }
  }
}
async function loadBackupPreview(snapshotId, { background = false } = {}) {
  const tenantId = state.selectedTenantId;
  const backup = state.backupData;
  if (backup.previews[snapshotId]) return;
  try {
    backup.previews[snapshotId] = await api(`/api/config-backups/snapshots/${encodeURIComponent(snapshotId)}`);
  } catch (err) {
    if (tenantId === state.selectedTenantId && state.backupData === backup && backup.selectedSnapshotId === snapshotId)
      backup.error = `Configuration preview: ${err.message}`;
  } finally {
    if (tenantId === state.selectedTenantId && state.backupData === backup && backup.selectedSnapshotId === snapshotId) {
      if (background) renderBackupProgress();
      else if (state.page === "backups") render();
    }
  }
}
async function downloadBackupRaw(snapshotId) {
  const target = new URL(`${API_BASE}/api/config-backups/snapshots/${encodeURIComponent(snapshotId)}/raw`, location.href);
  if (target.protocol !== "https:") throw new Error("Open Patchnest over HTTPS before downloading a backup.");
  const response = await fetch(target, { credentials: API_BASE ? "include" : "same-origin", cache: "no-store",
    headers: state.selectedTenantId ? { "X-Patchnest-Tenant-ID": state.selectedTenantId } : {} });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || body.message || `Download failed (${response.status})`);
  }
  const content = await response.blob();
  const url = URL.createObjectURL(content);
  const link = document.createElement("a");
  link.href = url;
  link.download = `patchnest-switch-config-${snapshotId}.txt`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function siteQuery() {
  return state.selectedSiteId && state.selectedSiteId !== "all"
    ? `?siteId=${encodeURIComponent(state.selectedSiteId)}`
    : "";
}
function siteName(id) {
  return state.tenancy?.sites?.find((site) => site.id === id)?.name || "Unassigned site";
}
function activeSite() {
  return state.tenancy?.sites?.find((site) => site.id === state.selectedSiteId) || null;
}
async function loadTenancy() {
  const first = await api("/api/tenancy/context", { tenantScoped: false });
  const tenants = first.tenants || (first.tenant ? [first.tenant] : []);
  const preferred = state.selectedTenantId || localStorage.getItem("patchnest_tenant_id");
  const selected = tenants.some((tenant) => tenant.id === preferred)
    ? preferred : first.tenant?.id || tenants[0]?.id || null;
  const context = selected && selected !== first.tenant?.id
    ? await api("/api/tenancy/context", { tenantId: selected }) : first;
  state.tenancy = context;
  state.selectedTenantId = selected;
  if (selected) localStorage.setItem("patchnest_tenant_id", selected);
  const savedSite = selected ? localStorage.getItem(`patchnest_site_${selected}`) : null;
  if (!context.sites?.some((site) => site.id === state.selectedSiteId)) {
    state.selectedSiteId = context.sites?.some((site) => site.id === savedSite) ? savedSite : "all";
  }
  state.noWorkspaceAccess = context.mode === "managed" && !context.tenant;
  return context;
}
async function loadAll(silent = false) {
  const previousTenantId = state.selectedTenantId;
  if (!silent) {
    state.loading = true;
    render();
  }
  try {
    const auth = await api("/api/auth/check");
    state.authUser = auth.user || null;
    const context = await loadTenancy();
    if (previousTenantId && previousTenantId !== state.selectedTenantId)
      state.backupData = emptyBackupData();
    if (context.mode === "managed" && !context.tenant) {
      state.demo = false;
      state.apiError = false;
      state.needsAuth = false;
      return;
    }
    const keys = [
      "summary",
      "devices",
      "racks",
      "cables",
      "vlans",
      "agents",
      "service-logs",
    ];
    const results = await Promise.all(keys.map((k) => api(`/api/${k}${siteQuery()}`)));
    const data = {};
    keys.forEach(
      (key, i) =>
        (data[key] = key === "summary" ? results[i] : results[i].items || []),
    );
    data.serviceLogs = data["service-logs"];
    delete data["service-logs"];
    state.tenantVlans = state.selectedSiteId === "all"
      ? data.vlans : (await api("/api/vlans")).items || [];
    state.data = data;
    state.healthRefreshedAt = Date.now();
    state.demo = false;
    state.apiError = false;
    state.needsAuth = false;
    if (!byId(state.selectedRackId, data.racks))
      state.selectedRackId = data.racks[0]?.id || null;
    if (!byId(state.selectedDeviceId, data.devices))
      state.selectedDeviceId = data.devices[0]?.id || null;
    if (!byId(state.selectedAgentId, data.agents))
      state.selectedAgentId = data.agents[0]?.id || null;
  } catch (err) {
    if (err.status === 401) {
      state.needsAuth = true;
      state.demo = false;
      state.apiError = false;
      state.authUser = null;
      state.tenancy = null;
      state.selectedTenantId = null;
      state.noWorkspaceAccess = false;
      try {
        state.authOptions = await api("/api/auth/options");
        state.authView = state.authOptions.setupRequired ? "setup" : "login";
        state.authMethod = state.authOptions.methods?.local === false && state.authOptions.methods?.ldap ? "ldap" : "local";
      } catch {
        state.authOptions = null;
      }
    } else if (!silent || !state.demo) {
      state.data = demoData();
      state.tenantVlans = state.data.vlans;
      for (const key of ["racks", "devices", "cables", "vlans", "agents", "serviceLogs"]) {
        for (const item of state.data[key] || []) {
          item.siteId ||= "demo-main";
          item.siteName ||= "Home lab";
        }
      }
      state.tenancy = {
        mode: "private",
        tenant: { id: "demo", name: "Preview workspace" },
        tenants: [{ id: "demo", name: "Preview workspace", role: "owner" }],
        sites: [{ id: "demo-main", name: "Home lab", location: "Main site", agentCount: state.data.agents.length, deviceCount: state.data.devices.filter((d) => !isRackItem(d)).length }],
        canCreateTenant: false,
      };
      state.selectedTenantId = "demo";
      state.selectedSiteId = "all";
      state.noWorkspaceAccess = false;
      state.demo = true;
      state.apiError = true;
      state.needsAuth = false;
      if (!state.selectedRackId) state.selectedRackId = "r1";
      if (!state.selectedDeviceId) state.selectedDeviceId = "d1";
      if (!state.selectedAgentId) state.selectedAgentId = "a1";
    }
  } finally {
    state.loading = false;
    render();
    if (!state.noWorkspaceAccess && state.page === "settings") {
      void loadSecurity();
      void loadTlsSettings();
      void loadTlsTrust();
    }
    if (!state.noWorkspaceAccess && state.page === "agents") void loadTlsTrust();
    if (!state.noWorkspaceAccess && state.page === "agents" && state.selectedAgentId)
      void loadAgentTopology(state.selectedAgentId);
    if (!state.noWorkspaceAccess && state.page === "agents" && state.selectedAgentId)
      void loadAgentActivity(state.selectedAgentId);
    if (!state.noWorkspaceAccess && state.page === "agents") void loadAgentReleases(true);
    if (!state.noWorkspaceAccess && state.page === "cables") void loadObservedTopology();
    if (!state.noWorkspaceAccess && state.page === "topology") void loadTopologyLayout();
    if (!state.noWorkspaceAccess && state.page === "backups") void loadBackups();
  }
}
function topologyScopeKey() {
  return state.selectedSiteId && state.selectedSiteId !== "all" ? state.selectedSiteId : "all";
}
async function loadTopologyLayout() {
  const key = topologyScopeKey();
  const tenantId = state.selectedTenantId;
  if (state.demo) {
    state.topologyLayouts[key] ||= { positions: {}, loaded: true };
  } else {
    let layout;
    try {
      const result = await api(`/api/topology/layout${siteQuery()}`);
      layout = { loaded: true, updatedAt: result.updatedAt,
        positions: Object.fromEntries((result.positions || []).map((item) => [item.deviceId, { x: item.x, y: item.y }])) };
    } catch (err) {
      layout = { loaded: true, positions: state.topologyLayouts[key]?.positions || {}, error: err.message };
    }
    if (tenantId !== state.selectedTenantId || key !== topologyScopeKey()) return;
    state.topologyLayouts[key] = layout;
    state.topologySaveState = layout.error ? "Saved layout could not be loaded" : "";
  }
  if (state.page !== "topology" || document.body.classList.contains("topology-dragging")) return;
  if (state.topologyZoomAuto && !state.modal) {
    render();
    fitTopology(true);
  } else renderTopologyKeepingScroll();
}
const statusLabel = (s) =>
  s === "online" ? "Online" : s === "offline" ? "Offline" : "Unknown";
function status(s) {
  const key = ["online", "offline"].includes(s) ? s : "unknown";
  return `<span class="status ${key}"><i class="status-dot"></i>${statusLabel(key)}</span>`;
}
function deviceStatus(d) {
  return isRackEquipment(d) ? `<span class="rack-item-tag">Rack item</span>` : status(d.status);
}
function deviceName(d) {
  return d?.nameOverride || d?.name || d?.hostname || d?.ip || "Unnamed device";
}
function deviceType(d) {
  return String(d?.type || "device").toLowerCase();
}
function deviceIcon(d) {
  const t = deviceType(d);
  if (t === "cable manager" || t === "brush panel" || t === "fiber enclosure") return "cable";
  if (t === "ups" || t === "rackmount pdu") return "bolt";
  if (t === "patch panel" || t === "kvm switch") return "switch";
  if (t === "firewall") return "router";
  if (["blanking panel", "rack shelf", "fan panel", "rack drawer", "rack accessory"].includes(t)) return "rack";
  return ["server", "switch", "router", "storage"].includes(t) ? t : "devices";
}
function deviceLabel(d) {
  return `<span class="name-cell"><span class="device-icon ${esc(deviceType(d))}">${svg(deviceIcon(d))}</span><span><strong>${esc(deviceName(d))}</strong><small>${esc(d.model || d.vendor || d.type || "Device")}</small></span></span>`;
}
function rackName(id) {
  return byId(id, state.data.racks)?.name || "Unassigned";
}
function statCard(label, value, meta, icon) {
  return `<article class="stat-card"><div class="stat-top"><span>${label}</span><span class="stat-icon">${svg(icon)}</span></div><div class="stat-number">${n(value)}</div><div class="stat-meta">${meta}</div></article>`;
}
function empty(title, body, action = "", icon = "cube") {
  return `<div class="empty"><div class="empty-icon">${svg(icon)}</div><strong>${esc(title)}</strong><p>${esc(body)}</p>${action}</div>`;
}
function pageHeader(kicker, title, subtitle, actions = "") {
  return `<div class="page-head"><div><p class="eyebrow">${esc(kicker)}</p><h1 class="page-title">${esc(title)}</h1><p class="page-subtitle">${esc(subtitle)}</p></div><div class="head-actions">${actions}</div></div>`;
}
function renderTenantControl() {
  const context = state.tenancy;
  if (!context || context.mode !== "managed") return "";
  const tenants = context.tenants || [];
  return `<div class="tenant-control"><label for="tenant-select">TENANT</label><div class="tenant-select-wrap">${svg("location", 18)}<select id="tenant-select" aria-label="Select tenant">${tenants.map((tenant) => `<option value="${esc(tenant.id)}" ${tenant.id === state.selectedTenantId ? "selected" : ""}>${esc(tenant.name)}</option>`).join("")}</select>${svg("down", 15)}</div>${context.canCreateTenant ? `<button type="button" class="tenant-add" data-action="new-tenant">${svg("plus", 15)} New tenant</button>` : ""}</div>`;
}
function renderSiteFilter(id = "site-filter") {
  const sites = state.tenancy?.sites || [];
  if (!sites.length) return "";
  return `<label class="site-filter" for="${esc(id)}"><span>${svg("location", 16)} Site</span><select id="${esc(id)}" aria-label="Filter by site"><option value="all" ${state.selectedSiteId === "all" ? "selected" : ""}>All sites</option>${sites.map((site) => `<option value="${esc(site.id)}" ${site.id === state.selectedSiteId ? "selected" : ""}>${esc(site.name)}</option>`).join("")}</select>${svg("down", 14)}</label>`;
}
function renderAccountControl(placement = "header") {
  const user = state.authUser;
  const name = user?.displayName || user?.username || (state.demo ? "Preview mode" : "Connecting");
  const detail = user ? (user.email || (user.username ? `@${user.username}` : "Signed in")) : (state.demo ? "Sample data" : "Checking account");
  const mobileIdentity = user?.username ? (user.username.includes("@") ? user.username : `@${user.username}`) : (user?.email || name);
  const parts = name.trim().split(/\s+/);
  const initials = parts.length > 1 ? parts.slice(0, 2).map((part) => part[0]).join("") : name.slice(0, 2);
  const label = user ? `Signed in as ${name}${user.email ? `, ${user.email}` : ""}. Open account menu` : `${name}. Open account menu`;
  const open = state.accountMenuOpen === placement;
  return `<div class="account-menu-wrap account-menu-wrap--${placement}${open ? " is-open" : ""}"><button type="button" class="account-control account-control--${placement}" data-action="account-menu-toggle" data-placement="${placement}" aria-label="${esc(label)}" title="${esc(label)}" aria-haspopup="menu" aria-expanded="${open}" aria-controls="account-menu-${placement}"><span class="account-control-avatar" aria-hidden="true">${esc(initials.toUpperCase())}</span><span class="account-control-copy"><strong>${esc(name)}</strong><small>${esc(detail)}</small><span class="account-control-mobile-id">${esc(mobileIdentity)}</span></span><span class="account-control-arrow">${svg("chevron", 14)}</span></button><div class="account-menu" id="account-menu-${placement}" ${open ? "" : "hidden"}><div class="account-menu-identity" aria-hidden="true"><strong>${esc(name)}</strong><small>${esc(detail)}</small></div><div role="menu" aria-label="Account actions"><button type="button" class="account-menu-item" role="menuitem" data-page="settings">${svg("settings", 17)}<span>Profile settings</span></button>${user ? `<button type="button" class="account-menu-item account-menu-item--signout" role="menuitem" data-action="auth-logout">${svg("exit", 17)}<span>Sign out</span></button>` : ""}</div></div></div>`;
}
function closeAccountMenu({ restoreFocus = false } = {}) {
  const placement = state.accountMenuOpen;
  if (!placement) return;
  state.accountMenuOpen = null;
  const wrap = document.querySelector(`.account-menu-wrap--${placement}`);
  wrap?.classList.remove("is-open");
  const toggle = wrap?.querySelector('[data-action="account-menu-toggle"]');
  toggle?.setAttribute("aria-expanded", "false");
  const menu = wrap?.querySelector(".account-menu");
  if (menu) menu.hidden = true;
  if (restoreFocus) toggle?.focus();
}
function toggleAccountMenu(placement) {
  if (state.accountMenuOpen === placement) {
    closeAccountMenu({ restoreFocus: true });
    return;
  }
  closeAccountMenu();
  const wrap = document.querySelector(`.account-menu-wrap--${placement}`);
  if (!wrap) return;
  state.accountMenuOpen = placement;
  wrap.classList.add("is-open");
  wrap.querySelector('[data-action="account-menu-toggle"]')?.setAttribute("aria-expanded", "true");
  const menu = wrap.querySelector(".account-menu");
  if (menu) menu.hidden = false;
  menu?.querySelector('[role="menuitem"]')?.focus();
}
function renderNoWorkspace() {
  const canCreate = Boolean(state.tenancy?.canCreateTenant);
  const user = state.authUser;
  const identity = user ? `<div class="workspace-access-identity"><span>Signed in as</span><strong>${esc(user.displayName || user.username || "Account")}</strong><small>${esc(user.email || user.username || "")}</small></div>` : "";
  return `<main class="workspace-access"><div class="workspace-access-brand"><span class="brand-mark">${svg("rack", 22)}</span><strong>PATCHNEST</strong></div><section class="workspace-access-card"><span class="workspace-access-icon">${svg("location", 30)}</span><p class="eyebrow">WORKSPACE ACCESS</p><h1>${canCreate ? "Create your first tenant." : "No tenant assigned yet."}</h1><p>${canCreate ? "Set up a separate workspace for each customer. Every site, agent, and inventory record stays inside its tenant." : "You are signed in, but your account has not been added to a tenant. Ask a tenant owner for an invitation code, then join below."}</p>${canCreate ? `<button class="btn primary" data-action="new-tenant">${svg("plus", 17)} Create tenant</button>` : `<form id="join-tenant-form" class="workspace-join-form"><label for="join-code">Invitation code</label><div><input id="join-code" name="code" autocomplete="off" required placeholder="Paste your invitation code"><button class="btn primary" type="submit">Join tenant</button></div></form>`}${identity}<button class="btn quiet" data-action="auth-logout">Sign out</button></section></main>${state.modal ? renderModal() : ""}${state.toast ? `<div class="toast ${state.toast.error ? "error" : ""}" role="status">${esc(state.toast.message)}</div>` : ""}`;
}
function render() {
  if (state.needsAuth) {
    app.innerHTML = renderLogin();
    return;
  }
  if (state.noWorkspaceAccess) {
    app.innerHTML = renderNoWorkspace();
    return;
  }
  if (state.topologyFullscreen && state.page !== "topology") {
    state.topologyFullscreen = false;
    document.body.classList.remove("topology-fullscreen");
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  }
  const page = state.page;
  const version = state.demo ? null : state.tenancy?.version;
  const brandSubtitle = version ? `App v${esc(version)}` : "Infrastructure mapped";
  app.innerHTML = `<div class="shell"><div class="mobile-overlay ${state.mobileOpen ? "show" : ""}" data-action="close-mobile"></div><aside class="sidebar ${state.mobileOpen ? "open" : ""}"><a href="#overview" class="brand" data-page="overview"><span class="brand-mark">${svg("rack", 21)}</span><span><span class="brand-name">PATCHNEST</span><span class="brand-sub">${brandSubtitle}</span></span></a>${renderTenantControl()}<div class="mobile-site-select">${renderSiteFilter("mobile-site-filter")}</div><div class="nav-label">Workspace</div><nav class="nav" aria-label="Main navigation">${navPrimary.map(([id, icon, label]) => `<button class="nav-item ${page === id ? "active" : ""}" data-page="${id}">${svg(icon)}<span>${label}</span>${id === "agents" && state.data.agents.length ? `<span class="nav-badge">${state.data.agents.length}</span>` : ""}</button>`).join("")}</nav><div class="nav-spacer"></div><div class="nav-label">Manage</div><nav class="nav"><button class="nav-item ${page === "settings" ? "active" : ""}" data-page="settings">${svg("settings")}<span>Settings</span></button></nav><div class="sidebar-bottom">${renderAccountControl("sidebar")}<div class="community-card"><p class="eyebrow">OPEN SOURCE & FREE</p><strong>Your infrastructure,<br>your source of truth.</strong><p>Bring racks, network records and live discovery together.</p><a href="https://github.com/drakkcoil/Patchnest" target="_blank" rel="noopener">Source code · AGPLv3</a></div><div class="sidebar-footer"><i class="status-dot ${state.demo ? "" : "online"}"></i>${state.demo ? "Preview mode · sample data" : "Connected to Patchnest API"}</div></div></aside><main class="main"><header class="topbar"><div class="breadcrumb"><button class="icon-button mobile-header" data-action="open-mobile" aria-label="Open menu">${svg("menu")}</button><span>Workspace</span>${svg("chevron", 13)}<strong>${esc(page === "devices" ? "Devices" : page.charAt(0).toUpperCase() + page.slice(1))}</strong></div><div class="top-actions">${renderSiteFilter()}<span class="live"><i class="status-dot ${state.demo ? "" : "online"}"></i>${state.demo ? "Demo preview" : "Local workspace"}</span><span class="top-divider"></span><button class="icon-button" data-action="refresh" aria-label="Refresh data" title="Refresh data">${svg("activity")}</button>${renderAccountControl("header")}</div></header><div class="content">${state.demo ? `<div class="banner">${svg("info")}<span><strong>Preview mode.</strong> This is sample data. Start the API and choose Retry to see your own infrastructure.</span><button class="btn small" data-action="refresh">Retry</button></div>` : ""}${state.loading ? `<div class="panel">${empty("Loading workspace", "Connecting to your Patchnest API…", "", "activity")}</div>` : renderPage()}<div class="footer-note">Patchnest · Open source infrastructure mapping</div></div></main></div>${state.modal ? renderModal() : ""}${state.toast ? `<div class="toast ${state.toast.error ? "error" : ""}" role="status">${esc(state.toast.message)}</div>` : ""}`;
}
function renderLogin() {
  const methods = state.authOptions?.methods || { local: true };
  const setup = state.authView === "setup";
  const mfa = state.authView === "mfa";
  const passkeyStep = state.authView === "passkey" && state.passkeyStep;
  const join = state.authView === "join";
  const ldap = state.authMethod === "ldap" && methods.ldap && !setup && !mfa && !passkeyStep && !join;
  const title = setup ? "Make it yours." : mfa || passkeyStep ? "One more step." : join ? "Join your workspace." : "Welcome back.";
  const subtitle = setup
    ? "Create the first local administrator account to secure this workspace."
    : mfa
      ? "Enter the code from your authenticator app or a recovery code."
      : passkeyStep
        ? "Your password is correct. Confirm it's you with your passkey to finish signing in."
      : join
        ? "Create your local account using the invite code a tenant owner shared with you."
      : "Sign in to see the full picture of your infrastructure.";
  const canLocal = methods.local !== false;
  const credentialForm = canLocal || methods.ldap ? `<div class="auth-tabs" role="tablist" aria-label="Sign-in method">${canLocal ? `<button type="button" role="tab" aria-selected="${!ldap}" class="${!ldap ? "active" : ""}" data-action="auth-method-local">Local account</button>` : ""}${methods.ldap ? `<button type="button" role="tab" aria-selected="${ldap}" class="${ldap ? "active" : ""}" data-action="auth-method-ldap">Directory</button>` : ""}</div><form id="auth-login-form" class="auth-form"><label class="auth-field"><span>${ldap ? "Directory username" : "Username"}</span><input name="username" autocomplete="username" required autofocus placeholder="you@example.com"></label><label class="auth-field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required placeholder="Enter your password"></label><button class="auth-submit" type="submit">Sign in ${svg("chevron", 18)}</button></form>${!ldap && canLocal && methods.passkeys ? `<button type="button" class="auth-passkey" data-action="auth-passkey-login">${svg("check", 18)} Sign in with a passkey</button>` : ""}` : "";
  const loginForm = `${credentialForm}${methods.entra ? `<div class="auth-separator"><span>or continue with</span></div><a class="auth-provider" href="${esc(API_BASE)}/api/auth/entra/start"><span class="microsoft-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span> Microsoft Entra ID ${svg("chevron", 16)}</a>` : ""}${state.authOptions?.inviteJoinAvailable ? `<button type="button" class="auth-text-action" data-action="auth-view-join">Have an invite code? Join a tenant</button>` : ""}${state.authOptions?.setupAvailable ? `<button type="button" class="auth-text-action" data-action="auth-view-setup">Create a local administrator</button>` : ""}<p class="auth-help">${ldap ? "Use your directory credentials. Your directory administrator manages access." : canLocal ? "Your session is protected with a secure browser cookie." : "Your organization manages sign-in for this workspace."}</p>`;
  const form = setup
    ? `<form id="auth-setup-form" class="auth-form">${state.authOptions?.setupTokenRequired ? `<label class="auth-field"><span>Administrator token</span><input name="token" type="password" autocomplete="off" required autofocus placeholder="From your server configuration"></label>` : ""}<label class="auth-field"><span>Username</span><input name="username" autocomplete="username" minlength="3" maxlength="64" required placeholder="Choose a username"></label><label class="auth-field"><span>Password</span><input name="password" type="password" autocomplete="new-password" minlength="12" required placeholder="At least 12 characters"></label><label class="auth-field"><span>Confirm password</span><input name="confirm" type="password" autocomplete="new-password" required placeholder="Repeat your password"></label><button class="auth-submit" type="submit">Create administrator ${svg("chevron", 18)}</button></form>${state.authOptions?.setupTokenRequired ? `<p class="auth-help">The token is used once for setup and is not saved in your browser.</p>` : ""}`
    : mfa
      ? `<form id="auth-mfa-form" class="auth-form"><label class="auth-field"><span>Verification or recovery code</span><input name="code" inputmode="text" autocomplete="one-time-code" required autofocus placeholder="6-digit code or recovery code"></label><button class="auth-submit" type="submit">Verify and sign in ${svg("chevron", 18)}</button></form><button type="button" class="auth-text-action" data-action="auth-back">Back to sign in</button>`
      : passkeyStep
        ? `<div class="auth-form"><button type="button" class="auth-submit" data-action="auth-passkey-confirm" autofocus>Use your passkey ${svg("chevron", 18)}</button></div>${state.passkeyStep.mfaAvailable ? `<button type="button" class="auth-text-action" data-action="auth-view-mfa">Use an authenticator or recovery code instead</button>` : ""}<button type="button" class="auth-text-action" data-action="auth-back">Back to sign in</button>`
      : join
        ? `<form id="auth-join-form" class="auth-form"><label class="auth-field"><span>Invitation code</span><input name="code" autocomplete="off" required autofocus placeholder="pninv_..."></label><label class="auth-field"><span>Username</span><input name="username" autocomplete="username" minlength="3" maxlength="64" required placeholder="Choose a username"></label><label class="auth-field"><span>Password</span><input name="password" type="password" autocomplete="new-password" minlength="12" required placeholder="At least 12 characters"></label><label class="auth-field"><span>Confirm password</span><input name="confirm" type="password" autocomplete="new-password" required placeholder="Repeat your password"></label><button class="auth-submit" type="submit">Join tenant ${svg("chevron", 18)}</button></form><button type="button" class="auth-text-action" data-action="auth-back">Back to sign in</button>`
      : loginForm;
  const setupAlternatives = setup && (methods.entra || methods.ldap || state.authOptions?.inviteJoinAvailable) ? `<div class="auth-separator"><span>or sign in with</span></div>${methods.entra ? `<a class="auth-provider" href="${esc(API_BASE)}/api/auth/entra/start"><span class="microsoft-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span> Microsoft Entra ID ${svg("chevron", 16)}</a>` : ""}${methods.ldap ? `<button type="button" class="auth-provider" data-action="auth-view-ldap">${svg("network", 17)} LDAP directory ${svg("chevron", 16)}</button>` : ""}${state.authOptions?.inviteJoinAvailable ? `<button type="button" class="auth-text-action" data-action="auth-view-join">Join with an invite code</button>` : ""}<button type="button" class="auth-text-action" data-action="auth-view-login">Back to sign in</button>` : "";
  return `<div class="auth-screen"><section class="auth-story"><div class="auth-story-head"><span class="brand-mark">${svg("rack", 22)}</span><span><strong>PATCHNEST</strong><small>Infrastructure mapped</small></span></div><div class="auth-story-body"><span class="auth-overline"><i></i> OPEN SOURCE & FREE</span><h1>See the whole<br><em>connection.</em></h1><p>Racks, devices, cables, and live network discovery—thoughtfully mapped in one place.</p><div class="auth-network" aria-hidden="true"><span class="auth-node main">${svg("rack", 25)}</span><span class="auth-node node-one">${svg("switch", 21)}</span><span class="auth-node node-two">${svg("server", 21)}</span><span class="auth-node node-three">${svg("network", 19)}</span><span class="auth-node node-four">${svg("devices", 19)}</span><i class="auth-wire wire-one"></i><i class="auth-wire wire-two"></i><i class="auth-wire wire-three"></i><i class="auth-wire wire-four"></i></div></div><div class="auth-story-foot"><span class="auth-story-pulse"></span> Your infrastructure, your source of truth.</div></section><main class="auth-main"><div class="auth-mobile-brand"><span class="brand-mark">${svg("rack", 19)}</span><strong>PATCHNEST</strong></div><section class="auth-card" aria-labelledby="auth-title"><div class="auth-card-top"><span class="auth-eyebrow">${setup ? "FIRST-TIME SETUP" : mfa || passkeyStep ? "VERIFY IDENTITY" : "SECURE WORKSPACE"}</span><span class="auth-lock">${svg("check", 17)}</span></div><h2 id="auth-title">${title}</h2><p class="auth-subtitle">${subtitle}</p><div id="auth-error" class="auth-error" role="alert" hidden></div>${form}${setupAlternatives}</section><p class="auth-main-foot">Patchnest · Made for the networks you care about</p></main></div>${state.toast ? `<div class="toast ${state.toast.error ? "error" : ""}" role="status">${esc(state.toast.message)}</div>` : ""}`;
}
function renderPage() {
  switch (state.page) {
    case "health":
      return renderHealth();
    case "racks":
      return renderRacks();
    case "devices":
      return renderDevices();
    case "cables":
      return renderCables();
    case "topology":
      return renderTopology();
    case "network":
      return renderNetwork();
    case "agents":
      return renderAgents();
    case "backups":
      return `<div id="backup-view">${renderBackupView()}</div>`;
    case "sites":
      return renderSites();
    case "settings":
      return renderSettings();
    default:
      return renderOverview();
  }
}
function renderHealth() {
  const site = activeSite();
  return `<div class="health-page">${pageHeader("Environment health", site ? `${site.name} health` : "Device health map", site ? `Live status for every monitored device at ${site.name}.` : "Live status for every monitored device, grouped so problems stand out.", `<button class="btn quiet" data-page="devices">${svg("devices")}All devices</button><button class="btn" data-action="health-refresh" ${state.healthRefreshing ? "disabled" : ""}>${svg("activity")}${state.healthRefreshing ? "Refreshing…" : "Refresh"}</button>`)}${renderHealthMap({
    devices: state.data.devices,
    vlans: state.data.vlans,
    agents: state.data.agents,
    groupBy: state.healthGroup,
    statusFilter: state.healthStatus,
    refreshedAt: state.healthRefreshedAt,
    refreshing: state.healthRefreshing,
    autoRefresh: !state.demo,
    esc,
    svg,
    dateAgo,
    isRackEquipment,
  })}</div>`;
}
async function refreshHealth(manual = false) {
  if (state.healthRefreshing) return;
  if (state.demo) {
    await loadAll();
    return;
  }
  state.healthRefreshing = true;
  if (state.page === "health" && !state.modal) render();
  try {
    const [devices, agents] = await Promise.all(["devices", "agents"].map((key) => api(`/api/${key}${siteQuery()}`)));
    state.data = { ...state.data, devices: devices.items || [], agents: agents.items || [] };
    state.healthRefreshedAt = Date.now();
  } catch (err) {
    if (err.status === 401) {
      state.healthRefreshing = false;
      await loadAll();
      return;
    }
    if (manual) {
      state.healthRefreshing = false;
      notify(`Could not refresh device health: ${err.message}`, true);
      return;
    }
  } finally {
    state.healthRefreshing = false;
  }
  if (state.page === "health" && !state.modal && !state.mobileOpen) render();
}
function renderOverview() {
  const { summary, devices, racks, cables, vlans, agents } = state.data;
  const featured = racks[0];
  const site = activeSite();
  const online = summary.devices.online || 0;
  const recent = [...devices]
    .sort((a, b) => new Date(b.lastSeenAt || 0) - new Date(a.lastSeenAt || 0))
    .slice(0, 5);
  return `${pageHeader("Workspace overview", site ? `${site.name}, at a glance.` : "Know every connection.", site ? `Racks, devices and discovery from ${site.name}.` : "A clear view of your racks, network inventory and local discovery.", `<button class="btn quiet" data-action="export">${svg("download")}Export JSON</button><button class="btn primary" data-action="new-device">${svg("plus")}Add device</button>`)}<div class="grid stat-grid">${statCard("Devices", summary.devices.total, `<em>${n(online)} online</em> across your network`, "devices")}${statCard("Racks", summary.racks.total, `${n(summary.racks.occupiedUnits)} of ${n(summary.racks.totalUnits)} units occupied`, "rack")}${statCard("Connections", summary.cables.total, `${n(vlans.length)} VLANs documented`, "cable")}${statCard("Discovery agents", summary.agents.total, `<em>${n(summary.agents.online)} reporting</em> recently`, "agent")}</div><div class="grid dashboard-grid"><div class="stack"><section class="hero-card"><div class="hero-content"><p class="eyebrow">YOUR INFRASTRUCTURE, IN FOCUS</p><h2>Everything has<br>a place in the nest.</h2><p>Document physical gear and network details in one workspace, then let a local agent keep discovery fresh.</p><button class="btn" data-page="racks">Explore racks</button></div><div class="hero-illustration" aria-hidden="true"><i></i><i></i><i></i><i></i></div></section><section class="panel"><div class="panel-header"><div><h2 class="panel-title">Device inventory</h2><p class="panel-subtitle">Recently seen and manually documented gear</p></div><button class="panel-link" data-page="devices">View all</button></div>${recent.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Device</th><th>IP address</th><th>Status</th><th>Placement</th></tr></thead><tbody>${recent.map((d) => `<tr data-device="${esc(d.id)}"><td>${deviceLabel(d)}</td><td class="mono">${esc(d.ip || "—")}</td><td>${deviceStatus(d)}</td><td>${esc(rackName(d.rackId))}</td></tr>`).join("")}</tbody></table></div>` : empty("No devices yet", "Add one manually or install an agent to discover your network.", `<button class="btn primary" data-action="new-device">Add device</button>`, "devices")}</section></div><div class="stack"><section class="panel"><div class="panel-header"><div><h2 class="panel-title">${esc(featured?.name || "Rack overview")}</h2><p class="panel-subtitle">${featured ? `${esc(featured.siteName || featured.site || "Site")} · ${n(featured.heightU)}U elevation` : "Your physical layout at a glance"}</p></div><button class="panel-link" data-page="racks">Open rack</button></div><div class="panel-body">${featured ? renderMiniRack(featured) : empty("No racks yet", "Create a rack to map where your devices live.", `<button class="btn" data-action="new-rack">Create rack</button>`, "rack")}</div></section><section class="panel"><div class="panel-header"><div><h2 class="panel-title">Discovery activity</h2><p class="panel-subtitle">Signals from your local network</p></div><button class="panel-link" data-page="agents">Agents</button></div><div class="activity-list">${
    agents.length
      ? agents
          .slice(0, 3)
          .map(
            (a) =>
              `<div class="activity-item"><span class="activity-icon">${svg("activity")}</span><div><p><strong>${esc(a.name || a.hostname || "Agent")}</strong> ${a.status === "online" ? "is reporting from your network" : "has not reported recently"}</p><time>${esc(dateAgo(a.lastSeenAt))}</time></div></div>`,
          )
          .join("")
      : `<div class="activity-item"><span class="activity-icon">${svg("agent")}</span><div><p>No agent is connected yet. Add one to bring live discovery into Patchnest.</p><time>Ready when you are</time></div></div>`
  }</div></section></div></div>`;
}
function renderMiniRack(rack) {
  const devices = state.data.devices.filter((d) => d.rackId === rack.id);
  const occupied = devices.reduce((s, d) => s + Number(d.rackHeightU || 1), 0);
  const pct = Math.min(
    100,
    Math.round((occupied / Math.max(1, rack.heightU)) * 100),
  );
  return `<div class="rack-mini"><div class="rack-art" aria-label="Miniature rack elevation">${Array.from({ length: 6 }, (_, i) => `<i class="unit ${i >= Math.min(6, devices.length) ? "blank" : ""}"></i>`).join("")}</div><div class="rack-summary"><div><strong>${esc(rack.name)}</strong><span>${esc(rack.room || rack.siteName || rack.site || "No location set")}</span></div><div><div class="small-stat-row"><div><b>${n(devices.length)}</b><small>Devices</small></div><div><b>${n(occupied)}U</b><small>Occupied</small></div></div></div><div><div class="progress"><i style="width:${pct}%"></i></div><span>${pct}% rack utilization</span></div></div></div>`;
}
function rackConnections(device) {
  return state.data.cables.filter((c) => c.fromDeviceId === device.id || c.toDeviceId === device.id)
    .map((c) => {
      const from = c.fromDeviceId === device.id;
      const peer = byId(from ? c.toDeviceId : c.fromDeviceId, state.data.devices);
      return { cable: c, port: from ? c.fromPort : c.toPort,
        peerPort: from ? c.toPort : c.fromPort, peer: peer ? deviceName(peer) : "Unknown device" };
    });
}
function rackFacePattern(device) {
  const type = deviceType(device);
  if (type === "cable manager") return `<span class="rack-face-pattern cable-loops" aria-hidden="true">${Array.from({ length: 6 }, () => "<i></i>").join("")}</span>`;
  if (type === "brush panel") return `<span class="rack-face-pattern brush" aria-hidden="true">${Array.from({ length: 18 }, () => "<i></i>").join("")}</span>`;
  if (type === "blanking panel") return `<span class="rack-face-pattern blanking" aria-hidden="true"><i></i></span>`;
  if (type === "rack shelf") return `<span class="rack-face-pattern shelf" aria-hidden="true">${Array.from({ length: 8 }, () => "<i></i>").join("")}</span>`;
  if (type === "rackmount pdu") return `<span class="rack-face-pattern outlets" aria-hidden="true">${Array.from({ length: 5 }, () => "<i></i>").join("")}</span>`;
  if (type === "fan panel") return `<span class="rack-face-pattern fans" aria-hidden="true"><i></i><i></i><i></i></span>`;
  if (type === "rack drawer") return `<span class="rack-face-pattern drawer" aria-hidden="true"><i></i></span>`;
  if (type === "kvm console") return `<span class="rack-face-pattern console" aria-hidden="true"><i></i></span>`;
  if (["switch", "router", "firewall", "patch panel", "fiber enclosure", "kvm switch", "console server"].includes(type))
    return `<span class="rack-face-pattern jacks" aria-hidden="true">${Array.from({ length: type === "patch panel" ? 12 : 10 }, () => "<i></i>").join("")}</span>`;
  if (["server", "storage"].includes(type))
    return `<span class="rack-face-pattern drives" aria-hidden="true">${Array.from({ length: 4 }, () => "<i></i>").join("")}</span>`;
  if (type === "ups") return `<span class="rack-face-pattern power" aria-hidden="true"><i></i><i></i><i></i></span>`;
  return `<span class="rack-face-pattern vents" aria-hidden="true">${Array.from({ length: 6 }, () => "<i></i>").join("")}</span>`;
}
function rackFace(device, linkCount) {
  return `<span class="rack-face-icon">${svg(deviceIcon(device), 16)}</span><span class="rack-face-copy"><strong>${esc(deviceName(device))}</strong><small>${esc(device.model || device.vendor || device.type || "Device")}</small></span>${rackFacePattern(device)}${!isRackEquipment(device) || linkCount ? `<span class="rack-face-end">${isRackEquipment(device) ? "" : `<i class="rack-live-dot ${device.status === "online" ? "online" : device.status === "offline" ? "offline" : ""}"></i>`}${linkCount ? `<small>${n(linkCount)} ${linkCount === 1 ? "link" : "links"}</small>` : ""}</span>` : ""}`;
}
function rackWireOverlay(rack, devices) {
  const byDevice = new Map(devices.map((d) => [String(d.id), d]));
  const links = state.data.cables.filter((c) => byDevice.has(String(c.fromDeviceId)) && byDevice.has(String(c.toDeviceId)));
  if (!links.length) return "";
  const y = (d) => (Number(rack.heightU) - Number(d.rackUnit) - Number(d.rackHeightU || 1) / 2 + 1) * 46;
  const paths = links.map((c, i) => {
    const from = byDevice.get(String(c.fromDeviceId));
    const to = byDevice.get(String(c.toDeviceId));
    const bend = 14 + (i % 5) * 4;
    const color = c.type === "Fiber" ? "#7cd5d7" : c.type === "Power" ? "#f7bf73" : "#a9ed76";
    return `<path d="M 0 ${y(from)} C ${bend} ${y(from)}, ${bend} ${y(to)}, 0 ${y(to)}" stroke="${color}"/><circle cx="1" cy="${y(from)}" r="2" fill="${color}"/><circle cx="1" cy="${y(to)}" r="2" fill="${color}"/>`;
  }).join("");
  return `<svg class="rack-wire-overlay" viewBox="0 0 34 ${Number(rack.heightU) * 46}" aria-hidden="true" preserveAspectRatio="none">${paths}</svg>`;
}
function rackStudioRows(rack, mounted, selected, placing) {
  return Array.from({ length: Number(rack.heightU) }, (_, i) => Number(rack.heightU) - i).map((unit) => {
    const device = mounted.find((d) => Number(d.rackUnit) <= unit && Number(d.rackUnit) + Number(d.rackHeightU || 1) > unit);
    const relocating = device && placing?.id === device.id;
    const top = device && !relocating && unit === Number(device.rackUnit) + Number(device.rackHeightU || 1) - 1;
    const face = top ? `<button class="rack-mounted ${selected?.id === device.id ? "selected" : ""}" style="--rack-span:${Number(device.rackHeightU || 1)}" data-rack-inspect="${esc(device.id)}" data-rack-draggable="${esc(device.id)}" draggable="true" aria-label="Inspect ${esc(deviceName(device))} at unit ${device.rackUnit}">${rackFace(device, rackConnections(device).length)}</button>`
      : device && !relocating ? `<span class="rack-occupied-continuation" aria-hidden="true"></span>`
        : `<button class="rack-open-unit ${placing ? "placing" : ""} ${relocating ? "relocating" : ""}" data-action="rack-slot" data-rack-id="${esc(rack.id)}" data-rack-drop-unit="${unit}" aria-label="${placing ? `Place ${esc(deviceName(placing))}` : "Add equipment"} at unit ${unit}"><span>${relocating ? "Current position · move here" : placing ? "Place here" : "Available"}</span>${svg("plus", 14)}</button>`;
    return `<div class="rack-visual-unit"><span class="rack-unit-index">${unit}</span>${face}<span class="rack-unit-rail" aria-hidden="true"><i></i><i></i></span></div>`;
  }).join("");
}
function rackStudioInspector(rack, selected, used, draw) {
  const height = Number(rack.heightU);
  const power = Number(rack.powerCapacityWatts || 0);
  const occupancy = Math.min(100, Math.round(used / Math.max(1, height) * 100));
  const connections = selected ? rackConnections(selected) : [];
  const canCableEndpoint = selected && (!isPassiveRackItem(selected) || cableableRackTypes.has(deviceType(selected)));
  const facts = selected ? isRackEquipment(selected)
    ? `<div class="rack-inspector-facts"><div><span>Type</span><strong>${esc(selected.type || "Rack item")}</strong></div><div><span>Height</span><strong>${n(selected.rackHeightU || 1)}U</strong></div><div><span>Power draw</span><strong>${n(selected.powerDrawWatts || 0)} W</strong></div></div>`
    : `<div class="rack-inspector-facts"><div><span>Model</span><strong>${esc([selected.vendor, selected.model].filter(Boolean).join(" ") || "Not recorded")}</strong></div><div><span>IP address</span><strong>${esc(selected.ip || "Not recorded")}</strong></div><div><span>Power draw</span><strong>${n(selected.powerDrawWatts || 0)} W</strong></div></div>` : "";
  const linkList = connections.length ? connections.map(({ cable, port, peerPort, peer }) => `<div class="rack-inspector-link-row"><button class="rack-inspector-link" data-action="edit-cable" data-id="${esc(cable.id)}"><span class="rack-link-line"></span><span><strong>${esc(port || "Port not labeled")} <span aria-hidden="true">→</span> ${esc(peer)}</strong><small>${esc(peerPort || "Port not labeled")} · ${esc(cable.label || cable.type || "Cable")}</small></span>${svg("chevron", 15)}</button><button type="button" class="icon-button" data-action="delete-cable" data-id="${esc(cable.id)}" aria-label="Delete cable to ${esc(peer)}">${svg("trash", 15)}</button></div>`).join("") : `<p class="rack-inspector-muted">No documented cables for this device yet.</p>`;
  const devicePanel = selected ? `<div class="rack-inspector-heading"><span class="rack-inspector-icon">${svg(deviceIcon(selected), 21)}</span><div><p class="eyebrow">${isRackEquipment(selected) ? "RACK EQUIPMENT" : "DEVICE INSPECTOR"}</p><h2>${esc(deviceName(selected))}</h2><span>${esc(selected.type || "Device")} · ${selected.rackId === rack.id && Number(selected.rackUnit) > 0 ? `U${selected.rackUnit}–${Number(selected.rackUnit) + Number(selected.rackHeightU || 1) - 1}` : "Unplaced"}</span></div></div><div class="rack-inspector-status">${isRackEquipment(selected) ? `<span class="rack-item-tag">Rack item</span>` : status(selected.status)}<span>${n(selected.rackHeightU || 1)}U footprint</span></div>${facts}<div class="rack-inspector-section-head"><div><p class="eyebrow">DOCUMENTED LINKS</p><strong>${n(connections.length)} ${connections.length === 1 ? "connection" : "connections"}</strong></div>${canCableEndpoint ? `<button class="rack-inspector-add" data-action="rack-new-cable" data-id="${esc(selected.id)}" aria-label="Add cable for ${esc(deviceName(selected))}">${svg("plus", 16)}</button>` : ""}</div><div class="rack-inspector-links">${linkList}</div><div class="rack-inspector-actions"><button class="btn primary" data-action="edit-device" data-id="${esc(selected.id)}">${svg("edit", 16)}${isRackEquipment(selected) ? "Edit item" : "Edit device"}</button><button class="btn quiet" data-action="rack-start-place" data-id="${esc(selected.id)}">${svg("location", 16)}${selected.rackId === rack.id && Number(selected.rackUnit) > 0 ? "Move" : "Place"}</button>${selected.rackId === rack.id && Number(selected.rackUnit) > 0 ? `<button class="btn quiet" data-action="rack-unplace-device" data-id="${esc(selected.id)}">Unrack</button>` : ""}</div>` : `<div class="rack-inspector-blank">${svg("devices", 28)}<h2>Choose equipment</h2><p>Select equipment in the rack, or add something to an open unit.</p></div>`;
  return `<section class="panel rack-inspector">${devicePanel}<div class="rack-inspector-rack"><div class="rack-inspector-section-head"><div><p class="eyebrow">RACK CAPACITY</p><strong>${esc(rack.name)}</strong></div></div><div class="rack-capacity-line"><span>Used space</span><strong>${n(used)} / ${height}U</strong></div><div class="progress"><i style="width:${occupancy}%"></i></div><div class="rack-capacity-line"><span>Power draw</span><strong>${n(draw)}${power ? ` / ${n(power)}` : ""} W</strong></div><div class="progress ${power && draw / power > 0.8 ? "amber" : ""}"><i style="width:${power ? Math.min(100, Math.round(draw / power * 100)) : 0}%"></i></div><div class="rack-inspector-rack-actions"><button class="btn small quiet" data-action="edit-rack" data-id="${esc(rack.id)}">${svg("edit", 15)}Edit rack</button><button class="btn small quiet" data-action="delete-rack" data-id="${esc(rack.id)}">${svg("trash", 15)}Delete</button></div></div></section>`;
}
function renderRacks() {
  const racks = state.data.racks;
  const rack = byId(state.selectedRackId, racks) || racks[0];
  if (rack && state.selectedRackId !== rack.id) state.selectedRackId = rack.id;
  const header = pageHeader("Physical workspace", "Rack studio", "See placement, capacity, and documented connections in one view.",
    `<button class="btn primary" data-action="new-rack">${svg("plus")}New rack</button>`);
  if (!rack) return `${header}<div class="panel">${empty("Your first rack starts here", "Create a rack, set its height in U, and place devices into its elevation.", `<button class="btn primary" data-action="new-rack">Create rack</button>`, "rack")}</div>`;
  const sameSite = (d) => !rack.siteId || !d.siteId || d.siteId === rack.siteId;
  const mounted = state.data.devices.filter((d) => d.rackId === rack.id && Number(d.rackUnit) > 0);
  const ready = state.data.devices.filter((d) => sameSite(d) && (!d.rackId || !Number(d.rackUnit)));
  const selected = [...mounted, ...ready].find((d) => d.id === state.selectedDeviceId) || mounted[0] || ready[0] || null;
  const placing = byId(state.rackPlacingDeviceId, state.data.devices);
  const height = Number(rack.heightU || 0);
  const used = mounted.reduce((sum, d) => sum + Number(d.rackHeightU || 1), 0);
  const draw = mounted.reduce((sum, d) => sum + Number(d.powerDrawWatts || 0), 0);
  const occupancy = Math.min(100, Math.round(used / Math.max(1, height) * 100));
  const rackList = racks.map((r) => {
    const occupied = state.data.devices.filter((d) => d.rackId === r.id && Number(d.rackUnit) > 0)
      .reduce((sum, d) => sum + Number(d.rackHeightU || 1), 0);
    const pct = Math.min(100, Math.round(occupied / Math.max(1, Number(r.heightU)) * 100));
    return `<button class="rack-library-item ${r.id === rack.id ? "selected" : ""}" data-rack="${esc(r.id)}" aria-current="${r.id === rack.id ? "true" : "false"}"><span class="rack-library-mark">${svg("rack", 17)}</span><span class="rack-library-name"><strong>${esc(r.name)}</strong><small>${esc([r.siteName || r.site, r.room].filter(Boolean).join(" · ") || `${r.heightU}U rack`)}</small></span><span class="rack-library-usage">${pct}%</span></button>`;
  }).join("");
  const tray = ready.length ? ready.map((d) => `<article class="rack-tray-device" draggable="true" data-rack-draggable="${esc(d.id)}"><span class="rack-tray-icon">${svg(deviceIcon(d), 18)}</span><div><strong>${esc(deviceName(d))}</strong><small>${esc(d.type || "Device")} · ${n(d.rackHeightU || 1)}U</small></div><button class="rack-tray-place" data-action="rack-start-place" data-id="${esc(d.id)}" aria-label="Place ${esc(deviceName(d))} in ${esc(rack.name)}">Place ${svg("chevron", 14)}</button></article>`).join("") : `<p class="rack-tray-empty">Every item at this site has a rack position. Add more equipment to keep mapping.</p>`;
  const cableCount = state.data.cables.filter((c) => mounted.some((d) => d.id === c.fromDeviceId || d.id === c.toDeviceId)).length;
  const library = `<section class="panel rack-library"><div class="rack-library-top"><p class="eyebrow">YOUR RACKS</p><span>${n(racks.length)}</span></div><div class="rack-library-list">${rackList}</div><div class="rack-library-divider"></div><div class="rack-library-top"><p class="eyebrow">READY TO PLACE</p><span>${n(ready.length)}</span></div><p class="rack-library-help">Drag into an open unit, or choose Place and then a unit.</p><div class="rack-tray">${tray}</div><div class="rack-library-add-actions"><button class="rack-library-add" data-action="rack-add-equipment" data-rack-id="${esc(rack.id)}">${svg("plus", 16)}Add rack equipment</button><button class="rack-library-add secondary" data-action="new-device" data-rack-id="${esc(rack.id)}">Add network device</button></div></section>`;
  const editor = `<section class="panel rack-editor"><div class="rack-editor-head"><div><p class="eyebrow">RACK ELEVATION</p><h2>${esc(rack.name)}</h2><p>${esc([rack.siteName || rack.site, rack.floor, rack.room].filter(Boolean).join(" / ") || "Location not set")}</p></div><span class="rack-editor-size">${height}U</span></div><div class="rack-editor-stats"><div><strong>${n(mounted.length)}</strong><span>rack items</span></div><div><strong>${n(used)}<small> / ${height}U</small></strong><span>occupied</span></div><div><strong>${n(cableCount)}</strong><span>connections</span></div><div><strong>${occupancy}%</strong><span>capacity</span></div></div>${placing ? `<div class="rack-placement-banner"><span>${svg("location", 17)} Choose an open unit for ${esc(deviceName(placing))}.</span><button data-action="rack-cancel-place">Cancel</button></div>` : ""}<div class="rack-frame-scroll"><div class="rack-visual-frame"><div class="rack-visual-canvas">${rackStudioRows(rack, mounted, selected, placing)}${rackWireOverlay(rack, mounted)}</div></div></div><div class="rack-editor-foot"><span><i class="rack-legend-device"></i>Mounted</span><span><i class="rack-legend-empty"></i>Open unit</span><span><i class="rack-legend-cable"></i>In-rack cable</span><small>Faces are schematic. Curves show saved in-rack cables; cross-rack links appear in the inspector.</small></div></section>`;
  return `${header}<div class="rack-workspace">${library}${editor}${rackStudioInspector(rack, selected, used, draw)}</div>`;
}
function renderRackKeepingScroll() {
  const scroll = document.querySelector(".rack-frame-scroll")?.scrollTop;
  const focusedId = document.activeElement?.matches("[data-rack-inspect]")
    ? document.activeElement.dataset.rackInspect : null;
  render();
  if (scroll !== undefined) document.querySelector(".rack-frame-scroll")?.scrollTo(0, scroll);
  if (focusedId) [...document.querySelectorAll("[data-rack-inspect]")]
    .find((button) => button.dataset.rackInspect === focusedId)?.focus({ preventScroll: true });
}
function renderCableKeepingScroll() {
  const map = document.querySelector(".cable-map-scroll");
  const links = document.querySelector(".cable-map-links");
  const mapLeft = map?.scrollLeft;
  const mapTop = map?.scrollTop;
  const linksTop = links?.scrollTop;
  const focusedSearch = document.activeElement?.id === "cable-map-search";
  const searchSelection = focusedSearch ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const focusedId = document.activeElement?.matches('[data-action="select-cable-map"]')
    ? document.activeElement.dataset.id : null;
  render();
  if (mapLeft !== undefined && mapTop !== undefined)
    document.querySelector(".cable-map-scroll")?.scrollTo(mapLeft, mapTop);
  if (linksTop !== undefined)
    document.querySelector(".cable-map-links")?.scrollTo(0, linksTop);
  if (focusedId) [...document.querySelectorAll('[data-action="select-cable-map"]')]
    .find((button) => button.dataset.id === focusedId)?.focus({ preventScroll: true });
  if (focusedSearch) {
    const input = document.getElementById("cable-map-search");
    input?.focus({ preventScroll: true });
    if (input && searchSelection.every(Number.isInteger)) input.setSelectionRange(...searchSelection);
  }
}
async function placeDeviceInRack(deviceId, rackId, unit) {
  const rack = byId(rackId, state.data.racks);
  const device = byId(deviceId, state.data.devices);
  if (!rack || !device) return;
  if (rack.siteId && device.siteId && rack.siteId !== device.siteId) {
    notify("This device belongs to another site.", true);
    return;
  }
  const span = Number(device.rackHeightU || 1);
  if (unit + span - 1 > Number(rack.heightU)) {
    notify(`${n(span)}U will not fit above U${unit}. Choose a lower unit.`, true);
    return;
  }
  if (state.data.devices.some((d) => d.id !== device.id && d.rackId === rack.id && Number(d.rackUnit) > 0 &&
    Number(d.rackUnit) <= unit + span - 1 && Number(d.rackUnit) + Number(d.rackHeightU || 1) - 1 >= unit)) {
    notify("Those rack units are occupied. Choose another position.", true);
    return;
  }
  const scroll = document.querySelector(".rack-frame-scroll")?.scrollTop || 0;
  try {
    if (state.demo) {
      device.rackId = rack.id;
      device.rackUnit = unit;
      recomputeDemo();
    } else {
      await api(`/api/devices/${encodeURIComponent(device.id)}`, { method: "PATCH",
        body: JSON.stringify({ rackId: rack.id, rackUnit: unit }) });
      await loadAll(true);
    }
    state.rackPlacingDeviceId = null;
    state.selectedDeviceId = device.id;
    render();
    document.querySelector(".rack-frame-scroll")?.scrollTo(0, scroll);
    notify(`${deviceName(device)} placed at U${unit}.`);
  } catch (err) { notify(err.message, true); }
}
async function unplaceRackDevice(deviceId) {
  const device = byId(deviceId, state.data.devices);
  if (!device) return;
  try {
    if (state.demo) {
      device.rackId = null;
      device.rackUnit = null;
      recomputeDemo();
    } else {
      await api(`/api/devices/${encodeURIComponent(device.id)}`, { method: "PATCH",
        body: JSON.stringify({ rackId: null, rackUnit: null }) });
      await loadAll(true);
    }
    state.rackPlacingDeviceId = null;
    state.selectedDeviceId = device.id;
    render();
    notify(`${deviceName(device)} moved to Ready to place.`);
  } catch (err) { notify(err.message, true); }
}
function renderDevices() {
  const devices = state.data.devices.filter((d) => !isRackItem(d));
  const q = state.search.toLowerCase().trim();
  const filtered = devices.filter((d) => {
    const text = [
      d.nameOverride,
      d.name,
      d.hostname,
      d.observedHostname,
      d.ip,
      ...(d.otherAddresses || []),
      d.mac,
      d.vendor,
      d.model,
      d.type,
      rackName(d.rackId),
    ]
      .join(" ")
      .toLowerCase();
    return (
      (!q || text.includes(q)) &&
      (state.filter === "all" || d.status === state.filter)
    );
  });
  const selected = filtered.find((device) => String(device.id) === String(state.selectedDeviceId)) || filtered[0] || null;
  const emptyAction = devices.length
    ? `<button class="btn primary" data-action="devices-clear-filters">Clear search and filters</button>`
    : `<button class="btn primary" data-action="new-device">Add device</button>`;
  return `${pageHeader("Asset inventory", "Devices", "Keep discovered hosts and physical equipment in one searchable inventory.", `<button class="btn primary" data-action="new-device">${svg("plus")}Add device</button>`)}<div class="toolbar"><div class="toolbar-left"><label class="search">${svg("search")}<input id="device-search" type="search" placeholder="Search devices, IPs, models…" value="${esc(state.search)}" aria-label="Search devices"></label><select id="device-filter" class="filter-select" aria-label="Filter status"><option value="all" ${state.filter === "all" ? "selected" : ""}>All statuses</option><option value="online" ${state.filter === "online" ? "selected" : ""}>Online</option><option value="offline" ${state.filter === "offline" ? "selected" : ""}>Offline</option><option value="unknown" ${state.filter === "unknown" ? "selected" : ""}>Unknown</option></select></div><div class="toolbar-right"><span class="muted" style="font-size:12px">${n(filtered.length)} of ${n(devices.length)} devices</span></div></div><div class="split"><section class="panel">${filtered.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Device</th><th>IP address</th><th>Status</th><th>Rack</th><th>Source</th></tr></thead><tbody>${filtered.map((d) => `<tr data-device="${esc(d.id)}"><td>${deviceLabel(d)}</td><td class="mono">${esc(d.ip || "—")}</td><td>${deviceStatus(d)}</td><td>${esc(rackName(d.rackId))}</td><td><span class="tag ${d.source === "agent" ? "green" : ""}">${esc(d.source || "manual")}</span></td></tr>`).join("")}</tbody></table></div>` : empty(devices.length ? "No matching devices" : "No devices yet", devices.length ? "Try another search or status filter." : "Add your first device manually or connect an agent.", emptyAction, "devices")}</section>${selected ? renderDeviceDetail(selected) : `<aside class="panel detail-panel">${empty("Select a device", "Its placement, network identity and notes will appear here.", "", "devices")}</aside>`}</div>`;
}
function renderDeviceDetail(d) {
  const logs = (state.data.serviceLogs || [])
    .filter((x) => x.deviceId === d.id)
    .slice(0, 3);
  const observed = d.observedByAgent
    ? `<div class="observation-card"><div class="detail-heading">Latest agent observation</div><div class="detail-grid"><div><label>Observed IP</label><span class="mono">${esc(d.observedIp || "—")}${d.observedIp && d.ip && d.observedIp !== d.ip ? '<em class="observed-diff">Differs from record</em>' : ""}</span></div><div><label>Observed MAC</label><span class="mono">${esc(d.observedMac || "—")}</span></div><div><label>Observed hostname</label><span>${esc(d.observedHostname || "—")}</span></div><div><label>Reported by</label><span>${esc(d.agentName || "Agent")}</span></div>${d.otherAddresses?.length ? `<div><label>Also answers at</label><span class="mono">${d.otherAddresses.map(esc).join(", ")}</span></div>` : ""}</div></div>`
    : "";
  const history = logs.length
    ? logs
        .map(
          (l) =>
            `<div class="service-log"><strong>${esc(l.title)}</strong><span>${esc(new Date(l.performedAt).toLocaleDateString())}</span><p>${esc(l.details || "")}</p></div>`,
        )
        .join("")
    : '<p class="sub">No service notes yet.</p>';
  return `<aside class="panel detail-panel"><div class="detail-top"><span class="detail-avatar">${svg(deviceIcon(d))}</span>${deviceStatus(d)}</div><h3>${esc(deviceName(d))}</h3>${d.nameOverride ? '<span class="device-name-badge">Custom display name</span>' : ""}<p class="sub">${esc([d.vendor, d.model].filter(Boolean).join(" · ") || d.type || "Device")}</p><div class="detail-heading">Documented identity</div><div class="detail-grid"><div><label>IP address</label><span class="mono">${esc(d.ip || "—")}</span></div><div><label>MAC address</label><span class="mono">${esc(d.mac || "—")}</span></div><div><label>Hostname</label><span>${esc(d.hostname || "—")}</span></div><div><label>Last observed</label><span>${esc(dateAgo(d.lastSeenAt))}</span></div></div>${observed}<div class="detail-divider"></div><div class="detail-heading">Physical details</div><div class="detail-grid"><div><label>Rack</label><span>${esc(rackName(d.rackId))}</span></div><div><label>Rack position</label><span>${d.rackUnit ? `U${esc(d.rackUnit)} · ${esc(d.rackHeightU || 1)}U` : "—"}</span></div><div><label>VLAN</label><span>${esc(d.vlanName || byId(d.vlanId, state.data.vlans)?.name || "—")}</span></div><div><label>Power draw</label><span>${d.powerDrawWatts ? `${n(d.powerDrawWatts)} W` : "—"}</span></div><div><label>Open ports</label><span>${Array.isArray(d.ports) && d.ports.length ? esc(d.ports.join(", ")) : "—"}</span></div><div><label>Observed by agent</label><span>${d.observedByAgent ? "Yes" : "No"}</span></div></div>${d.notes ? `<div class="detail-divider"></div><div class="detail-heading">Notes</div><p class="sub">${esc(d.notes)}</p>` : ""}<div class="detail-divider"></div><div class="detail-heading">Service history</div>${history}<div class="detail-actions"><button class="btn small quiet" data-action="new-log" data-id="${esc(d.id)}">${svg("plus")}Add note</button></div><div class="detail-actions"><button class="btn small" data-action="rename-device" data-id="${esc(d.id)}">${svg("edit")}Rename</button><button class="btn small quiet" data-action="edit-device" data-id="${esc(d.id)}">Edit details</button><button class="btn small quiet" data-action="delete-device" data-id="${esc(d.id)}">${svg("trash")}Delete</button></div></aside>`;
}
function renderCables() {
  const cables = state.data.cables;
  const discovered = renderObservedMap({ topology: state.observedTopology,
    selectedSwitchIp: state.selectedObservedSwitchIp, page: state.observedPage,
    refreshing: state.observedLoading, documentedCables: cables, esc, svg, dateAgo });
  const map = renderCableMap({ devices: state.data.devices, cables,
    selectedCableId: state.selectedCableId, search: state.cableMapSearch, esc, svg });
  const rows = cables.map((c) => `<tr><td><span class="tag-row"><span class="tag green">${esc(c.label || "Unlabeled")}</span>${c.source === "agent" ? `<span class="tag blue">Observed</span>` : ""}</span></td><td><strong>${esc(deviceName(byId(c.fromDeviceId, state.data.devices)))}</strong><br><span class="muted">${esc(c.fromPort || "Port not set")}</span></td><td><strong>${esc(deviceName(byId(c.toDeviceId, state.data.devices)))}</strong><br><span class="muted">${esc(c.toPort || "Port not set")}</span></td><td>${esc(c.type || "—")}</td><td>${esc(c.notes || "—")}</td><td class="right"><span class="row-actions"><button class="icon-button" data-action="edit-cable" data-id="${esc(c.id)}" aria-label="Edit cable">${svg("edit")}</button><button class="icon-button" data-action="delete-cable" data-id="${esc(c.id)}" aria-label="Delete cable">${svg("trash")}</button></span></td></tr>`).join("");
  const table = cables.length ? `<section class="panel"><div class="table-scroll"><table class="data-table"><thead><tr><th>Label</th><th>From</th><th>To</th><th>Media</th><th>Notes</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>` : "";
  return `${pageHeader("Physical connections", "Cable paths", "Neighbor reports that name both devices and both ports are saved as cables. Delete any connection you do not want to keep.", `<button class="btn primary" data-action="new-cable">${svg("plus")}Add cable</button>`)}${discovered}${map}${table}`;
}
let topologyView = null;
let topologySaveTimer = null;
let topologySaveSequence = 0;
function renderTopologyFilters({ types, scopes, vlans, active, count, total }) {
  const selected = state.topologyFilters;
  const siteLabel = (siteId) => state.selectedSiteId === "all" && siteId ? ` · ${siteName(siteId)}` : "";
  const options = (items, current) => items.map(([value, label]) =>
    `<option value="${esc(value)}" ${value === current ? "selected" : ""}>${esc(label)}</option>`).join("");
  return `<div class="topology-filters" aria-label="Filter topology"><div class="topology-filters-title"><span>${svg("filter", 15)}Filters</span><small>${active ? `${n(count)} of ${n(total)} devices match` : `${n(total)} devices in scope`}</small></div><div class="topology-filter-fields"><label>Device type<select id="topology-filter-type">${options([["all", "All device types"], ...types], selected.type)}</select></label><label>Configured subnet<select id="topology-filter-subnet">${options([["all", "All configured subnets"], ...scopes.map((item) => [item.key, `${item.scope}${siteLabel(item.siteId)}`])], selected.subnet)}</select></label><label>VLAN<select id="topology-filter-vlan">${options([["all", "All VLANs"], ...vlans.map((vlan) => [String(vlan.id), `VLAN ${vlan.number} · ${vlan.name}${siteLabel(vlan.siteId)}`])], selected.vlan)}</select></label><button type="button" class="topology-filter-clear" data-action="topology-clear-filters" ${active ? "" : "disabled"}>Clear filters</button></div>${active ? '<p>Filters combine. Unassigned devices match a VLAN by IP; links need both ends visible.</p>' : ""}</div>`;
}
function renderTopology() {
  const layout = state.topologyLayouts[topologyScopeKey()];
  const devices = state.data.devices;
  const scopes = configuredTopologyScopes({ vlans: state.data.vlans, agents: state.data.agents });
  const vlans = state.data.vlans;
  const types = [...new Map(devices.map((device) => {
    const label = String(device.type || "Device").trim() || "Device";
    return [label.toLowerCase(), [label.toLowerCase(), label]];
  })).values()].sort((a, b) => a[1].localeCompare(b[1]));
  if (!types.some(([value]) => value === state.topologyFilters.type)) state.topologyFilters.type = "all";
  if (!scopes.some((item) => item.key === state.topologyFilters.subnet)) state.topologyFilters.subnet = "all";
  if (!vlans.some((vlan) => String(vlan.id) === state.topologyFilters.vlan)) state.topologyFilters.vlan = "all";
  const filtered = filterTopologyData({ devices, cables: state.data.cables, vlans,
    filters: state.topologyFilters, scopes });
  topologyView = buildTopology({ devices: filtered.devices, cables: filtered.cables,
    saved: layout?.positions || {}, showUnconnected: filtered.active || state.topologyShowUnconnected,
    isPassive: filtered.active ? () => false : isRackEquipment });
  topologyView.filterSummary = filtered.active ? [
    state.topologyFilters.type !== "all" ? types.find(([value]) => value === state.topologyFilters.type)?.[1] : null,
    state.topologyFilters.subnet !== "all" ? scopes.find((item) => item.key === state.topologyFilters.subnet)?.scope : null,
    state.topologyFilters.vlan !== "all" ? `VLAN ${vlans.find((vlan) => String(vlan.id) === state.topologyFilters.vlan)?.number}` : null,
  ].filter(Boolean).join(" · ") : "";
  const loading = !layout?.loaded;
  const site = activeSite();
  const filterControls = renderTopologyFilters({ types, scopes, vlans, active: filtered.active,
    count: filtered.devices.length, total: devices.length });
  const map = renderTopologyMap(topologyView, { selectedCableId: state.topologyCableId,
    selectedDeviceId: state.topologyDeviceId, showUnconnected: state.topologyShowUnconnected,
    loading, saveState: state.topologySaveState, zoom: state.topologyZoom,
    fullscreen: state.topologyFullscreen, filtersActive: filtered.active, filterControls, esc, svg });
  const actions = `<button class="btn quiet" data-action="topology-auto-arrange" ${loading || filtered.active || !topologyView.customized ? "disabled" : ""} ${filtered.active ? 'title="Clear filters to auto-arrange the full map"' : ""}>${svg("grid")}Auto-arrange</button><button class="btn primary" data-action="topology-export-pdf" ${loading || !topologyView.nodes.length ? "disabled" : ""}>${svg("download")}Export PDF</button>`;
  return `${pageHeader("Network map", "Topology", site ? `Every documented connection at ${site.name}. Drag devices where you want them, then export the map.` : "Every documented connection in one view. Drag devices where you want them, then export the map.", actions)}${map}`;
}
function renderTopologyKeepingScroll() {
  const map = document.querySelector(".topology-scroll");
  const links = document.querySelector(".topology-map .cable-map-links");
  const mapLeft = map?.scrollLeft;
  const mapTop = map?.scrollTop;
  const linksTop = links?.scrollTop;
  const focused = document.activeElement;
  const focusedDevice = focused?.matches?.("[data-topology-device]") ? focused.dataset.topologyDevice : null;
  const focusedCable = focused?.matches?.('[data-action="select-topology-cable"]') ? focused.dataset.id : null;
  render();
  if (mapLeft !== undefined && mapTop !== undefined) document.querySelector(".topology-scroll")?.scrollTo(mapLeft, mapTop);
  if (linksTop !== undefined) document.querySelector(".topology-map .cable-map-links")?.scrollTo(0, linksTop);
  if (focusedDevice) [...document.querySelectorAll("[data-topology-device]")]
    .find((node) => node.dataset.topologyDevice === focusedDevice)?.focus({ preventScroll: true });
  if (focusedCable) [...document.querySelectorAll('[data-action="select-topology-cable"]')]
    .find((button) => button.dataset.id === focusedCable)?.focus({ preventScroll: true });
}
function setTopologyZoom(next, anchorX, anchorY) {
  const scroll = document.querySelector(".topology-scroll");
  if (!scroll || !topologyView) return;
  state.topologyZoom = applyTopologyZoom(scroll, topologyView, clampZoom(next), anchorX, anchorY);
  state.topologyZoomAuto = false;
}
function fitTopology(automatic = false) {
  const scroll = document.querySelector(".topology-scroll");
  if (!scroll || !topologyView?.nodes.length) return;
  const zoom = fitZoom(topologyView, scroll.clientWidth - 24, scroll.clientHeight - 24, automatic ? 0.5 : undefined);
  state.topologyZoom = applyTopologyZoom(scroll, topologyView, zoom);
  if (!automatic) state.topologyZoomAuto = false;
  scroll.scrollTo(0, 0);
}
function setTopologyFullscreen(on) {
  if (state.topologyFullscreen === on) return;
  state.topologyFullscreen = on;
  document.body.classList.toggle("topology-fullscreen", on);
  if (on && !document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
  if (!on && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  if (state.page !== "topology") return;
  renderTopologyKeepingScroll();
  if (state.topologyZoomAuto) fitTopology(true);
}
function handleTopologyWheel(event) {
  const scroll = event.target.closest?.(".topology-scroll");
  if (!scroll || !topologyView || state.modal || document.body.classList.contains("topology-dragging")) return;
  event.preventDefault();
  const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientHeight : 1);
  const factor = Math.exp(-Math.max(-150, Math.min(150, pixels)) * (event.ctrlKey ? 0.01 : 0.0015));
  const bounds = scroll.getBoundingClientRect();
  setTopologyZoom(state.topologyZoom * factor, event.clientX - bounds.left, event.clientY - bounds.top);
}
function setTopologySaveState(text) {
  state.topologySaveState = text;
  const status = document.querySelector(".topology-save-state");
  if (status) status.textContent = text;
}
function queueTopologySave(delay = 0) {
  const view = topologyView;
  if (!view) return;
  const key = topologyScopeKey();
  const positions = topologyPositionsPayload(view).slice(0, 5000);
  const layout = state.topologyLayouts[key] ||= { positions: {}, loaded: true };
  for (const item of positions) layout.positions[item.deviceId] = { x: item.x, y: item.y };
  view.customized = true;
  state.topologyZoomAuto = false;
  const caption = document.querySelector(".topology-map .cable-map-caption");
  if (caption) caption.textContent = topologyCaption(true);
  const arrange = document.querySelector('[data-action="topology-auto-arrange"]');
  if (arrange && Object.values(state.topologyFilters).every((value) => value === "all")) arrange.disabled = false;
  setTopologySaveState("Saving…");
  clearTimeout(topologySaveTimer);
  topologySaveTimer = setTimeout(() => void saveTopologyLayout(key, positions), delay);
}
async function saveTopologyLayout(key, positions) {
  if (state.demo) {
    setTopologySaveState("Layout kept for this preview");
    return;
  }
  const sequence = ++topologySaveSequence;
  try {
    await api("/api/topology/layout", { method: "PUT",
      body: JSON.stringify({ siteId: key === "all" ? null : key, positions }) });
    if (sequence === topologySaveSequence) setTopologySaveState("Layout saved");
  } catch (err) {
    if (sequence !== topologySaveSequence) return;
    setTopologySaveState("Layout not saved");
    notify(err.message, true);
  }
}
function exportTopologyPdf() {
  const site = activeSite();
  const date = new Date();
  const slug = (site?.name || "all-sites").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "site";
  downloadTopologyPdf(topologyView, {
    title: site ? `${site.name} topology` : "Network topology",
    subtitle: [state.tenancy?.tenant?.name, site ? site.location || site.name : "All sites",
      topologyView.filterSummary && `Filtered: ${topologyView.filterSummary}`,
      `Exported ${date.toLocaleString()}`].filter(Boolean).join("  ·  "),
    icons, createdAt: date, filename: `patchnest-topology-${slug}-${date.toISOString().slice(0, 10)}.pdf`,
  });
}
function renderNetwork() {
  const vlans = state.data.vlans;
  return `${pageHeader("Logical infrastructure", "Networks & VLANs", "Keep your address plan close to the devices and cables it connects.", `<button class="btn primary" data-action="new-vlan">${svg("plus")}Add VLAN</button>`)}${vlans.length ? `<div class="network-grid">${vlans.map((v) => `<article class="panel vlan-card"><div class="vlan-card-top"><span class="vlan-number">VLAN ${esc(v.number)}</span><button class="icon-button" data-action="edit-vlan" data-id="${esc(v.id)}" aria-label="Edit VLAN">${svg("edit")}</button></div><h3>${esc(v.name)}</h3><p>${esc(v.notes || v.siteName || v.site || "Network segment")}</p><div class="line"></div><dl><div><dt>Subnet</dt><dd class="mono">${esc(v.subnet || "—")}</dd></div><div><dt>Gateway</dt><dd class="mono">${esc(v.gateway || "—")}</dd></div><div><dt>Site</dt><dd>${esc(v.siteName || v.site || "—")}</dd></div><div><dt>Addresses seen</dt><dd>${n(state.data.devices.filter((d) => (!v.siteId || d.siteId === v.siteId) && ipInSubnet(d.ip, v.subnet)).length)}</dd></div></dl></article>`).join("")}</div>` : `<div class="panel">${empty("No VLANs documented", "Add a VLAN with a subnet and gateway to start your network plan.", `<button class="btn primary" data-action="new-vlan">Add VLAN</button>`, "network")}</div>`}<div class="footer-note">Address counts are an approximate preview for IPv4 /24 networks; validate routing and subnet allocations separately.</div>`;
}
function ipv4Number(value) {
  const octets = String(value || "").trim().split(".");
  if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet) || Number(octet) > 255)) return null;
  return octets.reduce((total, octet) => total * 256 + Number(octet), 0);
}
function ipInSubnet(ip, cidr) {
  const [network, prefixText] = String(cidr || "").trim().split("/");
  const prefix = prefixText === undefined ? 32 : /^\d{1,2}$/.test(prefixText) ? Number(prefixText) : NaN;
  const address = ipv4Number(ip);
  const base = ipv4Number(network);
  if (address === null || base === null || !(prefix >= 0 && prefix <= 32)) return false;
  const size = 2 ** (32 - prefix);
  return Math.floor(address / size) === Math.floor(base / size);
}
function canManageSites() {
  const context = state.tenancy;
  if (context?.mode === "private") return true;
  return Boolean(context?.canManageSites || context?.tenant?.role === "owner" ||
    context?.tenants?.find((entry) => entry.id === context?.tenant?.id)?.role === "owner");
}
function renderSites() {
  const sites = state.tenancy?.sites || [];
  const managed = canManageSites();
  const tenant = state.tenancy?.tenant;
  const cards = sites.map((site) => {
    const agents = state.data.agents.filter((agent) => agent.siteId === site.id);
    const online = agents.filter((agent) => agent.status === "online").length;
    const agentCount = Number(site.agentCount ?? agents.length);
    const deviceCount = Number(site.deviceCount ?? state.data.devices.filter((device) => device.siteId === site.id && !isRackItem(device)).length);
    const selected = state.selectedSiteId === site.id;
    const statusText = agentCount === 0 ? "Ready for an agent" :
      state.selectedSiteId !== "all" && !selected ? `${n(agentCount)} enrolled` :
        online ? `${n(online)} agent${online === 1 ? "" : "s"} online` : "No agents online";
    return `<article class="site-card ${selected ? "selected" : ""}"><div class="site-card-top"><span class="site-icon">${svg("location", 23)}</span><span class="site-card-status">${statusText}</span></div><h2>${esc(site.name)}</h2><p>${esc(site.location || "Location not specified")}</p><div class="site-metrics"><div><strong>${n(deviceCount)}</strong><span>devices</span></div><div><strong>${n(site.rackCount ?? state.data.racks.filter((rack) => rack.siteId === site.id).length)}</strong><span>racks</span></div><div><strong>${n(agentCount)}</strong><span>agents</span></div></div><div class="site-card-actions"><button class="btn small ${selected ? "quiet" : "primary"}" data-action="view-site" data-id="${esc(site.id)}">${selected ? "Viewing site" : "View site"}</button><button class="btn small quiet" data-action="show-install" data-id="${esc(site.id)}">Install agent</button>${managed ? `<button class="btn small quiet" data-action="site-enrollment-key" data-id="${esc(site.id)}">Agent key</button><button class="icon-button" data-action="edit-site" data-id="${esc(site.id)}" aria-label="Edit ${esc(site.name)}">${svg("edit", 17)}</button>` : ""}</div></article>`;
  }).join("");
  return `${pageHeader("SITE DIRECTORY", "Sites & locations", `A clear view of every place in ${tenant?.name || "your workspace"}. Deploy an agent at each site to keep its network current.`, managed ? `<button class="btn primary" data-action="new-site">${svg("plus", 17)} Add site</button>` : "")}${sites.length ? `<div class="site-grid">${cards}</div>` : `<section class="panel site-empty">${empty("Give your first site a name", "Sites keep local agents and inventory in the right place.", managed ? `<button class="btn primary" data-action="new-site">Create site</button>` : "", "location")}</section>`}<section class="panel site-how"><div><span class="site-how-icon">${svg("agent", 23)}</span><div><p class="eyebrow">DISCOVERY BY LOCATION</p><h2>One site. One local view.</h2><p>Install a Patchnest agent inside each site's network. Use its enrollment key and enter initial IPv4 CIDRs or inclusive address ranges in the installer. You can manage additional routed VLAN subnets from the web app later. By default, scans cover up to 1,024 addresses per pass and rotate through larger scopes. Configure switch polling from Agents.</p></div></div><button class="btn quiet" data-action="show-install">Agent setup</button></section>${state.tenancy?.mode === "managed" ? renderTenantPanel() : ""}`;
}
function renderTenantPanel() {
  const tenant = state.tenancy?.tenant;
  const canManage = canManageSites();
  return `<section class="panel tenant-panel"><div><p class="eyebrow">MANAGED WORKSPACE</p><h2>${esc(tenant?.name || "Tenant")}</h2><p>Inventory, agents, and enrollment keys are isolated within this tenant.</p></div><div class="tenant-panel-actions">${canManage ? `<button class="btn quiet" data-action="new-invite">${svg("plus", 16)} Invite teammate</button>` : ""}<button class="btn quiet" data-action="join-tenant">Join another tenant</button></div></section>`;
}
function agentAssetLink(release, name, label, primary = false) {
  const url = release?.assets?.[name];
  return url ? `<a class="btn ${primary ? "primary" : "quiet"}" href="${esc(url)}" target="_blank" rel="noopener" download>${svg("download", 16)}${esc(label)}</a>` : "";
}
function linuxWgetCommand(release) {
  if (!release || !/^v\d+\.\d+\.\d+$/.test(release.tag)) return "";
  const base = `https://github.com/drakkcoil/Patchnest/releases/download/${release.tag}/`;
  for (const name of ["install-linux.sh", "SHA256SUMS", "LICENSE", "patchnest-agent-linux-amd64", "patchnest-agent-linux-arm64"])
    if (release.assets?.[name] !== `${base}${name}`) return "";
  return `patchnest_arch="$(uname -m)"
case "$patchnest_arch" in
  x86_64) patchnest_arch=amd64 ;;
  aarch64|arm64) patchnest_arch=arm64 ;;
  *) echo 'Unsupported Linux architecture' >&2; false ;;
esac &&
patchnest_base='${base.slice(0, -1)}' &&
wget -O install-linux.sh "$patchnest_base/install-linux.sh" &&
wget -O "patchnest-agent-linux-$patchnest_arch" "$patchnest_base/patchnest-agent-linux-$patchnest_arch" &&
wget -O LICENSE "$patchnest_base/LICENSE" &&
wget -O SHA256SUMS "$patchnest_base/SHA256SUMS" &&
awk -v binary="patchnest-agent-linux-$patchnest_arch" 'NF == 2 && ($2 == "install-linux.sh" || $2 == binary || $2 == "LICENSE") { print; seen[$2]++ } END { if (seen["install-linux.sh"] != 1 || seen[binary] != 1 || seen["LICENSE"] != 1) exit 1 }' SHA256SUMS > patchnest-selected.sha256 &&
sha256sum -c patchnest-selected.sha256 &&
sudo bash ./install-linux.sh "./patchnest-agent-linux-$patchnest_arch"`;
}
function agentTrustDetails() {
  return state.tlsTrust || (state.authUser?.isPlatformAdmin ? state.tlsSettings : null);
}
function renderAgentTrustNotice() {
  if (state.demo) return "";
  const trust = agentTrustDetails();
  const activeMode = trust?.activeMode || trust?.mode;
  if (activeMode === "self-signed") {
    const fingerprint = trust.certificate?.fingerprint256;
    return `<div class="agent-trust-note"><span class="agent-trust-icon">${svg("lock", 21)}</span><div class="agent-trust-copy"><p class="eyebrow">AGENT CERTIFICATE TRUST</p><strong>Give remote agents the local certificate.</strong><p>From the Patchnest server or a verified connection, download its public PEM. Verify the fingerprint on the server, then select the PEM in the Windows installer's <strong>CA certificate</strong> field or enter its path at the Linux installer's CA certificate prompt.</p>${fingerprint ? `<small>SHA-256 fingerprint <code>${esc(fingerprint)}</code></small>` : ""}</div><button type="button" class="btn quiet" data-action="tls-download-cert">${svg("download", 16)}Download agent trust certificate</button></div>`;
  }
  if (activeMode === "manual") {
    return `<div class="agent-trust-note manual"><span class="agent-trust-icon">${svg("lock", 21)}</span><div class="agent-trust-copy"><p class="eyebrow">PRIVATE CA CERTIFICATES</p><strong>Use your issuing CA for agent trust.</strong><p>If your uploaded certificate comes from a private CA, choose that CA's stable PEM in the installer. A downloaded server leaf may change at renewal.</p></div></div>`;
  }
  return "";
}
function renderAgentDownloads() {
  const release = state.agentReleases[0];
  const command = linuxWgetCommand(release);
  const site = activeSite();
  const context = site ? `Ready to install at ${esc(site.name)}?` : "Deploy one agent at each site.";
  const statusText = state.releaseLoading ? "Checking releases…" : release ? `Official v${esc(release.version)}` : "Release catalog unavailable";
  const windows = `${agentAssetLink(release, "Patchnest-Agent-Setup-amd64.exe", "Download for x64", true)}${agentAssetLink(release, "Patchnest-Agent-Setup-arm64.exe", "Download for ARM64")}`;
  const linux = agentAssetLink(release, "install-linux.sh", "Download installer", true);
  const binaries = `${agentAssetLink(release, "patchnest-agent-linux-amd64", "amd64 binary")}${agentAssetLink(release, "patchnest-agent-linux-arm64", "arm64 binary")}${agentAssetLink(release, "LICENSE", "License")}${agentAssetLink(release, "SHA256SUMS", "SHA256SUMS")}`;
  return `<section class="panel agent-downloads" aria-label="Agent downloads"><div class="agent-downloads-head"><div><p class="eyebrow">DOWNLOAD THE AGENT</p><h2>Start discovery at a site.</h2><p>Choose a machine on the local network. Each installer asks for the site's enrollment key and authorized IPv4 CIDRs or inclusive ranges. Add more routed subnet and VLAN scopes later from the web app without reinstalling. Larger scopes rotate through scans of up to 1,024 addresses per pass by default.</p></div><span class="agent-download-version">${svg("check", 15)}${statusText}</span></div>${release ? `<div class="agent-download-grid"><article class="agent-download-card"><span class="agent-download-icon">${svg("devices", 23)}</span><p class="eyebrow">WINDOWS</p><h3>Guided setup</h3><p>Run the installer as an administrator. It configures and starts the agent for you.</p><div class="agent-download-actions">${windows}</div><small>Use x64 for most PCs, or ARM64 for Windows on ARM.</small></article><article class="agent-download-card"><span class="agent-download-icon">${svg("server", 23)}</span><p class="eyebrow">LINUX</p><h3>Installer or terminal</h3><p>Download the script or use <code>wget</code> to get the matching binary and installer together. Setup prompts for site and authorized IPv4 CIDRs or inclusive ranges, then creates a systemd service.</p><div class="agent-download-actions">${linux}${command ? `<button class="btn quiet" data-action="copy-linux-wget">${svg("copy", 16)}Copy wget install</button>` : ""}</div><div class="agent-binary-links"><span>Direct downloads</span>${binaries}</div></article></div>` : `<div class="agent-download-unavailable"><span>${svg("info", 22)}</span><div><strong>${state.releaseLoading ? "Loading official packages" : "Packages could not be loaded"}</strong><p>${state.releaseError ? esc(state.releaseError) : state.releaseLoading ? "The latest Windows and Linux downloads will appear here shortly." : "Try again, or open the official release page."}</p></div><button class="btn quiet" data-action="refresh-agent-releases">Retry</button><a class="btn quiet" href="https://github.com/drakkcoil/Patchnest/releases/latest" target="_blank" rel="noopener">Official release</a></div>`}${renderAgentTrustNotice()}<div class="agent-download-foot"><span>${svg("location", 16)}${context} Use its enrollment key when prompted.</span><button class="btn quiet" data-action="show-install">Site setup & instructions ${svg("chevron", 15)}</button></div></section>`;
}
function renderAgents() {
  const agents = state.data.agents;
  const selected = byId(state.selectedAgentId, agents) || agents[0];
  const header = `${pageHeader("Local discovery", "Agents & discovery", "See what is connected, then collect device identity and port evidence automatically.", `<button class="btn primary" data-action="show-install">${svg("download")}Download agent</button>`)}`;
  const collectors = `${agents.length ? `<div class="section-intro"><div><p class="eyebrow">COLLECTORS</p><h2>Your agents</h2></div><span>${n(agents.length)} enrolled</span></div><div class="agent-grid">${agents.map((a) => `<section class="panel agent-card agent-card-new ${selected?.id === a.id ? "selected" : ""}"><button type="button" class="agent-pick" data-agent="${esc(a.id)}" aria-label="View ${esc(a.name || a.hostname || "agent")}"><span class="agent-icon">${svg("agent")}</span><span class="agent-identity"><strong>${esc(a.name || a.hostname || "Unnamed agent")}</strong><small>${esc([siteName(a.siteId), a.hostname, a.platform || a.os].filter(Boolean).join(" · "))}</small></span></button><div class="agent-card-side">${status(a.status)}<small>Last seen ${esc(dateAgo(a.lastSeenAt))}</small><button class="btn small quiet" data-action="configure-agent" data-id="${esc(a.id)}">${svg("settings", 15)}Configure</button></div></section>`).join("")}</div>${renderAgentOperations(selected)}${renderAgentTopology(selected)}${renderAgentActivity(selected)}` : ""}`;
  const downloads = renderAgentDownloads();
  const intro = `<section class="discovery-hero"><div><p class="eyebrow">BEYOND AN IP SCAN</p><h2>Follow the signal<br>to the switch port.</h2><p>SNMP gives Patchnest interface and forwarding data. LLDP and CDP reveal announced neighbors, so you can see both ends of a connection when equipment reports them.</p></div><div class="discovery-hero-art" aria-hidden="true"><span>${svg("switch", 29)}</span><i></i><span>${svg("network", 24)}</span><i></i><span>${svg("devices", 24)}</span></div></section><div class="discovery-capabilities"><div><span class="cap-icon">${svg("activity")}</span><strong>SNMP v1, v2c & v3</strong><small>Credential profiles and per-device overrides</small></div><div><span class="cap-icon">${svg("link")}</span><strong>LLDP & CDP</strong><small>Neighbor and local-port evidence</small></div><div><span class="cap-icon">${svg("switch")}</span><strong>Port & MAC tables</strong><small>Interfaces and forwarding entries</small></div></div>`;
  const onboarding = `<section class="panel onboarding discovery-onboarding"><p class="eyebrow">GET CONNECTED</p><h2>${agents.length ? "Expand your view" : "Bring your network into view"}</h2><p>Install a Patchnest agent at each site on a Windows or Linux machine inside that local network. Set the initial IPv4 scope during installation, then add or change subnet and VLAN ranges here alongside SNMP credentials. The agent probes discovered devices, reads available identity and port data, and rotates through larger scopes. It connects outbound and applies saved settings on its next poll.</p><div class="steps"><div class="step"><span class="step-num">1</span><h3>Install</h3><p>Run the lightweight collector on a local host.</p></div><div class="step"><span class="step-num">2</span><h3>Configure</h3><p>Enable automatic SNMP discovery and add read-only credentials.</p></div><div class="step"><span class="step-num">3</span><h3>Explore</h3><p>Inspect device identities, neighbors, interfaces, and learned MAC addresses.</p></div></div><div class="detail-actions"><button class="btn primary" data-action="show-install">View setup instructions</button><a class="btn quiet" href="https://github.com/drakkcoil/Patchnest/tree/main/agent" target="_blank" rel="noopener">Agent source</a></div></section>`;
  return agents.length ? header + collectors + downloads + onboarding : header + downloads + intro + onboarding;
}
function agentDurationMs(raw) {
  if (!raw || typeof raw !== "string") return null;
  let parsed = "";
  let total = 0;
  const units = { h: 3600000, m: 60000, s: 1000, ms: 1 };
  for (const match of raw.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    parsed += match[0];
    total += Number(match[1]) * units[match[2]];
  }
  return parsed === raw && Number.isFinite(total) && total > 0 ? total : null;
}
function expectedNextAgentCheck(agent) {
  if (agent.status !== "online") return "Waiting for agent to reconnect";
  if (!agent.updateStatusAt) return "Awaiting first status report";
  const interval = agentDurationMs(agent.updateCheckInterval);
  if (!interval) return "Next check follows the agent's configured schedule";
  const left = interval - (Date.now() - new Date(agent.updateStatusAt).getTime());
  if (!Number.isFinite(left) || left <= 0) return "Estimated next check is due now";
  return `Estimated next check in about ${Math.max(1, Math.ceil(left / 60000))} min`;
}
function agentSupportsWebScope(agent) {
  const match = String(agent?.version || "").replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return major > 0 || minor > 5 || (minor === 5 && patch >= 15);
}
function renderAgentOperations(agent) {
  if (!agent) return "";
  const current = agent.version || "Not reported yet";
  const latest = state.agentReleases[0];
  const pinned = agent.desiredVersion;
  const target = pinned || (agent.autoUpdate ? latest?.version : null);
  const targetSummary = target ? (target === agent.version ? "Current version matches policy" : `Target v${esc(target)}`) : "";
  const updateState = agent.updateState || "idle";
  const updating = updateState === "downloading" || updateState === "applying";
  const releaseOptions = state.agentReleases.map((release) => `<option value="${esc(release.version)}" ${release.version === (pinned || latest?.version) ? "selected" : ""}>v${esc(release.version)}</option>`).join("");
  const updateDisabled = !agent.updateEnabled;
  const platform = [agent.platform || agent.os, agent.arch].filter(Boolean).join(" / ") || "Awaiting first report";
  const installType = { systemd: "Linux service", "windows-service": "Windows service", "windows-task": "Windows scheduled task (legacy)", manual: "Manual" }[agent.installType] || "Not reported";
  const networks = Array.isArray(agent.networks) && agent.networks.length ? agent.networks : agent.scanCidrs || [];
  const stateTitle = { idle: "Ready", downloading: "Downloading", applying: "Applying update", succeeded: "Up to date", failed: "Update failed" }[updateState] || "Ready";
  const releaseMessage = state.releaseLoading ? "Checking official releases…" : state.releaseError ? `Release catalog unavailable: ${esc(state.releaseError)}` : state.agentReleases.length ? `${n(state.agentReleases.length)} verified releases available` : "No complete official release is available yet.";
  const policyTitle = agent.autoUpdate ? "Automatic updates on" : pinned ? `Pinned to v${esc(pinned)}` : "Manual updates";
  const migrationNotice = agent.installType === "windows-task" ? `<div class="update-alert" role="note">This agent still starts through Task Scheduler. Rerun the latest Windows installer on this machine to migrate it to a service; a web-managed binary update only replaces the executable. <button class="btn small quiet" data-action="show-install">Get installer</button></div>` : "";
  const desiredRevision = Number(agent.configRevision || 0);
  const appliedRevision = Number(agent.appliedConfigRevision || 0);
  const configPending = desiredRevision > 0 && appliedRevision < desiredRevision;
  const legacyUnconfirmed = configPending && !agentSupportsWebScope(agent);
  const configTitle = legacyUnconfirmed ? "Settings confirmation unavailable" : configPending ? "Settings waiting for agent" : "Settings applied by agent";
  const configDetail = legacyUnconfirmed
    ? "This agent version cannot confirm applied settings. Existing SNMP may be active; new web-managed scopes require v0.5.15 or later."
    : configPending ? `Saved revision ${desiredRevision} · the running service has not confirmed it yet`
      : `Revision ${desiredRevision} confirmed by the running service`;
  const configSync = desiredRevision ? `<div class="agent-config-sync ${configPending ? "pending" : "applied"}" role="status"><span>${svg(configPending ? "activity" : "check", 18)}</span><div><strong>${configTitle}</strong><small>${esc(configDetail)}</small></div><button class="btn small quiet" data-action="refresh-agent-status">${svg("activity", 14)}Check status</button></div>` : "";
  return `<section class="panel agent-operations" aria-label="Agent details and updates"><div class="agent-ops-head"><div><p class="eyebrow">SELECTED COLLECTOR</p><h2>${esc(agent.name || agent.hostname || "Agent")}</h2><p>${esc(agent.hostname || "Hostname pending")} <span aria-hidden="true">·</span> ${esc(platform)}</p></div><div class="agent-ops-version"><small>Running version</small><strong>${esc(current === "Not reported yet" ? current : `v${current}`)}</strong><span>${status(agent.status)}</span></div></div><div class="agent-ops-facts"><div><small>Installation</small><strong>${esc(installType)}</strong></div><div><small>Scan interval</small><strong>${esc(agent.scanInterval || "Not reported")}</strong></div><div><small>Last heartbeat</small><strong>${esc(dateAgo(agent.lastSeenAt))}</strong></div><div><small>Last update</small><strong>${esc(dateAgo(agent.lastUpdateAt))}</strong></div></div>${migrationNotice}${configSync}<div class="agent-ops-networks"><span>${svg("network", 16)} Reported scan scope</span><div>${networks.length ? networks.map((network) => `<code>${esc(network)}</code>`).join("") : `<small>Not reported yet</small>`}</div></div><div class="agent-update-zone"><div class="agent-update-copy"><div class="agent-update-title"><span class="update-indicator ${esc(updateState)}">${svg(updating ? "activity" : updateState === "failed" ? "info" : "check", 18)}</span><div><h3>Agent updates</h3><p>${policyTitle} <span aria-hidden="true">·</span> ${stateTitle}${targetSummary ? ` <span aria-hidden="true">·</span> ${targetSummary}` : ""}</p></div></div><p class="update-cadence">${esc(expectedNextAgentCheck(agent))}${agent.updateCheckInterval ? ` · Checks every ${esc(agent.updateCheckInterval)} while running.` : "."}</p>${updateDisabled ? `<div class="update-alert">Remote updates are disabled locally. You can set a policy here; the agent will apply it only after local updates are enabled.</div>` : ""}${agent.updateError ? `<div class="update-alert error" role="alert">${esc(agent.updateError)}</div>` : ""}</div><div class="agent-update-controls"><div class="update-policy"><div><strong>Keep this agent current</strong><small>Use the latest complete stable release</small></div><button class="update-switch ${agent.autoUpdate ? "active" : ""}" data-action="toggle-agent-auto-update" data-id="${esc(agent.id)}" role="switch" aria-checked="${agent.autoUpdate ? "true" : "false"}" aria-label="Automatic updates"><i></i></button></div><div class="update-release"><label for="agent-release-select">Install a release</label><div class="update-release-row"><select id="agent-release-select" aria-label="Official agent release" ${!state.agentReleases.length ? "disabled" : ""}>${releaseOptions || '<option value="">No release available</option>'}</select><button class="btn primary" data-action="install-agent-release" data-id="${esc(agent.id)}" ${!state.agentReleases.length ? "disabled" : ""}>${svg("download", 16)}Install</button></div><small>Choosing a release pins this agent until automatic updates are turned on.</small></div>${pinned ? `<button class="update-clear" data-action="clear-agent-update" data-id="${esc(agent.id)}">Clear pinned version</button>` : ""}<div class="update-catalog"><span>${releaseMessage}</span>${latest ? `<a href="${esc(latest.url)}" target="_blank" rel="noopener">View release ${svg("chevron", 14)}</a>` : `<button data-action="refresh-agent-releases">Retry ${svg("chevron", 14)}</button>`}</div></div></div></section>`;
}
function agentEventLevel(event) {
  return event?.level === "error" ? "error" : event?.level === "warning" ? "warning" : "info";
}
function agentEventTime(raw) {
  if (!raw || !Number.isFinite(new Date(raw).getTime())) return "Time unavailable";
  return new Date(raw).toLocaleString();
}
function renderAgentActivity(agent) {
  if (!agent) return "";
  const activity = state.agentActivity[agent.id] || {};
  const events = activity.events || [];
  const runs = activity.runs || [];
  const latest = runs[0];
  const latestSwitch = runs.find((run) => Number(run.switchCount) > 0);
  const issueCount = events.filter((event) => agentEventLevel(event) !== "info").length;
  const filtered = state.activityFilter === "issues" ? events.filter((event) => agentEventLevel(event) !== "info") : events;
  const visible = state.activityExpanded ? filtered : filtered.slice(0, 12);
  const runStatus = latest ? `Last discovery report ${dateAgo(latest.receivedAt)}${latestSwitch ? ` · SNMP report ${dateAgo(latestSwitch.receivedAt)}` : " · No SNMP report yet"}` :
    agent.status === "online" ? "Heartbeat received; no discovery report yet" : "No discovery report received";
  const activityState = activity.loading ? "Refreshing activity…" : activity.error ? "Activity could not fully refresh" :
    activity.loadedAt ? `Updated ${dateAgo(activity.loadedAt)}` : "Checking activity…";
  const rows = visible.map((event) => {
    const level = agentEventLevel(event);
    const at = event.at || event.receivedAt;
    const category = String(event.category || "agent").replace(/-/g, " ");
    return `<li class="agent-event ${level}"><span class="agent-event-mark">${svg(level === "error" ? "info" : level === "warning" ? "clock" : "check", 16)}</span><div class="agent-event-content"><div class="agent-event-meta"><span class="agent-event-category">${esc(category)}</span><span class="agent-event-level">${level === "info" ? "Info" : level === "warning" ? "Warning" : "Error"}</span>${event.targetIp ? `<code>${esc(event.targetIp)}</code>` : ""}<time datetime="${esc(at || "")}" title="${esc(agentEventTime(at))}">${esc(dateAgo(at))}</time></div><p>${esc(event.message || "Agent event")}</p></div></li>`;
  }).join("");
  const emptyMessage = activity.loading && !activity.loadedAt ? "Loading agent activity…" :
    state.activityFilter === "issues" && events.length ? "No warnings or errors in the latest events." :
    agent.status === "online" ? "No activity events have arrived yet. Heartbeats only show the service is connected; the next scan will report configuration, SNMP, and upload results here." :
    "No activity events have arrived from this agent yet.";
  return `<section class="panel agent-activity" id="agent-activity" aria-label="Agent activity"><div class="agent-activity-head"><div><p class="eyebrow">AGENT ACTIVITY</p><h2>What this collector is doing</h2><p>${esc(runStatus)} · ${esc(activityState)}</p></div><button class="btn small quiet" data-action="refresh-agent-activity" data-id="${esc(agent.id)}" ${activity.loading ? "disabled" : ""}>${svg("activity", 15)}Refresh activity</button></div><div class="agent-activity-summary"><div><small>Last report</small><strong title="${esc(agentEventTime(latest?.receivedAt))}">${esc(dateAgo(latest?.receivedAt))}</strong></div><div><small>Last SNMP report</small><strong title="${esc(agentEventTime(latestSwitch?.receivedAt))}">${esc(dateAgo(latestSwitch?.receivedAt))}</strong></div><div><small>SNMP devices in that report</small><strong>${latestSwitch ? n(latestSwitch.switchCount) : "—"}</strong></div><div><small>Recent issues</small><strong class="${issueCount ? "has-issues" : ""}">${n(issueCount)}</strong></div></div>${!latest && agent.status === "online" ? `<div class="agent-activity-guidance">${svg("info", 18)}The agent is online, but Patchnest has not received a completed discovery report. Review configuration and scan events below.</div>` : ""}${activity.error ? `<div class="agent-activity-error" role="status">${esc(activity.error)}</div>` : ""}<div class="agent-activity-toolbar"><div role="group" aria-label="Activity filter"><button type="button" data-action="filter-agent-activity" data-filter="all" class="${state.activityFilter === "all" ? "active" : ""}" aria-pressed="${state.activityFilter === "all"}">All events</button><button type="button" data-action="filter-agent-activity" data-filter="issues" class="${state.activityFilter === "issues" ? "active" : ""}" aria-pressed="${state.activityFilter === "issues"}">Warnings & errors${issueCount ? ` <span>${n(issueCount)}</span>` : ""}</button></div><span>Latest ${n(events.length)}${activity.total > events.length ? ` of ${n(activity.total)}` : ""} events</span></div>${rows ? `<ol class="agent-event-list">${rows}</ol>` : `<div class="agent-activity-empty">${svg("activity", 23)}<p>${esc(emptyMessage)}</p></div>`}${filtered.length > 12 ? `<button class="agent-activity-more" data-action="expand-agent-activity">${state.activityExpanded ? "Show recent events" : `Show all ${n(filtered.length)} loaded events`}${svg("chevron", 14)}</button>` : ""}</section>`;
}
function renderEmptyTopology(agent) {
  const activity = state.agentActivity[agent.id] || {};
  const latest = activity.runs?.[0];
  const latestSwitch = activity.runs?.find((run) => Number(run.switchCount) > 0);
  const issue = (activity.events || []).find((event) => agentEventLevel(event) !== "info" &&
    ["discovery", "switch", "configuration"].includes(event.category));
  let explanation = "A heartbeat confirms the service is connected, but does not prove a discovery scan or SNMP poll completed.";
  if (latestSwitch) explanation = `An SNMP report with ${n(latestSwitch.switchCount)} observations arrived ${dateAgo(latestSwitch.receivedAt)}, but no current topology snapshot is available. Review configuration changes and report events below.`;
  else if (latest) explanation = `Discovery reports are reaching Patchnest (latest ${dateAgo(latest.receivedAt)}), but no SNMP report has arrived. Review configuration delivery and SNMP poll events below.`;
  else if (activity.loading && !activity.loadedAt) explanation = "Checking scan reports and agent events…";
  if (issue) explanation += ` Latest issue ${dateAgo(issue.at || issue.receivedAt)}: ${issue.message}`;
  return `<div class="topology-empty topology-empty-diagnostic"><span class="empty-icon">${svg("switch")}</span><strong>No SNMP observations yet</strong><p>${esc(explanation)}</p><div class="topology-empty-actions"><button class="btn primary" data-action="jump-agent-activity">View agent activity</button><button class="btn quiet" data-action="configure-agent" data-id="${esc(agent.id)}">Check discovery settings</button></div><small>Look for configuration delivery, SNMP poll results, and discovery report events.</small></div>`;
}
function formatSpeed(speed) {
  const bps = Number(speed);
  if (!Number.isFinite(bps) || bps <= 0) return "—";
  if (bps >= 1e9) return `${Number((bps / 1e9).toFixed(1))} Gb/s`;
  if (bps >= 1e6) return `${Number((bps / 1e6).toFixed(1))} Mb/s`;
  return `${n(bps)} b/s`;
}
function renderSwitchIdentity(sw) {
  const facts = [
    ["SNMP hostname", sw.systemName], ["Make", sw.vendor], ["Model", sw.model],
    ["Serial", sw.serial], ["Firmware", sw.firmwareRevision],
    ["Location", sw.systemLocation],
  ];
  const extras = [
    ["Object ID", sw.sysObjectId], ["Contact", sw.systemContact],
    ["Hardware revision", sw.hardwareRevision], ["Software revision", sw.softwareRevision],
  ].filter(([, value]) => value);
  return `<div class="switch-identity"><div class="switch-identity-title"><strong>Device identity</strong><small>Reported by SNMP where available</small></div><div class="switch-identity-grid">${facts.map(([label, value]) => `<div><small>${esc(label)}</small><strong title="${esc(value || "Not reported")}">${esc(value || "—")}</strong></div>`).join("")}</div>${extras.length ? `<details class="switch-identity-extra"><summary>More system details</summary><div>${extras.map(([label, value]) => `<span><small>${esc(label)}</small><strong>${esc(value)}</strong></span>`).join("")}</div></details>` : ""}</div>`;
}
function interfaceDetails(port) {
  const types = { 6: "Ethernet", 24: "Loopback", 53: "Virtual", 117: "Gigabit Ethernet", 131: "Tunnel", 135: "L2 VLAN", 136: "L3 VLAN", 161: "Link aggregate" };
  const type = port.type ? (types[port.type] || `Type ${port.type}`) : "";
  const mtu = port.mtu ? `MTU ${port.mtu}` : "";
  return [type, mtu].filter(Boolean).join(" · ");
}
function topologyPortNeighbors(port, byIndex, byName) {
  const matches = new Set(port.ifIndex == null ? [] : byIndex.get(String(port.ifIndex)) || []);
  for (const name of [port.name, port.description, port.alias]) {
    if (!name) continue;
    for (const link of byName.get(String(name).toLowerCase()) || []) matches.add(link);
  }
  return [...matches];
}
function topologyPortState(port) {
  const status = String(port.operStatus ?? "").toLowerCase();
  if (status === "up" || status === "1") return "up";
  if (status === "down" || status === "2") return "down";
  return "unknown";
}
function renderPortNeighbor(matches, learned) {
  if (matches.length) {
    return `${matches.map((link) => `<div class="interface-neighbor"><strong>${esc(link.remoteSystemName || link.remoteMgmtIp || link.remoteChassisId || "Unknown neighbor")}</strong><small>${esc([String(link.protocol || "neighbor").toUpperCase(), link.remotePortDescription || link.remotePortId].filter(Boolean).join(" · "))}</small></div>`).join("")}${learned.length ? `<small class="interface-learned-note">${n(learned.length)} MAC${learned.length === 1 ? "" : "s"} learned on this port</small>` : ""}`;
  }
  if (learned.length) return `<span class="interface-learned"><strong>${n(learned.length)} learned MAC${learned.length === 1 ? "" : "s"}</strong><small>Possible endpoints; no LLDP/CDP neighbor</small></span>`;
  return `<span class="interface-no-neighbor">No neighbor announced</span>`;
}
function renderInterfaceEvidence(interfaces, neighbors, fdb) {
  const search = state.topologyInterfaceSearch.trim().toLowerCase();
  const filter = state.topologyInterfaceFilter;
  const neighborsByIndex = new Map();
  const neighborsByName = new Map();
  const learnedByIndex = new Map();
  for (const link of neighbors) {
    if (link.localIfIndex != null) {
      const key = String(link.localIfIndex);
      if (!neighborsByIndex.has(key)) neighborsByIndex.set(key, []);
      neighborsByIndex.get(key).push(link);
    }
    if (link.localPort) {
      const key = String(link.localPort).toLowerCase();
      if (!neighborsByName.has(key)) neighborsByName.set(key, []);
      neighborsByName.get(key).push(link);
    }
  }
  for (const entry of fdb) {
    if (entry.ifIndex == null) continue;
    const key = String(entry.ifIndex);
    if (!learnedByIndex.has(key)) learnedByIndex.set(key, []);
    learnedByIndex.get(key).push(entry);
  }
  const ports = interfaces.map((port) => ({
    port,
    matches: topologyPortNeighbors(port, neighborsByIndex, neighborsByName),
    learned: port.ifIndex == null ? [] : learnedByIndex.get(String(port.ifIndex)) || [],
  }));
  const linkedCount = ports.filter(({ matches }) => matches.length).length;
  const upCount = ports.filter(({ port }) => topologyPortState(port) === "up").length;
  const visible = ports.filter(({ port, matches, learned }) => {
    if (filter === "neighbors" && !matches.length) return false;
    if ((filter === "up" || filter === "down") && topologyPortState(port) !== filter) return false;
    if (!search) return true;
    const searchable = [port.name, port.alias, port.description, port.ifIndex,
      ...matches.flatMap((link) => [link.remoteSystemName, link.remoteMgmtIp, link.remotePortId, link.remotePortDescription]),
      ...learned.map((entry) => entry.mac)].filter(Boolean).join(" ").toLowerCase();
    return searchable.includes(search);
  });
  const shown = state.topologyExpanded.interfaces ? visible : visible.slice(0, 24);
  const choices = [["all", "All ports"], ["neighbors", "Neighbors"], ["up", "Up"], ["down", "Down"]];
  return `<section class="switch-data-section interface-evidence-section" aria-label="Interfaces"><div class="switch-data-title"><h4>Interfaces</h4><span>${n(interfaces.length)} reported · ${n(linkedCount)} with neighbors · ${n(upCount)} up</span></div>${interfaces.length ? `<div class="interface-controls"><label class="interface-search">${svg("search", 16)}<input id="topology-interface-search" type="search" aria-label="Search interfaces" placeholder="Search ports, descriptions, neighbors…" value="${esc(state.topologyInterfaceSearch)}"></label><div class="interface-filters" role="group" aria-label="Filter interfaces">${choices.map(([value, label]) => `<button type="button" data-action="filter-topology-interfaces" data-filter="${value}" aria-pressed="${filter === value}" class="${filter === value ? "active" : ""}">${label}</button>`).join("")}</div></div><div class="interface-results" role="status">Showing ${n(shown.length)} of ${n(visible.length)} matching ports</div>${visible.length ? `<div class="interface-list-head" aria-hidden="true"><span>Port & description</span><span>State & speed</span><span>Neighbor evidence</span></div><ol class="interface-list">${shown.map(({ port, matches, learned }) => { const status = topologyPortState(port); const alias = port.alias || port.description || ""; const description = port.alias && port.description && port.alias !== port.description ? port.description : ""; return `<li class="interface-row"><div class="interface-port"><strong title="${esc(port.name || `ifIndex ${port.ifIndex}`)}">${esc(port.name || `ifIndex ${port.ifIndex}`)}</strong>${alias ? `<span>${esc(alias)}</span>` : `<span class="interface-empty-description">No description</span>`}${description ? `<small>${esc(description)}</small>` : ""}${interfaceDetails(port) ? `<small>${esc(interfaceDetails(port))}</small>` : ""}</div><div class="interface-health"><span class="interface-status ${status}"><i aria-hidden="true"></i>${status === "up" ? "Up" : status === "down" ? "Down" : "Unknown"}</span><small>${esc(formatSpeed(port.speedBps))}</small></div><div class="interface-connection">${renderPortNeighbor(matches, learned)}</div></li>`; }).join("")}</ol>${visible.length > 24 ? `<button class="interface-show-more" data-action="toggle-topology-table" data-table="interfaces">${state.topologyExpanded.interfaces ? "Show first 24 ports" : `Show all ${n(visible.length)} matching ports`}${svg("chevron", 16)}</button>` : ""}` : `<div class="interface-empty"><strong>No interfaces match</strong><p>Try another port, neighbor, or status filter.</p><button type="button" data-action="clear-topology-interface-filters">Clear filters</button></div>`}</div>` : `<p class="topology-muted">No interface table reported.</p>`}</section>`;
}
function renderAgentTopology(agent) {
  if (!agent) return "";
  const topology = state.agentTopologies[agent.id];
  const switches = topology?.switches || [];
  const current = switches.find((s) => s.ip === state.selectedSwitchIp) || switches[0];
  const neighbors = current?.neighbors || [];
  const interfaces = current?.interfaces || [];
  const fdb = current?.fdb || [];
  const totalNeighbors = switches.reduce((sum, sw) => sum + (sw.neighbors?.length || 0), 0);
  const totalPorts = switches.reduce((sum, sw) => sum + (sw.interfaces?.length || 0), 0);
  return `<section class="panel topology-panel"><div class="panel-header"><div><p class="eyebrow">TOPOLOGY EVIDENCE</p><h2 class="panel-title">${esc(agent.name || agent.hostname || "Agent")} discovery</h2><p class="panel-subtitle">Observed SNMP device data from this agent. Neighbor links that name both ports are saved as cables.</p></div><button class="btn small quiet" data-action="refresh-topology" data-id="${esc(agent.id)}">${svg("activity", 15)}Refresh</button></div>${state.topologyLoading && state.selectedAgentId === agent.id ? `<div class="topology-empty">Reading SNMP observations…</div>` : topology?.error ? `<div class="topology-empty">${esc(topology.error)}</div>` : !topology ? `<div class="topology-empty">Loading SNMP observations…</div>` : !switches.length ? renderEmptyTopology(agent) : `<div class="topology-stats"><div><strong>${n(switches.length)}</strong><span>SNMP devices</span></div><div><strong>${n(totalPorts)}</strong><span>interfaces</span></div><div><strong>${n(totalNeighbors)}</strong><span>neighbors</span></div><div><strong>${n(switches.reduce((sum, sw) => sum + (sw.fdb?.length || 0), 0))}</strong><span>learned MACs</span></div></div><div class="topology-workspace"><div class="switch-list">${switches.map((sw) => `<button class="switch-choice ${sw === current ? "selected" : ""}" data-switch-ip="${esc(sw.ip)}"><span class="switch-choice-icon">${svg("switch", 18)}</span><span><strong>${esc(sw.displayName || sw.systemName || sw.ip)}</strong><small>${esc(sw.deviceType === "other" ? "SNMP device" : "Switch")} · ${esc(sw.ip)} · ${esc(dateAgo(sw.observedAt))}</small></span><span class="switch-choice-count">${sw.error ? "Poll failed" : `${n(sw.neighbors?.length || 0)} links`}</span></button>`).join("")}</div><div class="switch-data"><div class="switch-data-head"><div><h3>${esc(current.displayName || current.systemName || current.ip)}</h3>${current.displayName && current.systemName && current.displayName !== current.systemName ? `<p class="switch-observed-name">SNMP hostname: ${esc(current.systemName)}</p>` : ""}<p>${esc(current.systemDescription || current.ip)}</p></div><div class="switch-data-head-actions">${current.deviceId ? `<button class="btn small quiet" data-action="rename-device" data-id="${esc(current.deviceId)}">${svg("edit", 14)}Rename</button>` : ""}${current.error ? `<span class="tag amber">Poll failed</span>` : `<span class="tag green">${current.discoveryMode === "auto" ? "Auto-discovered" : "SNMP observed"}</span>`}</div></div>${renderSwitchIdentity(current)}${current.error ? `<div class="topology-poll-error" role="status"><strong>SNMP poll failed</strong><p>${esc(current.error)}</p><small>Last attempt ${esc(dateAgo(current.observedAt))}. Check the device address, authorized CIDR or range, credentials, and enabled MIBs.</small></div>` : ""}${Array.isArray(current.warnings) && current.warnings.length ? `<div class="topology-poll-warning">${current.warnings.map((warning) => `<p>${esc(warning)}</p>`).join("")}</div>` : ""}<p class="topology-mobile-hint">Swipe tables sideways to see every column.</p><div class="switch-data-section"><div class="switch-data-title"><h4>Announced neighbors</h4><span>${n(neighbors.length)} found</span>${neighbors.length > 50 ? `<button class="panel-link topology-expand" data-action="toggle-topology-table" data-table="neighbors">${state.topologyExpanded.neighbors ? "Show first 50" : `Show all ${n(neighbors.length)}`}</button>` : ""}</div>${neighbors.length ? `<div class="table-scroll"><table class="data-table topology-table"><thead><tr><th>Local port</th><th>Remote device</th><th>Remote port</th><th>Protocol</th></tr></thead><tbody>${(state.topologyExpanded.neighbors ? neighbors : neighbors.slice(0, 50)).map((link) => `<tr><td class="mono">${esc(link.localPort || interfaceName(interfaces, link.localIfIndex))}</td><td><strong>${esc(link.remoteSystemName || link.remoteMgmtIp || link.remoteChassisId || "Unknown neighbor")}</strong>${link.remoteMgmtIp ? `<small>${esc(link.remoteMgmtIp)}</small>` : ""}${link.remoteSystemDescription ? `<small>${esc(link.remoteSystemDescription)}</small>` : ""}</td><td class="mono">${esc(link.remotePortDescription || link.remotePortId || "—")}${link.remotePortDescription && link.remotePortId && link.remotePortDescription !== link.remotePortId ? `<small>Port ID: ${esc(link.remotePortId)}</small>` : ""}</td><td><span class="tag ${link.protocol === "lldp" ? "green" : "blue"}">${esc(String(link.protocol || "").toUpperCase())}</span></td></tr>`).join("")}</tbody></table></div>` : `<p class="topology-muted">No LLDP or CDP neighbors reported.</p>`}</div>${renderInterfaceEvidence(interfaces, neighbors, fdb)}<div class="switch-data-section"><div class="switch-data-title"><h4>Forwarding table</h4><span>${n(fdb.length)} learned MACs</span>${fdb.length > 50 ? `<button class="panel-link topology-expand" data-action="toggle-topology-table" data-table="fdb">${state.topologyExpanded.fdb ? "Show first 50" : `Show all ${n(fdb.length)}`}</button>` : ""}</div>${fdb.length ? `<div class="table-scroll"><table class="data-table topology-table"><thead><tr><th>MAC address</th><th>Port</th><th>VLAN</th></tr></thead><tbody>${(state.topologyExpanded.fdb ? fdb : fdb.slice(0, 50)).map((entry) => `<tr><td class="mono">${esc(entry.mac)}</td><td class="mono">${esc(interfaceName(interfaces, entry.ifIndex) || `Bridge port ${entry.bridgePort}`)}</td><td>${esc(entry.vlan ?? "—")}</td></tr>`).join("")}</tbody></table></div>` : `<p class="topology-muted">No forwarding entries reported.</p>`}</div></div></div>`}</section>`;
}
function interfaceName(interfaces, index) {
  const port = interfaces.find((item) => String(item.ifIndex) === String(index));
  return port?.name || (index != null ? `ifIndex ${index}` : "—");
}
function renderAccountSettings() {
  const user = state.authUser;
  if (!user) return "";
  const local = user.provider === "local";
  const provider = user.provider === "entra" ? "Microsoft Entra ID" : user.provider === "ldap" ? "LDAP directory" : "Local account";
  return `<section class="panel account-panel" aria-label="Your account"><div class="account-panel-head"><span class="account-panel-icon">${svg("devices", 22)}</span><div><p class="eyebrow">YOUR ACCOUNT</p><h2>Make this workspace yours.</h2><p>Your profile and sign-in details in one place.</p></div><span class="account-provider">${esc(provider)}</span></div><div class="account-profile-meta"><div><small>USERNAME</small><strong>${esc(user.username || "—")}</strong></div><div><small>SIGN-IN METHOD</small><strong>${esc(provider)}</strong></div></div>${local ? `<form id="account-profile-form" class="account-profile-form"><div class="form-grid"><div class="field"><label for="account-display-name">Display name</label><input id="account-display-name" name="displayName" value="${esc(user.displayName || "")}" minlength="3" maxlength="120" autocomplete="name" required><small>Shown to your teammates in Patchnest.</small></div><div class="field"><label for="account-email">Email address</label><input id="account-email" name="email" type="email" value="${esc(user.email || "")}" autocomplete="email" placeholder="you@example.com"><small>Optional account contact address.</small></div></div><div id="profile-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><button type="submit" class="btn primary">Save profile</button></div></form><details class="account-password"><summary><span class="account-password-lock">${svg("lock", 17)}</span><span><strong>Change password</strong><small>Use a new password with at least 12 characters.</small></span>${svg("down", 16)}</summary><form id="account-password-form"><div class="form-grid"><div class="field"><label for="account-current-password">Current password</label><input id="account-current-password" name="currentPassword" type="password" autocomplete="current-password" required></div><div class="field"><label for="account-new-password">New password</label><input id="account-new-password" name="newPassword" type="password" autocomplete="new-password" minlength="12" required></div><div class="field full"><label for="account-confirm-password">Confirm new password</label><input id="account-confirm-password" name="confirmPassword" type="password" autocomplete="new-password" minlength="12" required></div></div><div id="password-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><button type="submit" class="btn primary">Update password</button></div></form></details>` : `<div class="account-managed-note">${svg("info", 18)}<span>Your profile and password are managed by ${esc(provider)}. Update them through your organization’s identity provider.</span></div>`}</section>`;
}
function tlsDate(value) {
  if (!value) return "Not available";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not available" : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
function renderTlsSettings() {
  if (!state.authUser?.isPlatformAdmin || state.demo) return "";
  const tls = state.tlsSettings;
  if (!tls) {
    return `<section class="panel tls-panel"><div class="tls-hero"><span class="tls-hero-icon">${svg("lock", 26)}</span><div><p class="eyebrow">HTTPS & CERTIFICATES</p><h2>Protect every connection.</h2><p>${esc(state.tlsError || "Loading certificate status…")}</p></div><button class="btn quiet" data-action="tls-refresh">${svg("activity", 16)}Retry</button></div></section>`;
  }
  const mode = state.tlsModeChoice || (tls.mode === "manual" ? "manual" : "letsencrypt");
  const activeMode = tls.activeMode || tls.mode;
  const cert = tls.certificate || {};
  const acme = tls.letsEncrypt || {};
  const certValid = Boolean(cert.validTo && Date.parse(cert.validTo) > Date.now());
  const certLabel = activeMode === "letsencrypt" ? "Let's Encrypt" : activeMode === "manual" ? "Uploaded certificate" : "Local certificate";
  const acmeStatus = String(acme.status || "").toLowerCase();
  const statusLabel = tls.mode === "letsencrypt" && acmeStatus === "error" ? "Needs attention" : tls.mode === "letsencrypt" && acmeStatus === "pending" ? "Issuing certificate" : activeMode === "self-signed" ? "Local certificate" : certValid ? "HTTPS active" : "Certificate pending";
  const statusClass = statusLabel === "HTTPS active" ? "good" : statusLabel === "Needs attention" ? "bad" : "pending";
  const currentOrigin = tls.publicOrigin || location.origin;
  let publicHostname = "";
  try { publicHostname = new URL(currentOrigin).hostname; } catch { /* Keep the hostname field blank. */ }
  const certDetails = cert.subject || cert.validTo ? `<div class="tls-cert-details"><div><small>CERTIFICATE</small><strong>${esc(cert.subject || "Unknown subject")}</strong></div><div><small>ISSUER</small><strong>${esc(cert.issuer || "Unknown issuer")}</strong></div><div><small>EXPIRES</small><strong>${esc(tlsDate(cert.validTo))}</strong></div>${cert.dnsNames?.length ? `<div><small>HOSTNAMES</small><strong>${esc(cert.dnsNames.join(", "))}</strong></div>` : ""}</div>` : `<div class="tls-cert-empty">${svg("info", 17)}Certificate details will appear here once issuance completes.</div>`;
  const acmeAlert = tls.mode === "letsencrypt" && acme.lastError ? `<div class="tls-alert" role="status"><strong>Last issuance attempt failed</strong><span>${esc(acme.lastError)}</span></div>` : "";
  const localCertNotice = activeMode === "self-signed" ? `<div class="tls-notice">${svg("info", 18)}<span>Complete first certificate setup on the server or a verified local connection. Trust or verify this local certificate before uploading a private key, then choose Let's Encrypt or your own certificate.</span></div>` : "";
  const acmeForm = `<form id="tls-letsencrypt-form" class="tls-config-form"><div class="tls-form-heading"><span class="tls-form-icon">${svg("activity", 19)}</span><div><strong>Automatic certificate</strong><p>Patchnest requests and renews a trusted certificate for your public hostname.</p></div></div><div class="form-grid"><div class="field"><label for="tls-domain">Public hostname</label><input id="tls-domain" name="domain" value="${esc(acme.domain || publicHostname)}" placeholder="patchnest.example.com" autocomplete="url" required><small>This hostname must match the public app address. Point its DNS to this server first.</small></div><div class="field"><label for="tls-email">Renewal email</label><input id="tls-email" name="email" type="email" value="${esc(acme.email || "")}" placeholder="admin@example.com" autocomplete="email" required><small>Used by the certificate authority for important notices.</small></div></div><div class="tls-steps"><span>1 <strong>DNS</strong> points here</span><span>2 <strong>Port 80</strong> allows the ACME challenge</span><span>3 <strong>Port 443</strong> serves Patchnest</span></div><p class="tls-explain">Port 80 serves only certificate challenges and redirects visitors to HTTPS. App, API, and agent traffic uses HTTPS. Let's Encrypt cannot issue for localhost or private IPs; upload a certificate for internal hosts.</p><label class="tls-terms"><input type="checkbox" name="acceptTerms" required><span>I agree to the current <a href="https://letsencrypt.org/repository/" target="_blank" rel="noopener">Let's Encrypt Subscriber Agreement</a>.</span></label><div id="tls-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><button type="submit" class="btn primary">${svg("check", 16)}Save & request certificate</button></div></form>`;
  const manualForm = `<form id="tls-manual-form" class="tls-config-form"><div class="tls-form-heading"><span class="tls-form-icon">${svg("lock", 19)}</span><div><strong>Your certificate</strong><p>Upload a PEM certificate chain and its matching private key.</p></div></div><div class="tls-upload-grid"><label class="tls-upload"><span>${svg("download", 18)}</span><strong>Certificate chain</strong><small>.pem or .crt · include intermediate certificates</small><input type="file" name="certificateFile" accept=".pem,.crt,.cer,text/plain"></label><label class="tls-upload"><span>${svg("lock", 18)}</span><strong>Private key</strong><small>.pem or .key · must match the certificate</small><input type="file" name="privateKeyFile" accept=".pem,.key,text/plain"></label></div><details class="tls-paste"><summary>Paste PEM text instead ${svg("down", 15)}</summary><div class="form-grid"><div class="field full"><label for="tls-cert-pem">Certificate chain PEM</label><textarea id="tls-cert-pem" name="certificatePem" rows="5" spellcheck="false" autocomplete="off" placeholder="-----BEGIN CERTIFICATE-----"></textarea></div><div class="field full"><label for="tls-key-pem">Private key PEM</label><textarea id="tls-key-pem" name="privateKeyPem" rows="5" spellcheck="false" autocomplete="off" placeholder="-----BEGIN PRIVATE KEY-----"></textarea></div></div></details><p class="tls-explain">Use this option for internal hostnames, private PKI, or certificates from another provider. Your private key is submitted to this Patchnest server over HTTPS and is never displayed again.</p><div id="tls-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><button type="submit" class="btn primary">${svg("check", 16)}Save certificate</button></div></form>`;
  return `<section class="panel tls-panel" aria-label="HTTPS and certificates"><div class="tls-hero"><span class="tls-hero-icon">${svg("lock", 26)}</span><div><p class="eyebrow">HTTPS & CERTIFICATES</p><h2>One secure front door.</h2><p>Manage the certificate that protects your web app, API, and agent connections.</p></div><span class="tls-status ${statusClass}"><i></i>${esc(statusLabel)}</span></div><div class="tls-current"><div class="tls-origin"><small>PUBLIC APP ADDRESS</small><div><code>${esc(currentOrigin)}</code><button type="button" class="icon-button" data-action="tls-copy-origin" aria-label="Copy public app address" title="Copy public app address">${svg("copy", 16)}</button></div><span>${esc(certLabel)}${tls.mode === "letsencrypt" && acme.nextRenewalAt ? ` · Next renewal ${esc(tlsDate(acme.nextRenewalAt))}` : ""}</span></div><button type="button" class="btn quiet" data-action="tls-refresh" aria-label="Refresh certificate status">${svg("activity", 16)}Refresh status</button></div>${certDetails}${localCertNotice}${state.tlsError ? `<div class="tls-alert" role="alert"><strong>Could not refresh certificate status</strong><span>${esc(state.tlsError)}</span></div>` : ""}${acmeAlert}<div class="tls-config"><div class="tls-config-head"><div><p class="eyebrow">CERTIFICATE METHOD</p><h3>Choose how to secure Patchnest.</h3></div>${tls.mode === "letsencrypt" ? `<button type="button" class="btn quiet" data-action="tls-renew">${svg("activity", 15)}Renew now</button>` : ""}</div><div class="tls-mode-grid" role="group" aria-label="Certificate method"><button type="button" class="tls-mode ${mode === "letsencrypt" ? "selected" : ""}" data-action="tls-mode" data-mode="letsencrypt" aria-pressed="${mode === "letsencrypt"}"><span class="tls-mode-icon">${svg("activity", 21)}</span><strong>Let's Encrypt</strong><small>Automatic issuance and renewal for a public hostname.</small><span class="tls-mode-pill">Recommended</span></button><button type="button" class="tls-mode ${mode === "manual" ? "selected" : ""}" data-action="tls-mode" data-mode="manual" aria-pressed="${mode === "manual"}"><span class="tls-mode-icon">${svg("lock", 21)}</span><strong>Upload a certificate</strong><small>Use your own CA, private PKI, or an existing certificate.</small><span class="tls-mode-pill neutral">Manual</span></button></div>${mode === "letsencrypt" ? acmeForm : manualForm}</div></section>`;
}
function renderSettings() {
  const user = state.authUser;
  const isLocal = user?.provider === "local";
  const provider = user?.provider === "entra" ? "Microsoft Entra ID" : user?.provider === "ldap" ? "LDAP directory" : "Local account";
  const mfa = Boolean(user?.mfaEnabled || user?.totpEnabled);
  const security = user ? `<section class="panel security-panel"><div class="security-heading"><div><p class="eyebrow">ACCOUNT SECURITY</p><h2>Sign-in & protection</h2><p>Manage the ways you access this workspace.</p></div><span class="security-shield">${svg("check", 23)}</span></div><div class="security-identity"><span class="security-avatar">${esc(String(user.displayName || user.username || "P").slice(0, 1).toUpperCase())}</span><div><strong>${esc(user.displayName || user.username || "Administrator")}</strong><small>${esc(provider)}${user.email ? ` · ${esc(user.email)}` : ""}</small></div></div>${isLocal ? `<div class="security-methods"><div class="security-method"><span class="security-method-icon">${svg("clock", 20)}</span><div><strong>Authenticator app</strong><p>Use a changing six-digit code as a second step.</p></div><span class="security-badge ${mfa ? "enabled" : ""}">${mfa ? "Enabled" : "Off"}</span>${!mfa ? `<button class="btn small" data-action="auth-enable-totp">Set up</button>` : ""}</div><div class="security-method"><span class="security-method-icon">${svg("check", 20)}</span><div><strong>Passkeys</strong><p>Sign in with your device, fingerprint, or security key.</p></div><span class="security-badge ${state.passkeys.length ? "enabled" : ""}">${n(state.passkeys.length)} saved</span><button class="btn small" data-action="auth-add-passkey">Add passkey</button></div></div>${state.passkeys.length ? `<div class="security-passkeys"><h3>Your passkeys</h3>${state.passkeys.map((key) => `<div class="security-passkey"><span>${svg("check", 17)}</span><div><strong>${esc(key.name || "Passkey")}</strong><small>Added ${esc(key.createdAt ? new Date(key.createdAt).toLocaleDateString() : "recently")}</small></div><button class="icon-button" data-action="auth-remove-passkey" data-id="${esc(key.id)}" aria-label="Remove ${esc(key.name || "passkey")}" title="Remove passkey">${svg("trash", 17)}</button></div>`).join("")}</div>` : ""}</section>` : `<div class="security-provider-note">Your organization manages sign-in through ${esc(provider)}. Ask your administrator about MFA and passkeys for this account.</div></section>`} ` : "";
  return `${pageHeader("Workspace settings", "Settings", "Your account, security, and workspace data in one place.", `<button class="btn quiet" data-action="refresh">${svg("activity")}Refresh</button>`)}${renderAccountSettings()}${security}${renderTlsSettings()}${renderAgentTrustNotice()}<div class="split"><section class="panel onboarding"><p class="eyebrow">DATA PORTABILITY</p><h2>Your records are yours.</h2><p>Download the visible workspace data as JSON. In preview mode, this exports sample data; with an API connection, it exports your current inventory.</p><button class="btn primary" data-action="export">${svg("download")}Export workspace JSON</button></section><section class="panel onboarding"><p class="eyebrow">CONNECTION</p><h2>${state.demo ? "Preview mode" : "API connected"}</h2><p>${state.demo ? "The API is not currently reachable. Run the API locally and refresh to connect." : "Your inventory is coming from the Patchnest API."}</p><div class="code-block">${esc(API_BASE || location.origin)}</div><div class="detail-actions"><button class="btn" data-action="refresh">Retry connection</button></div></section></div>`;
}
const field = (name, label, value = "", opts = {}) => {
  const {
    type = "text",
    full = false,
    placeholder = "",
    required = false,
    min,
    max,
    maxLength,
    hint = "",
  } = opts;
  return `<div class="field ${full ? "full" : ""}"><label for="f-${name}">${esc(label)}</label>${type === "textarea" ? `<textarea id="f-${name}" name="${name}" placeholder="${esc(placeholder)}">${esc(value)}</textarea>` : `<input id="f-${name}" name="${name}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" ${required ? "required" : ""} ${min !== undefined ? `min="${min}"` : ""} ${max !== undefined ? `max="${max}"` : ""} ${maxLength !== undefined ? `maxlength="${maxLength}"` : ""}>`}${hint ? `<small>${esc(hint)}</small>` : ""}</div>`;
};
const selectField = (name, label, value, options, full = false) =>
  `<div class="field ${full ? "full" : ""}"><label for="f-${name}">${esc(label)}</label><select id="f-${name}" name="${name}">${options.map(([v, label]) => `<option value="${esc(v)}" ${String(v) === String(value ?? "") ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></div>`;
function configInput(key, label, value, index, opts = {}) {
  const { type = "text", placeholder = "", hint = "", min, max, required = false } = opts;
  return `<div class="field ${opts.full ? "full" : ""}"><label for="snmp-${index}-${key}">${esc(label)}</label><input id="snmp-${index}-${key}" name="${key}" type="${type}" value="${type === "password" ? "" : esc(value ?? "")}" placeholder="${esc(placeholder)}" ${required ? "required" : ""} ${min != null ? `min="${min}"` : ""} ${max != null ? `max="${max}"` : ""} ${type === "password" ? 'autocomplete="new-password" spellcheck="false"' : ""}>${hint ? `<small>${esc(hint)}</small>` : ""}</div>`;
}
function configSelect(key, label, value, index, options, opts = {}) {
  return `<div class="field ${opts.full ? "full" : ""}"><label for="snmp-${index}-${key}">${esc(label)}</label><select id="snmp-${index}-${key}" name="${key}">${options.map(([v, text]) => `<option value="${esc(v)}" ${String(v) === String(value ?? "") ? "selected" : ""}>${esc(text)}</option>`).join("")}</select></div>`;
}
function configToggle(key, label, description, checked) {
  return `<label class="collector-toggle"><span><strong>${esc(label)}</strong><small>${esc(description)}</small></span><input type="checkbox" name="collect-${key}" ${checked ? "checked" : ""}><i aria-hidden="true"></i></label>`;
}
function renderSnmpTarget(target, index) {
  const version = String(target.version || "3");
  const collect = target.collect || {};
  const protocols = [["MD5", "MD5"], ["SHA", "SHA-1"], ["SHA224", "SHA-224"], ["SHA256", "SHA-256"], ["SHA384", "SHA-384"], ["SHA512", "SHA-512"]];
  const privacy = [["DES", "DES"], ["AES", "AES-128"], ["AES192", "AES-192"], ["AES256", "AES-256"], ["AES192C", "AES-192 (Cisco)"], ["AES256C", "AES-256 (Cisco)"]];
  return `<article class="snmp-target" data-target-id="${esc(target.id || crypto.randomUUID())}" data-original-version="${esc(version)}" data-original-host="${esc(target.host || "")}" data-original-port="${esc(target.port ?? 161)}" data-has-community="${target.hasCommunity ? "true" : "false"}" data-has-auth-password="${target.hasAuthPassword ? "true" : "false"}" data-has-priv-password="${target.hasPrivPassword ? "true" : "false"}"><div class="target-header"><div><span class="target-icon">${svg("switch", 20)}</span><span><strong>Switch ${String(index).padStart(2, "0")}</strong><small>Explicit management address</small></span></div><button type="button" class="icon-button" data-action="remove-snmp-target" aria-label="Remove switch target" title="Remove switch target">${svg("trash", 17)}</button></div><div class="target-body"><div class="form-grid">${configInput("host", "Management IPv4 address", target.host, index, { placeholder: "192.168.1.2", required: true, hint: "Must be inside a CIDR or inclusive range in the configured agent scan scope." })}${configInput("port", "UDP port", target.port ?? 161, index, { type: "number", min: 1, max: 65535, required: true })}${configSelect("version", "SNMP version", version, index, [["3", "SNMP v3 · recommended"], ["2c", "SNMP v2c"], ["1", "SNMP v1"]], { full: true })}</div><div class="target-credential-group legacy-credentials" ${version === "3" ? "hidden" : ""}><div class="config-advisory amber">SNMP v1 and v2c send the community string without encryption on the local network. Use v3 with authentication and privacy where supported.</div><div class="form-grid">${configInput("community", "Community string", "", index, { type: "password", full: true, placeholder: target.hasCommunity ? "Saved credential · leave blank to keep" : "Read-only community", hint: target.hasCommunity ? "A credential is saved. Enter a new value only to replace it." : "Use a read-only community with limited access." })}</div></div><div class="target-credential-group v3-credentials" ${version !== "3" ? "hidden" : ""}><div class="form-grid">${configInput("username", "Username", target.username, index, { placeholder: "snmp-reader" })}${configSelect("securityLevel", "Security level", target.securityLevel || "authPriv", index, [["authPriv", "Auth + privacy · recommended"], ["authNoPriv", "Authentication only"], ["noAuthNoPriv", "No authentication"]])}${configInput("contextName", "Context name", target.contextName, index, { placeholder: "Default context" })}${configSelect("authProtocol", "Authentication", target.authProtocol || "SHA", index, protocols)}<div class="v3-auth-field target-field-wrap" ${(target.securityLevel || "authPriv") === "noAuthNoPriv" ? "hidden" : ""}>${configInput("authPassword", "Authentication password", "", index, { type: "password", full: true, placeholder: target.hasAuthPassword ? "Saved credential · leave blank to keep" : "Authentication password", hint: target.hasAuthPassword ? "A password is saved. Leave blank to keep it." : "Required for authenticated v3 security levels." })}</div>${configSelect("privProtocol", "Privacy encryption", target.privProtocol || "AES", index, privacy)}<div class="v3-priv-field target-field-wrap" ${(target.securityLevel || "authPriv") !== "authPriv" ? "hidden" : ""}>${configInput("privPassword", "Privacy password", "", index, { type: "password", full: true, placeholder: target.hasPrivPassword ? "Saved credential · leave blank to keep" : "Privacy password", hint: target.hasPrivPassword ? "A password is saved. Leave blank to keep it." : "Required for auth + privacy." })}</div></div></div><div class="target-divider"></div><div class="target-section-heading"><div><strong>Collect from this switch</strong><small>Each source uses SNMP MIBs exposed by the device.</small></div></div><div class="collector-grid">${configToggle("system", "System details", "Make, model, serial, firmware and location", collect.system !== false)}${configToggle("interfaces", "Port table", "Interface names, state, speed", collect.interfaces !== false)}${configToggle("lldp", "LLDP neighbors", "IEEE neighbor announcements", collect.lldp !== false)}${configToggle("cdp", "CDP neighbors", "Cisco neighbor announcements", collect.cdp !== false)}${configToggle("fdb", "MAC forwarding", "Learned MAC to switch port", collect.fdb !== false)}</div><details class="target-advanced"><summary>Timeouts & retries</summary><div class="form-grid">${configInput("timeoutMs", "Timeout (ms)", target.timeoutMs ?? 1500, index, { type: "number", min: 100, max: 5000, required: true })}${configInput("retries", "Retries", target.retries ?? 1, index, { type: "number", min: 0, max: 2, required: true })}</div></details></div></article>`;
}
function renderSnmpProfile(profile, number) {
  const index = `profile-${number}`;
  const version = String(profile.version || "3");
  const level = profile.securityLevel || "authPriv";
  const collect = profile.collect || {};
  const protocols = [["MD5", "MD5"], ["SHA", "SHA-1"], ["SHA224", "SHA-224"], ["SHA256", "SHA-256"], ["SHA384", "SHA-384"], ["SHA512", "SHA-512"]];
  const privacy = [["DES", "DES"], ["AES", "AES-128"], ["AES192", "AES-192"], ["AES256", "AES-256"], ["AES192C", "AES-192 (Cisco)"], ["AES256C", "AES-256 (Cisco)"]];
  return `<article class="snmp-profile" data-profile-id="${esc(profile.id || crypto.randomUUID())}" data-original-version="${esc(version)}" data-has-community="${profile.hasCommunity ? "true" : "false"}" data-has-auth-password="${profile.hasAuthPassword ? "true" : "false"}" data-has-priv-password="${profile.hasPrivPassword ? "true" : "false"}">
    <div class="target-header"><div><span class="target-icon">${svg("network", 20)}</span><span><strong>${esc(profile.name || `Credential profile ${number}`)}</strong><small>Used for responsive devices in the authorized scan scope</small></span></div><div class="profile-controls"><button type="button" class="icon-button" data-action="move-snmp-profile-up" aria-label="Try this profile earlier" title="Try earlier">↑</button><button type="button" class="icon-button" data-action="move-snmp-profile-down" aria-label="Try this profile later" title="Try later">↓</button><button type="button" class="icon-button" data-action="remove-snmp-profile" aria-label="Remove credential profile" title="Remove profile">${svg("trash", 17)}</button></div></div>
    <div class="target-body"><div class="form-grid">${configInput("name", "Profile name", profile.name || `Credential profile ${number}`, index, { required: true, placeholder: "Office switches" })}${configInput("port", "SNMP UDP port", profile.port ?? 161, index, { type: "number", min: 1, max: 65535, required: true })}${configSelect("version", "SNMP version", version, index, [["3", "SNMP v3 · recommended"], ["2c", "SNMP v2c"], ["1", "SNMP v1"]], { full: true })}</div>
      <div class="target-credential-group legacy-credentials" ${version === "3" ? "hidden" : ""}><div class="config-advisory amber">SNMP v1 and v2c community strings travel without encryption on the local network.</div><div class="form-grid">${configInput("community", "Community string", "", index, { type: "password", full: true, placeholder: profile.hasCommunity ? "Saved credential · leave blank to keep" : "Read-only community" })}</div></div>
      <div class="target-credential-group v3-credentials" ${version !== "3" ? "hidden" : ""}><div class="form-grid">${configInput("username", "Username", profile.username, index, { placeholder: "snmp-reader" })}${configSelect("securityLevel", "Security level", level, index, [["authPriv", "Auth + privacy · recommended"], ["authNoPriv", "Authentication only"], ["noAuthNoPriv", "No authentication"]])}${configInput("contextName", "Context name", profile.contextName, index, { placeholder: "Default context" })}${configSelect("authProtocol", "Authentication", profile.authProtocol || "SHA", index, protocols)}<div class="v3-auth-field target-field-wrap" ${level === "noAuthNoPriv" ? "hidden" : ""}>${configInput("authPassword", "Authentication password", "", index, { type: "password", full: true, placeholder: profile.hasAuthPassword ? "Saved credential · leave blank to keep" : "Authentication password", hint: profile.hasAuthPassword ? "A password is saved. Leave blank to keep it." : "Required for authenticated SNMP v3." })}</div>${configSelect("privProtocol", "Privacy encryption", profile.privProtocol || "AES", index, privacy)}<div class="v3-priv-field target-field-wrap" ${level !== "authPriv" ? "hidden" : ""}>${configInput("privPassword", "Privacy password", "", index, { type: "password", full: true, placeholder: profile.hasPrivPassword ? "Saved credential · leave blank to keep" : "Privacy password", hint: profile.hasPrivPassword ? "A password is saved. Leave blank to keep it." : "Required for auth + privacy." })}</div></div></div>
      <div class="target-divider"></div><div class="target-section-heading"><strong>Collect when this profile connects</strong><small>Device identity, port tables and announced neighbors appear when supported by the device.</small></div><div class="collector-grid">${configToggle("system", "System details", "Make, model, serial, firmware and location", collect.system !== false)}${configToggle("interfaces", "Port table", "Interface names, state, speed", collect.interfaces !== false)}${configToggle("lldp", "LLDP neighbors", "IEEE neighbor announcements", collect.lldp !== false)}${configToggle("cdp", "CDP neighbors", "Cisco neighbor announcements", collect.cdp !== false)}${configToggle("fdb", "MAC forwarding", "Learned MAC to switch port", collect.fdb !== false)}</div>
      <details class="target-advanced"><summary>Timeouts & retries</summary><div class="form-grid">${configInput("timeoutMs", "Timeout (ms)", profile.timeoutMs ?? 1500, index, { type: "number", min: 100, max: 5000, required: true })}${configInput("retries", "Retries", profile.retries ?? 1, index, { type: "number", min: 0, max: 2, required: true })}</div></details>
    </div></article>`;
}
function renderNetworkScopeRow(scope = "", index = 1, disabled = false) {
  return `<div class="network-scope-row"><label for="discovery-network-${index}">Segment ${index}</label><input id="discovery-network-${index}" name="discovery-network" type="text" value="${esc(scope)}" maxlength="50" placeholder="10.1.${index}.0/24" autocomplete="off" spellcheck="false" aria-label="IPv4 subnet or range for segment ${index}" ${disabled ? "disabled" : ""}><button type="button" class="icon-button" data-action="remove-network-scope" aria-label="Remove segment ${index}" title="Remove segment">${svg("trash", 16)}</button></div>`;
}
function renderDiscoveryScopeSection(agent, discovery) {
  const managed = discovery !== null && discovery !== undefined;
  const installed = Array.isArray(agent?.networks) && agent.networks.length ? agent.networks : agent?.scanCidrs || [];
  const networks = managed ? discovery.networks || [] : installed;
  const siteVlans = (state.tenantVlans || state.data.vlans || [])
    .filter((vlan) => vlan.siteId === agent?.siteId && validNetworkScope(vlan.subnet))
    .filter((vlan, index, list) => list.findIndex((entry) => entry.subnet === vlan.subnet) === index);
  const vlanImports = siteVlans.length ? `<div class="network-scope-import"><strong>Documented VLANs at this site</strong><p>Add their subnets to this agent's scan scope when the agent host can reach them.</p><div>${siteVlans.map((vlan) => `<button type="button" data-action="import-vlan-scope" data-scope="${esc(vlan.subnet)}" title="Add ${esc(vlan.subnet)}"><span>VLAN ${esc(vlan.number)}</span>${esc(vlan.name || "Network")} <code>${esc(vlan.subnet)}</code>${svg("plus", 13)}</button>`).join("")}</div></div>` : "";
  return `<section class="network-scope-section" aria-label="Network scan scope"><div class="network-scope-heading"><span class="network-scope-icon">${svg("network", 22)}</span><div><p class="eyebrow">NETWORK COVERAGE</p><h3>Subnets & VLANs</h3><p>Give this agent one IPv4 subnet, range, or address per segment. It can scan multiple routed VLANs from one installation.</p></div><label class="master-switch" aria-label="Manage network scan scope from Patchnest"><input id="web-managed-scope" type="checkbox" ${managed ? "checked" : ""}><i></i></label></div><div class="network-scope-mode"><strong>${managed ? "Managed from Patchnest" : "Using installed scan scope"}</strong><span>${managed ? "The running service checks for changes at its configured interval (normally 2 minutes). An active scan finishes first; no reinstall is needed." : "Turn on web management to add or change segments without reinstalling the agent."}</span></div>${!agentSupportsWebScope(agent) ? `<p class="network-scope-compatibility">${svg("info", 16)} This agent reports v${esc(agent?.version || "unknown")}. Web-managed scan scopes require agent v0.5.15 or later; a new web-managed scan scope stays pending until it updates.</p>` : ""}<div id="web-scope-settings" ${managed ? "" : "hidden"}><div class="network-scope-list" id="network-scope-list">${(networks.length ? networks : [""]).map((scope, index) => renderNetworkScopeRow(scope, index + 1, !managed)).join("")}</div><button type="button" class="add-target network-scope-add" data-action="add-network-scope">${svg("plus", 17)}Add network segment <span>${n(networks.length)} / 64</span></button>${vlanImports}<p class="network-scope-reachability">${svg("info", 16)} A VLAN number documents the network; it does not connect the agent to that VLAN. The agent host needs a route and firewall access to each subnet.</p><details class="network-scope-advanced"><summary>Advanced scan settings</summary><p>Leave a setting blank to keep the value configured on the agent host.</p><div class="form-grid"><div class="field full"><label for="discovery-ports">TCP probe ports</label><input id="discovery-ports" name="discovery-ports" type="text" value="${esc(discovery?.ports?.join(", ") || "")}" placeholder="Use installed ports" inputmode="numeric" ${managed ? "" : "disabled"}><small>Comma-separated, for example 22, 80, 443.</small></div><div class="field"><label for="discovery-interval">Scan interval</label><input id="discovery-interval" name="discovery-interval" type="text" value="${esc(discovery?.scanInterval || "")}" placeholder="Use installed interval" ${managed ? "" : "disabled"}></div><div class="field"><label for="discovery-max-hosts">Addresses per scan</label><input id="discovery-max-hosts" name="discovery-max-hosts" type="number" value="${esc(discovery?.maxHosts ?? "")}" min="1" max="4096" placeholder="Use installed limit" ${managed ? "" : "disabled"}></div></div></details></div></section>`;
}
function renderDiscoveryConfigModal(agent, config) {
  const snmp = config?.snmp || { enabled: false, autoDiscover: false, discoveryProfiles: [], targets: [] };
  const profiles = snmp.discoveryProfiles || [];
  const targets = snmp.targets || [];
  return `<div class="modal-backdrop" data-action="close-modal"><section class="modal discovery-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">DISCOVERY SETTINGS</p><h2 id="modal-title">Configure ${esc(agent?.name || agent?.hostname || "agent")}</h2><p>Choose how this agent identifies devices and their connections.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><form id="discovery-config-form" data-agent-id="${esc(agent?.id || "")}">
    ${renderDiscoveryScopeSection(agent, config?.discovery)}
    <div class="config-intro"><span class="config-intro-icon">${svg("switch", 25)}</span><div><strong>SNMP discovery</strong><p>Read device identity, ports, LLDP/CDP neighbors, and forwarding tables over SNMP within the configured network scope.</p></div><label class="master-switch" aria-label="Enable SNMP discovery"><input id="snmp-enabled" type="checkbox" ${snmp.enabled ? "checked" : ""}><i></i></label></div>
    <section class="auto-discovery-section"><div class="auto-discovery-heading"><div><p class="eyebrow">RECOMMENDED</p><h3>Discover devices automatically</h3><p>Try the profiles below on devices found during the normal network scan. The agent skips addresses already listed as explicit targets and rotates through larger scopes.</p></div><label class="master-switch" aria-label="Probe discovered devices with SNMP"><input id="snmp-auto-discover" type="checkbox" ${snmp.autoDiscover ? "checked" : ""}><i></i></label></div><div class="profile-order-note">${svg("info", 16)} Profiles are tried from top to bottom until one connects. Use read-only credentials; SNMP data depends on each device's MIB support.</div><div class="target-list" id="snmp-profile-list">${profiles.map((profile, index) => renderSnmpProfile(profile, index + 1)).join("")}</div><button type="button" class="add-target" data-action="add-snmp-profile">${svg("plus", 18)}Add credential profile <span>${n(profiles.length)} / 4</span></button><p class="config-footnote">Automatic SNMP polling requires an updated agent. Older installed agents continue their existing explicit-target scans until upgraded.</p></section>
    <details class="explicit-targets" ${targets.length ? "open" : ""}><summary><span><strong>Specific switch targets</strong><small>Optional · use for devices missed by the normal scan or requiring their own credentials</small></span><span>${n(targets.length)} configured</span></summary><div class="target-list" id="snmp-target-list">${targets.map((target, index) => renderSnmpTarget(target, index + 1)).join("")}</div><button type="button" class="add-target" data-action="add-snmp-target">${svg("plus", 18)}Add switch target <span>${n(targets.length)} / 32</span></button></details>
    <p class="config-footnote">Passwords are write-only in this form; leave a saved password blank to keep it. The API needs <code>PATCHNEST_CREDENTIAL_KEY</code> to store credentials securely. Add an out-of-subnet switch management IP as a /32 address in the scan scope.</p><div id="config-error" class="config-error" role="alert" hidden></div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">Save agent settings</button></div>
  </form></div></section></div>`;
}
function renderInstallModal() {
  const sites = state.tenancy?.sites || [];
  const selectedSiteId = state.modal.siteId || activeSite()?.id || sites[0]?.id;
  const site = sites.find((entry) => entry.id === selectedSiteId);
  const siteSection = sites.length ? `<div class="install-site"><div><p class="eyebrow">ENROLL AT A SITE</p><h3>Choose the site first</h3><p>Each site's key assigns the agent to the right tenant and location. Paste the key into the installer when it asks for the bootstrap key.</p></div><div class="install-site-controls"><label for="install-site-select">Site</label><select id="install-site-select">${sites.map((entry) => `<option value="${esc(entry.id)}" ${entry.id === selectedSiteId ? "selected" : ""}>${esc(entry.name)}</option>`).join("")}</select>${canManageSites() ? `<button class="btn quiet" data-action="site-enrollment-key" data-id="${esc(selectedSiteId)}">${svg("check", 16)} Generate key</button>` : ""}</div><small>${site ? `Selected: ${esc(site.name)}. ` : ""}${canManageSites() ? "Generating a new key invalidates the previous unused enrollment key; installed agents keep their own tokens." : "Ask a tenant owner for this site’s enrollment key."}</small></div>` : `<div class="install-site"><p>Create a site before installing an agent so its observations have a location.</p><button class="btn quiet" data-action="new-site">Create site</button></div>`;
  const release = state.agentReleases[0];
  const command = linuxWgetCommand(release);
  const releaseNote = state.releaseLoading ? "Checking official release packages…" :
    release ? `Official v${esc(release.version)} release` :
      state.releaseError ? `Release catalog unavailable: ${esc(state.releaseError)}` : "Release packages are being prepared.";
  const fallback = `<a class="btn quiet" href="https://github.com/drakkcoil/Patchnest/releases/latest" target="_blank" rel="noopener">Official releases</a><button class="btn quiet" data-action="refresh-agent-releases">Retry</button>`;
  const windowsButtons = release ?
    `${agentAssetLink(release, "Patchnest-Agent-Setup-amd64.exe", "Windows x64 setup", true)}${agentAssetLink(release, "Patchnest-Agent-Setup-arm64.exe", "Windows ARM64 setup")}` : fallback;
  const linuxButtons = release ?
    `${agentAssetLink(release, "install-linux.sh", "Download installer", true)}${agentAssetLink(release, "patchnest-agent-linux-amd64", "amd64 binary")}${agentAssetLink(release, "patchnest-agent-linux-arm64", "arm64 binary")}${agentAssetLink(release, "LICENSE", "License")}${agentAssetLink(release, "SHA256SUMS", "SHA256SUMS")}` : fallback;
  const wget = command ? `<div class="install-wget"><div><div><p class="eyebrow">LINUX VIA WGET</p><h3>Get the agent from a terminal</h3></div><button class="btn small quiet" data-action="copy-linux-wget">${svg("copy", 15)}Copy commands</button></div><pre class="code-block"><code>${esc(command)}</code></pre><small>These commands detect the CPU, download the matching binary, installer, and license, verify their checksums, then prompt for the site key and authorized IPv4 CIDRs or inclusive ranges. No curl is needed.</small></div>` : "";
  return `<div class="modal-backdrop" data-action="close-modal"><section class="modal install-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">LOCAL DISCOVERY</p><h2 id="modal-title">Download an agent</h2><p>One small agent. Outbound HTTPS. You control the scan ranges.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body">${siteSection}${renderAgentTrustNotice()}<div class="install-modal-intro"><span>${svg("agent", 27)}</span><div><strong>Install inside the network you want to map</strong><p>The setup prompts for your Patchnest URL, site enrollment key, and authorized IPv4 scopes. You can mix CIDRs (10.1.5.0/24), inclusive ranges (10.1.5.10-10.1.5.50), and single addresses (10.1.5.8). By default, each scan covers up to 1,024 addresses and rotates through larger scopes. Setup also asks for scan interval and update preference. After enrollment, manage scan segments, automatic SNMP credentials, and specific switch targets here. The agent host must be able to reach each VLAN subnet.</p></div></div><div class="install-choice-grid"><div class="install-choice"><span class="install-choice-icon">${svg("devices", 23)}</span><p class="eyebrow">WINDOWS</p><h3>Guided setup</h3><p>Download the installer for the machine's architecture. Its wizard enrolls the agent and starts a Windows service.</p><div class="install-choice-actions">${windowsButtons}</div><small>Choose x64 for most PCs, or ARM64 for Windows on ARM.</small></div><div class="install-choice"><span class="install-choice-icon">${svg("server", 23)}</span><p class="eyebrow">LINUX</p><h3>Installer and binaries</h3><p>Download the installer script or use <code>wget</code> to get the matching binary and installer together. Setup prompts for site and authorized IPv4 CIDRs or inclusive ranges, then creates a systemd service.</p><div class="install-choice-actions">${linuxButtons}</div><small>For guided systemd setup, use the script. Manage new routed subnet and VLAN scopes in the web app; use <code>sudo ./install-linux.sh --reconfigure</code> for local-only settings.</small></div></div>${wget}<div class="install-modal-footer"><span>${svg("info", 17)}</span><p>${releaseNote} · Agents can receive verified updates from the web app when local updates are enabled.</p></div><div class="form-actions"><a class="btn quiet" href="https://github.com/drakkcoil/Patchnest/tree/main/agent" target="_blank" rel="noopener">Read the agent guide</a><button class="btn" data-action="close-modal">Done</button></div></div></section></div>`;
}
function renderRackEquipmentModal() {
  const prefill = state.modal.prefill || {};
  const existing = byId(state.modal.id, state.data.devices);
  const rack = byId(prefill.rackId || existing?.rackId || state.selectedRackId, state.data.racks);
  if (!rack) return "";
  const preset = rackEquipmentPresets.find((item) => item.key === state.modal.presetKey) || rackEquipmentPresets[0];
  const siteId = rack.siteId || existing?.siteId || prefill.siteId || activeSite()?.id || state.tenancy?.sites?.[0]?.id || "";
  const unit = prefill.rackUnit ?? existing?.rackUnit ?? "";
  const keepExisting = existing && !state.modal.presetChanged;
  const itemType = keepExisting ? existing.type : preset.type;
  const itemName = keepExisting ? existing.name : prefill.name ?? preset.name;
  const itemHeight = keepExisting ? existing.rackHeightU : prefill.rackHeightU ?? preset.heightU;
  const itemPower = keepExisting ? existing.powerDrawWatts : prefill.powerDrawWatts ?? 0;
  const itemNotes = prefill.notes ?? existing?.notes ?? "";
  const cards = rackEquipmentPresets.map((item, index) => `${item.group !== rackEquipmentPresets[index - 1]?.group ? `<p class="rack-equipment-group">${esc(item.group)}</p>` : ""}<button type="button" class="rack-equipment-preset ${item.key === preset.key ? "selected" : ""}" data-action="rack-choose-preset" data-preset="${item.key}" aria-pressed="${item.key === preset.key}"><span class="rack-equipment-preset-icon">${svg(item.icon, 19)}</span><span><strong>${esc(item.label)}</strong><small>${esc(item.description)}</small></span><span class="rack-equipment-preset-face">${rackFacePattern(item)}</span></button>`).join("");
  return `<div class="modal-backdrop" data-action="close-modal"><section class="modal rack-equipment-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">RACK STUDIO</p><h2 id="modal-title">${existing ? "Edit rack item" : "Add rack equipment"}</h2><p>${existing ? "Update its rack position and details in" : "Choose a cabinet item, then name and size it for"} ${esc(rack.name)}.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="rack-equipment-layout"><div class="rack-equipment-catalog"><p class="eyebrow">GENERIC RACK ITEMS</p><div class="rack-equipment-preset-list">${cards}</div></div><div class="rack-equipment-config"><div class="rack-equipment-selected"><span>${svg(preset.icon, 22)}</span><div><p class="eyebrow">SELECTED EQUIPMENT</p><strong>${esc(preset.label)}</strong><small>${esc(preset.description)}</small></div></div><form id="record-form" data-kind="device" data-rack-equipment="true" data-id="${esc(existing?.id || "")}"><input type="hidden" name="type" value="${esc(itemType)}"><input type="hidden" name="rackId" value="${esc(rack.id)}">${siteId ? `<input type="hidden" name="siteId" value="${esc(siteId)}">` : ""}<input type="hidden" name="status" value="${esc(existing?.status || "unknown")}"><div class="form-grid">${existing?.nameOverride ? field("nameOverride", "Display name override", itemName, { maxLength: 120, placeholder: "Name this rack item", hint: "Clear to use the saved rack item name." }) : field("name", "Name", itemName, { required: true, placeholder: "Name this rack item" })}${field("rackUnit", "Bottom unit (U)", unit, { type: "number", required: true, min: 1, max: rack.heightU, hint: `Choose from U1 to U${rack.heightU}.` })}${field("rackHeightU", "Height (U)", itemHeight, { type: "number", required: true, min: 1, max: rack.heightU, hint: "Adjust to match your actual equipment." })}${field("powerDrawWatts", "Power draw (W)", itemPower, { type: "number", min: 0, hint: "Leave at 0 for passive equipment." })}${field("notes", "Notes", itemNotes, { type: "textarea", full: true, placeholder: "Optional mounting or cabling notes" })}</div><div class="rack-equipment-form-foot"><p>${unit ? `Starting at U${unit}.` : "Choose an open unit in the rack, or enter its number here."} Each item occupies its full U height.</p><div id="rack-equipment-error" class="rack-equipment-error" role="alert" hidden></div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">${existing ? "Save rack item" : "Place rack item"}</button></div></div></form><button type="button" class="rack-equipment-device-link" data-action="rack-add-network-device">${existing ? "Open the full device editor" : "Tracking a specific device with an IP address? Open the full device form"} ${svg("chevron", 14)}</button></div></div></section></div>`;
}
function rackEquipmentError(message) {
  const error = document.getElementById("rack-equipment-error");
  if (!error) return notify(message, true);
  error.textContent = message;
  error.hidden = false;
  document.querySelector('#record-form [name="rackUnit"]')?.focus();
}
function updateBackupBatchSelection(kind) {
  const isKeys = kind === "keys";
  const form = document.getElementById(isKeys ? "backup-key-review-form" : "backup-bulk-setup-form");
  if (!form) return;
  const count = form.querySelectorAll(isKeys ? ".backup-key-check:checked" : ".backup-bulk-check:checked").length;
  const counter = document.getElementById(isKeys ? "backup-key-count" : "backup-bulk-count");
  if (counter) counter.textContent = `${count} selected`;
  const submit = form.querySelector('button[type="submit"]');
  if (submit) submit.disabled = count === 0 || count > 100 ||
    (!isKeys && !form.querySelector('[name="profileId"]')?.value);
}
function renderModal() {
  const { kind, id, prefill = {} } = state.modal;
  if (["backup-profile", "backup-target", "backup-bulk-targets", "backup-key-review"].includes(kind))
    return renderBackupModal({ modal: state.modal, backup: state.backupData,
      agents: state.data.agents, sites: state.tenancy?.sites || [], siteId: state.selectedSiteId, esc, svg });
  if (kind === "rack-equipment") return renderRackEquipmentModal();
  if (kind === "device-name") {
    const device = byId(id, state.data.devices);
    if (!device) return "";
    const discovered = device.observedHostname || device.hostname || device.ip || "Not observed yet";
    const fallback = device.source === "agent" ? "discovered hostname" : "saved device name";
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal device-name-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">DEVICE IDENTITY</p><h2 id="modal-title">Choose a display name</h2><p>Give this device a familiar label throughout Patchnest.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><div class="device-name-source"><span>${svg(deviceIcon(device), 19)}</span><div><small>${device.source === "agent" ? "DISCOVERED HOSTNAME" : "DOCUMENTED IDENTITY"}</small><strong>${esc(discovered)}</strong></div></div><form id="device-name-form" data-id="${esc(id)}"><div class="form-grid">${field("nameOverride", "Display name override", device.nameOverride || "", { full: true, placeholder: "e.g. Main office core switch", maxLength: 120, hint: device.source === "agent" ? `Leave blank to use the ${fallback}. Scans keep updating the observed hostname.` : `Leave blank to use the ${fallback}.` })}</div><div class="form-actions"><button type="button" class="btn quiet device-name-clear" data-action="clear-device-name-override" ${device.nameOverride ? "" : "disabled"}>Clear override</button><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">Save name</button></div></form></div></section></div>`;
  }
  if (kind === "site-form") {
    const site = state.tenancy?.sites?.find((entry) => entry.id === id);
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal site-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">${site ? "SITE DETAILS" : "NEW LOCATION"}</p><h2 id="modal-title">${site ? "Edit site" : "Add a site"}</h2><p>Give this network location a clear name for inventory and agents.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><form id="site-form" data-id="${esc(id || "")}"><div class="form-grid">${field("name", "Site name", site?.name || "", { required: true, placeholder: "Toronto office" })}${field("location", "Location or address", site?.location || "", { placeholder: "Toronto, Ontario" })}</div><div class="form-actions">${site ? `<button type="button" class="btn danger" data-action="delete-site" data-id="${esc(site.id)}">Delete site</button>` : ""}<button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">${site ? "Save site" : "Create site"}</button></div></form></div></section></div>`;
  }
  if (kind === "site-key")
    return `<div class="modal-backdrop"><section class="modal site-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">ONE-TIME ENROLLMENT KEY</p><h2 id="modal-title">${esc(state.modal.siteName || "Site")} is ready.</h2><p>Use this key in the Windows or Linux installer for this site.</p></div></div><div class="modal-body"><div class="site-key-value"><code>${esc(state.modal.key)}</code><button class="btn small quiet" data-action="copy-site-key">${svg("copy", 15)} Copy</button></div><p class="security-warning">Save this key now. Patchnest will not show it again. Agents already enrolled keep working if you rotate it later.</p><div class="form-actions"><button class="btn primary" data-action="close-modal">I saved the key</button></div></div></section></div>`;
  if (kind === "tenant-form")
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal site-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">MANAGED DEPLOYMENT</p><h2 id="modal-title">Create tenant</h2><p>Each customer gets an isolated workspace with its own sites and agents.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><form id="tenant-form"><div class="form-grid">${field("name", "Tenant name", "", { required: true, placeholder: "Northwind IT" })}</div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Create tenant</button></div></form></div></section></div>`;
  if (kind === "invite-form")
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal site-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">TENANT ACCESS</p><h2 id="modal-title">Invite teammate</h2><p>Create a one-time code for a person to join ${esc(state.tenancy?.tenant?.name || "this tenant")}.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><form id="invite-form"><div class="form-grid">${selectField("role", "Access role", "member", [["member", "Member · inventory and agents"], ["owner", "Owner · manage sites and access"]])}</div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Create invite code</button></div></form></div></section></div>`;
  if (kind === "invite-code")
    return `<div class="modal-backdrop"><section class="modal site-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">ONE-TIME INVITE</p><h2 id="modal-title">Share this code privately.</h2><p>Your teammate can sign in, open Sites, and choose Join another tenant.</p></div></div><div class="modal-body"><div class="site-key-value"><code>${esc(state.modal.code)}</code><button class="btn small quiet" data-action="copy-invite-code">${svg("copy", 15)} Copy</button></div><p class="security-warning">This code expires ${esc(state.modal.expiresAt ? new Date(state.modal.expiresAt).toLocaleString() : "soon")} and is shown once.</p><div class="form-actions"><button class="btn primary" data-action="close-modal">Done</button></div></div></section></div>`;
  if (kind === "join-tenant")
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal site-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">JOIN A TENANT</p><h2 id="modal-title">Enter your invite code</h2><p>Use the code a tenant owner shared with you.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><form id="join-tenant-form"><div class="form-grid">${field("code", "Invitation code", "", { required: true, placeholder: "Paste your code" })}</div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button class="btn primary" type="submit">Join tenant</button></div></form></div></section></div>`;
  if (kind === "discovery-config")
    return renderDiscoveryConfigModal(byId(id, state.data.agents), state.modal.config);
  if (kind === "install") return renderInstallModal();
  if (kind === "totp-setup")
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal security-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">ACCOUNT SECURITY</p><h2 id="modal-title">Set up an authenticator</h2><p>Add a second step to your local account.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><ol class="security-steps"><li>Open your authenticator app and choose <strong>Add account</strong>.</li><li>Scan this QR code, enter the setup key manually, or open the setup link on this device.</li><li>Enter the six-digit code to finish.</li></ol>${state.modal.qrCode?.startsWith("data:image/svg+xml;base64,") ? `<img class="security-qr" src="${esc(state.modal.qrCode)}" alt="QR code for your authenticator app" width="200" height="200">` : ""}<div class="security-secret"><span>SETUP KEY</span><code>${esc(state.modal.secret)}</code><button class="btn small quiet" data-action="auth-copy-secret">${svg("copy", 15)}Copy</button></div><a class="security-setup-link" href="${esc(state.modal.otpauthUri)}">Open in authenticator app ${svg("chevron", 15)}</a><form id="auth-totp-form"><label class="auth-field"><span>Six-digit code</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required placeholder="000000"></label><div id="security-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">Enable MFA</button></div></form></div></section></div>`;
  if (kind === "recovery-codes")
    return `<div class="modal-backdrop"><section class="modal security-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">SAVE THESE NOW</p><h2 id="modal-title">Your recovery codes</h2><p>Each code works once if your authenticator is unavailable.</p></div></div><div class="modal-body"><div class="recovery-codes">${(state.modal.codes || []).map((code) => `<code>${esc(code)}</code>`).join("")}</div><p class="security-warning">Store these codes in a safe place. They will not be shown again.</p><div class="form-actions"><button type="button" class="btn quiet" data-action="auth-copy-codes">${svg("copy", 16)}Copy codes</button><button type="button" class="btn primary" data-action="close-modal">I saved my codes</button></div></div></section></div>`;
  if (kind === "add-passkey")
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal security-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">PASSWORDLESS SIGN-IN</p><h2 id="modal-title">Add a passkey</h2><p>Use this device or a nearby security key to sign in next time.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><form id="auth-passkey-form"><label class="auth-field"><span>Name this passkey</span><input name="name" maxlength="80" required autofocus placeholder="MacBook Touch ID, YubiKey…"></label><p class="auth-help">Your browser will ask you to approve the passkey after you continue.</p><div id="security-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">Continue</button></div></form></div></section></div>`;
  if (kind === "remove-passkey")
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal security-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">ACCOUNT SECURITY</p><h2 id="modal-title">Remove passkey?</h2><p>${esc(state.modal.name || "This passkey")} will no longer be able to sign in.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><div id="security-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Keep passkey</button><button type="button" class="btn danger" data-action="auth-confirm-remove-passkey">Remove passkey</button></div></div></section></div>`;
  const map = {
    rack: ["Rack", byId(id, state.data.racks)],
    device: ["Device", byId(id, state.data.devices)],
    cable: ["Cable", byId(id, state.data.cables)],
    vlan: ["VLAN", byId(id, state.data.vlans)],
    log: ["Service note", null],
  };
  const [label, item] = map[kind] || ["Record", null];
  const obj = { ...item, ...prefill };
  const discoveredDevice = kind === "device" && item?.source === "agent";
  const usesNameOverride = discoveredDevice || Boolean(item?.nameOverride);
  const siteOptions = (state.tenancy?.sites || []).map((site) => [site.id, site.name]);
  const recordSiteId = obj.siteId || activeSite()?.id || siteOptions[0]?.[0] || "";
  const cableSiteId = byId(obj.fromDeviceId, state.data.devices)?.siteId || activeSite()?.id || null;
  const siteField = siteOptions.length ? selectField("siteId", "Site", recordSiteId, siteOptions) : "";
  const deviceTypes = [...new Set([
    "server", "switch", "router", "storage", "firewall", "UPS", "patch panel", "access point", "other",
    ...rackEquipmentPresets.map((preset) => preset.type),
    ...(obj.type ? [obj.type] : []),
  ])];
  let fields = "";
  if (kind === "rack")
    fields =
      field("name", "Rack name", obj.name, {
        required: true,
        placeholder: "Main rack",
      }) +
      field("heightU", "Height (U)", obj.heightU || 24, {
        type: "number",
        required: true,
        min: 1,
        max: 64,
      }) +
      siteField +
      field("floor", "Floor", obj.floor, { placeholder: "Second floor" }) +
      field("room", "Room", obj.room, { placeholder: "Server room" }) +
      field(
        "powerCapacityWatts",
        "Power capacity (W)",
        obj.powerCapacityWatts || 0,
        { type: "number", min: 0 },
      ) +
      field("notes", "Notes", obj.notes, { type: "textarea", full: true });
  if (kind === "device")
    fields =
      (usesNameOverride
        ? field("nameOverride", "Display name override", obj.nameOverride || "", {
            maxLength: 120,
            placeholder: "e.g. Main office core switch",
            hint: discoveredDevice ? "Optional. Clear this to follow the hostname discovered by the agent." : "Optional. Clear this to use the saved device name.",
          })
        : field("name", "Device name", obj.name, {
            required: true,
            placeholder: "core-switch-01",
          })) +
      siteField +
      selectField(
        "type",
        "Type",
        obj.type || "server",
        deviceTypes.map((v) => [v, v.charAt(0).toUpperCase() + v.slice(1)]),
      ) +
      (discoveredDevice
        ? `<div class="field"><label>Discovered hostname</label><div class="device-name-readonly">${esc(obj.observedHostname || obj.hostname || "Not observed yet")}</div><small>Updated by the agent during discovery.</small></div>`
        : field("hostname", "Hostname", obj.hostname, {
            placeholder: "host.local",
          })) +
      field("ip", "IP address", obj.ip, { placeholder: "192.168.1.10" }) +
      field("mac", "MAC address", obj.mac, {
        placeholder: "AA:BB:CC:DD:EE:FF",
      }) +
      selectField("status", "Status", obj.status || "unknown", [
        ["unknown", "Unknown"],
        ["online", "Online"],
        ["offline", "Offline"],
      ]) +
      field("vendor", "Vendor", obj.vendor, { placeholder: "Dell" }) +
      field("model", "Model", obj.model, { placeholder: "PowerEdge R740" }) +
      field("serial", "Serial number", obj.serial) +
      field("os", "Operating system", obj.os) +
      selectField("rackId", "Rack", obj.rackId || "", [
        ["", "Unassigned"],
        ...state.data.racks.filter((r) => !r.siteId || r.siteId === recordSiteId).map((r) => [r.id, r.name]),
      ]) +
      field("rackUnit", "Bottom rack unit", obj.rackUnit || "", {
        type: "number",
        min: 1,
        max: 64,
        hint: "Position is measured from the bottom.",
      }) +
      field("rackHeightU", "Height (U)", obj.rackHeightU || 1, {
        type: "number",
        required: true,
        min: 1,
        max: 64,
      }) +
      field("powerDrawWatts", "Power draw (W)", obj.powerDrawWatts || 0, {
        type: "number",
        min: 0,
      }) +
      selectField("vlanId", "VLAN", obj.vlanId || "", [
        ["", "Unassigned"],
        ...state.tenantVlans.map((v) => [v.id, `${v.number} · ${v.name} (${siteName(v.siteId)})`]),
      ]) +
      (item?.rackItem
        ? selectField("rackItem", "Inventory", "true", [
            ["true", "Generic rack item (not listed in Devices)"],
            ["false", "Device (listed in Devices)"],
          ])
        : "") +
      field("notes", "Notes", obj.notes, { type: "textarea", full: true });
  if (kind === "cable")
    fields =
      field(
        "label",
        "Cable label",
        obj.label ||
          `C-${String(state.data.cables.length + 1).padStart(3, "0")}`,
        { placeholder: "C-001" },
      ) +
      selectField("type", "Media", obj.type || "Cat6A", [
        ["Cat6A", "Cat6A"],
        ["Cat6", "Cat6"],
        ["Fiber", "Fiber"],
        ["DAC", "DAC"],
        ["Power", "Power"],
        ["Other", "Other"],
      ]) +
      selectField("fromDeviceId", "From device", obj.fromDeviceId || "", [
        ["", "Choose a device"],
        ...state.data.devices.map((d) => [d.id, `${deviceName(d)} · ${siteName(d.siteId)}`]),
      ]) +
      field("fromPort", "From port", obj.fromPort, {
        required: true,
        placeholder: "Port 1",
      }) +
      selectField("toDeviceId", "To device", obj.toDeviceId || "", [
        ["", "Choose a device"],
        ...state.data.devices.filter((d) => !cableSiteId || d.siteId === cableSiteId)
          .map((d) => [d.id, `${deviceName(d)} · ${siteName(d.siteId)}`]),
      ]) +
      field("toPort", "To port", obj.toPort, {
        required: true,
        placeholder: "NIC 1",
      }) +
      field("color", "Cable color", obj.color, { placeholder: "Blue" }) +
      field("notes", "Notes", obj.notes, { type: "textarea", full: true });
  if (kind === "vlan")
    fields =
      field("number", "VLAN ID", obj.number, {
        type: "number",
        required: true,
        min: 1,
        max: 4094,
      }) +
      field("name", "Name", obj.name, {
        required: true,
        placeholder: "Management",
      }) +
      field("subnet", "Subnet (CIDR)", obj.subnet, {
        placeholder: "192.168.1.0/24",
      }) +
      field("gateway", "Gateway", obj.gateway, { placeholder: "192.168.1.1" }) +
      siteField +
      field("notes", "Notes", obj.notes, { type: "textarea", full: true });
  if (kind === "log")
    fields =
      field("title", "What was done?", obj.title, {
        required: true,
        full: true,
        placeholder: "Firmware update",
      }) +
      field("performedAt", "Date", new Date().toISOString().slice(0, 10), {
        type: "date",
        required: true,
      }) +
      field("nextDueAt", "Follow-up due", obj.nextDueAt || "", {
        type: "date",
      }) +
      field("details", "Details", obj.details, {
        type: "textarea",
        full: true,
      });
  return `<div class="modal-backdrop" data-action="close-modal"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><h2 id="modal-title">${id ? "Edit" : "Add"} ${label.toLowerCase()}</h2><p>${id ? "Update this record in your workspace." : "Add a new record to your workspace."}</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><form id="record-form" data-kind="${kind}" data-id="${esc(id || "")}"><div class="form-grid">${fields}</div><div class="form-actions">${id && kind === "cable" ? `<button type="button" class="btn danger form-delete" data-action="delete-cable" data-id="${esc(id)}">Delete cable</button>` : ""}<button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">${id ? "Save changes" : "Add " + label.toLowerCase()}</button></div></form></div></section></div>`;
}
function recomputeDemo() {
  const d = state.data;
  const used = d.devices
    .filter((x) => x.rackId)
    .reduce((s, x) => s + Number(x.rackHeightU || 1), 0);
  const draw = d.devices
    .filter((x) => x.rackId)
    .reduce((s, x) => s + Number(x.powerDrawWatts || 0), 0);
  const inventory = d.devices.filter((x) => !isRackItem(x));
  d.summary = {
    devices: {
      total: inventory.length,
      online: inventory.filter((x) => x.status === "online").length,
      offline: inventory.filter((x) => x.status === "offline").length,
      unknown: inventory.filter((x) => x.status === "unknown").length,
    },
    agents: {
      total: d.agents.length,
      online: d.agents.filter((x) => x.status === "online").length,
    },
    racks: {
      total: d.racks.length,
      occupiedUnits: used,
      totalUnits: d.racks.reduce((s, x) => s + Number(x.heightU || 0), 0),
    },
    cables: { total: d.cables.length },
    vlans: { total: d.vlans.length },
    power: {
      drawWatts: draw,
      capacityWatts: d.racks.reduce(
        (s, x) => s + Number(x.powerCapacityWatts || 0),
        0,
      ),
    },
  };
}
function notify(message, error = false) {
  state.toast = { message, error };
  render();
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => {
    state.toast = null;
    render();
  }, 4000);
}
async function saveAgentUpdatePolicy(id, policy, message) {
  const current = byId(id, state.data.agents);
  if (!current) return;
  try {
    const updated = state.demo ? { ...current, ...policy, desiredVersionAt: policy.desiredVersion ? new Date().toISOString() : null } :
      await api(`/api/agents/${encodeURIComponent(id)}/update`, { method: "PATCH", body: JSON.stringify(policy) });
    state.data.agents = state.data.agents.map((agent) => agent.id === id ? updated : agent);
    render();
    notify(message);
  } catch (err) {
    notify(err.message, true);
  }
}
function validIPv4(value) {
  const parts = String(value).split(".");
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255 && String(Number(part)) === part);
}
function validNetworkScope(value) {
  const scope = String(value || "").trim();
  if (!scope || scope.length > 50) return false;
  if (scope.includes("-")) {
    const parts = scope.split("-");
    if (parts.length !== 2 || !parts.every(validIPv4)) return false;
    const address = (ip) => ip.split(".").reduce((number, octet) => number * 256 + Number(octet), 0);
    return address(parts[0]) <= address(parts[1]);
  }
  if (scope.includes("/")) {
    const parts = scope.split("/");
    return parts.length === 2 && validIPv4(parts[0]) && /^(?:[0-9]|[12][0-9]|3[0-2])$/.test(parts[1]);
  }
  return validIPv4(scope);
}
function refreshNetworkScopeRows() {
  const rows = [...document.querySelectorAll("#network-scope-list .network-scope-row")];
  rows.forEach((row, index) => {
    const number = index + 1;
    const label = row.querySelector("label");
    const input = row.querySelector("input");
    const remove = row.querySelector("button");
    if (label) { label.textContent = `Segment ${number}`; label.htmlFor = `discovery-network-${number}`; }
    if (input) { input.id = `discovery-network-${number}`; input.setAttribute("aria-label", `IPv4 subnet or range for segment ${number}`); }
    if (remove) remove.setAttribute("aria-label", `Remove segment ${number}`);
  });
  const badge = document.querySelector('[data-action="add-network-scope"] span');
  if (badge) badge.textContent = `${n(rows.length)} / 64`;
}
function configError(message) {
  const element = document.getElementById("config-error");
  if (!element) return;
  element.textContent = message;
  element.hidden = !message;
}
function updateSnmpCard(card) {
  const version = card.querySelector('[name="version"]').value;
  const level = card.querySelector('[name="securityLevel"]').value;
  card.querySelector(".legacy-credentials").hidden = version === "3";
  card.querySelector(".v3-credentials").hidden = version !== "3";
  card.querySelector(".v3-auth-field").hidden = version !== "3" || level === "noAuthNoPriv";
  card.querySelector(".v3-priv-field").hidden = version !== "3" || level !== "authPriv";
}
async function openDiscoveryConfig(id) {
  try {
    const config = state.demo
      ? state.demoAgentConfigs[id] || {
          revision: 0,
          snmp: {
            enabled: true,
            autoDiscover: true,
            discoveryProfiles: [{
              id: "demo-profile",
              name: "Network switches",
              port: 161,
              version: "3",
              username: "snmp-reader",
              securityLevel: "authPriv",
              authProtocol: "SHA",
              privProtocol: "AES",
              hasAuthPassword: true,
              hasPrivPassword: true,
              collect: { system: true, interfaces: true, lldp: true, cdp: true, fdb: true },
            }],
            targets: [{
              id: "demo-switch",
              host: "192.168.1.2",
              port: 161,
              version: "3",
              username: "snmp-reader",
              securityLevel: "authPriv",
              authProtocol: "SHA256",
              privProtocol: "AES",
              hasAuthPassword: true,
              hasPrivPassword: true,
              collect: { system: true, interfaces: true, lldp: true, cdp: true, fdb: true },
            }],
          },
        }
      : await api(`/api/agents/${encodeURIComponent(id)}/config`);
    state.modal = { kind: "discovery-config", id, config };
    render();
  } catch (err) {
    notify(err.message, true);
  }
}
async function submitDiscoveryConfig(form) {
  configError("");
  if (!form.reportValidity()) return;
  let discovery = null;
  if (form.querySelector("#web-managed-scope").checked) {
    const scopeInputs = [...form.querySelectorAll('[name="discovery-network"]')];
    const networks = scopeInputs.map((input) => input.value.trim());
    if (!networks.length || networks.length > 64 || networks.some((scope) => !validNetworkScope(scope))) {
      configError("Add 1 to 64 valid IPv4 CIDRs, addresses, or inclusive ranges, one per segment.");
      scopeInputs.find((input) => !validNetworkScope(input.value))?.focus();
      return;
    }
    if (new Set(networks).size !== networks.length) {
      configError("Each network segment must have a unique scope.");
      return;
    }
    discovery = { networks };
    const rawPorts = form.querySelector("#discovery-ports").value.trim();
    if (rawPorts) {
      const parts = rawPorts.split(/[\s,]+/).filter(Boolean);
      const ports = parts.map(Number);
      if (!ports.length || ports.length > 32 || ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535) || new Set(ports).size !== ports.length) {
        configError("Enter 1 to 32 unique TCP ports between 1 and 65535, separated by commas.");
        form.querySelector("#discovery-ports").focus();
        return;
      }
      discovery.ports = ports;
    }
    const interval = form.querySelector("#discovery-interval").value.trim();
    if (interval) {
      const intervalMs = agentDurationMs(interval) || 0;
      if (intervalMs < 60000 || intervalMs > 7 * 24 * 3600000) {
        configError("Enter a scan interval from 1 minute to 7 days, such as 15m or 1h.");
        form.querySelector("#discovery-interval").focus();
        return;
      }
      discovery.scanInterval = interval;
    }
    const rawMaxHosts = form.querySelector("#discovery-max-hosts").value.trim();
    if (rawMaxHosts) {
      const maxHosts = Number(rawMaxHosts);
      if (!Number.isInteger(maxHosts) || maxHosts < 1 || maxHosts > 4096) {
        configError("Addresses per scan must be between 1 and 4096.");
        form.querySelector("#discovery-max-hosts").focus();
        return;
      }
      discovery.maxHosts = maxHosts;
    }
  }
  const cards = [...form.querySelectorAll(".snmp-target")];
  const profileCards = [...form.querySelectorAll(".snmp-profile")];
  if (cards.length > 32) {
    configError("An agent can poll up to 32 explicit switch targets.");
    return;
  }
  if (profileCards.length > 4) {
    configError("An agent can try up to 4 automatic discovery profiles.");
    return;
  }
  const enabled = form.querySelector("#snmp-enabled").checked;
  const autoDiscover = enabled && form.querySelector("#snmp-auto-discover").checked;
  if (enabled && !cards.length && !autoDiscover) {
    configError("Enable automatic discovery and add a profile, or add a specific switch target.");
    return;
  }
  if (enabled && autoDiscover && !profileCards.length) {
    configError("Add at least one credential profile for automatic discovery.");
    return;
  }
  const discoveryProfiles = [];
  const profileNames = new Set();
  for (const card of profileCards) {
    const read = (name) => card.querySelector(`[name="${name}"]`)?.value.trim() || "";
    const secret = (name) => card.querySelector(`[name="${name}"]`)?.value || "";
    const checked = (name) => Boolean(card.querySelector(`[name="collect-${name}"]`)?.checked);
    const name = read("name");
    if (!name || name.length > 120) {
      configError("Each automatic discovery profile needs a name of up to 120 characters.");
      return;
    }
    if (profileNames.has(name.toLowerCase())) {
      configError(`The profile name ${name} is already in use.`);
      return;
    }
    profileNames.add(name.toLowerCase());
    const version = read("version");
    const sameVersion = card.dataset.originalVersion === version;
    const profile = {
      id: card.dataset.profileId,
      name,
      port: Number(read("port")),
      version,
      timeoutMs: Number(read("timeoutMs")),
      retries: Number(read("retries")),
      collect: {
        system: checked("system"),
        interfaces: checked("interfaces"),
        lldp: checked("lldp"),
        cdp: checked("cdp"),
        fdb: checked("fdb"),
      },
    };
    if (!Object.values(profile.collect).some(Boolean)) {
      configError(`Choose at least one data source for ${name}.`);
      return;
    }
    if (version === "3") {
      profile.username = read("username");
      profile.securityLevel = read("securityLevel");
      profile.contextName = read("contextName");
      if (!profile.username) {
        configError(`Enter an SNMP v3 username for ${name}.`);
        return;
      }
      if (profile.securityLevel !== "noAuthNoPriv") {
        profile.authProtocol = read("authProtocol");
        const password = secret("authPassword");
        if (password) profile.authPassword = password;
        if (!password && !(sameVersion && card.dataset.hasAuthPassword === "true")) {
          configError(`Enter an authentication password for ${name}.`);
          return;
        }
        if (password && password.length < 8) {
          configError(`The authentication password for ${name} needs at least 8 characters.`);
          return;
        }
      }
      if (profile.securityLevel === "authPriv") {
        profile.privProtocol = read("privProtocol");
        const password = secret("privPassword");
        if (password) profile.privPassword = password;
        if (!password && !(sameVersion && card.dataset.hasPrivPassword === "true")) {
          configError(`Enter a privacy password for ${name}.`);
          return;
        }
        if (password && password.length < 8) {
          configError(`The privacy password for ${name} needs at least 8 characters.`);
          return;
        }
      }
    } else {
      const community = secret("community");
      if (community) profile.community = community;
      if (!community && !(sameVersion && card.dataset.hasCommunity === "true")) {
        configError(`Enter a read-only community string for ${name}.`);
        return;
      }
    }
    discoveryProfiles.push(profile);
  }
  const targets = [];
  const seen = new Set();
  for (const card of cards) {
    const read = (name) => card.querySelector(`[name="${name}"]`)?.value.trim() || "";
    const secret = (name) => card.querySelector(`[name="${name}"]`)?.value || "";
    const checked = (name) => Boolean(card.querySelector(`[name="collect-${name}"]`)?.checked);
    const host = read("host");
    if (!validIPv4(host)) {
      configError(`Enter a valid IPv4 management address for ${host || "each switch"}.`);
      card.querySelector('[name="host"]').focus();
      return;
    }
    const targetKey = `${host}:${read("port")}`;
    if (seen.has(targetKey)) {
      configError(`The switch target ${targetKey} is already in this agent's list.`);
      return;
    }
    seen.add(targetKey);
    const version = read("version");
    const sameIdentity = card.dataset.originalVersion === version && card.dataset.originalHost === host && Number(card.dataset.originalPort) === Number(read("port"));
    const target = {
      id: card.dataset.targetId,
      host,
      port: Number(read("port")),
      version,
      timeoutMs: Number(read("timeoutMs")),
      retries: Number(read("retries")),
      collect: {
        system: checked("system"),
        interfaces: checked("interfaces"),
        lldp: checked("lldp"),
        cdp: checked("cdp"),
        fdb: checked("fdb"),
      },
    };
    if (!Object.values(target.collect).some(Boolean)) {
      configError(`Choose at least one type of switch data to collect from ${host}.`);
      return;
    }
    if (version === "3") {
      target.username = read("username");
      target.securityLevel = read("securityLevel");
      target.contextName = read("contextName");
      if (!target.username) {
        configError(`Enter an SNMP v3 username for ${host}.`);
        return;
      }
      if (target.securityLevel !== "noAuthNoPriv") {
        target.authProtocol = read("authProtocol");
        const password = secret("authPassword");
        if (password) target.authPassword = password;
        if (!password && !(sameIdentity && card.dataset.hasAuthPassword === "true")) {
          configError(`Enter an authentication password for ${host}.`);
          return;
        }
        if (password && password.length < 8) {
          configError(`The authentication password for ${host} needs at least 8 characters.`);
          return;
        }
      }
      if (target.securityLevel === "authPriv") {
        target.privProtocol = read("privProtocol");
        const password = secret("privPassword");
        if (password) target.privPassword = password;
        if (!password && !(sameIdentity && card.dataset.hasPrivPassword === "true")) {
          configError(`Enter a privacy password for ${host}.`);
          return;
        }
        if (password && password.length < 8) {
          configError(`The privacy password for ${host} needs at least 8 characters.`);
          return;
        }
      }
    } else {
      const community = secret("community");
      if (community) target.community = community;
      if (!community && !(sameIdentity && card.dataset.hasCommunity === "true")) {
        configError(`Enter a read-only community string for ${host}.`);
        return;
      }
    }
    targets.push(target);
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  button.textContent = "Saving…";
  try {
    const payload = { revision: state.modal.config?.revision || 0, discovery, snmp: { enabled, autoDiscover, discoveryProfiles, targets } };
    if (state.demo) {
      state.demoAgentConfigs[form.dataset.agentId] = payload;
      state.modal = null;
      notify("Preview updated. Start the API to save discovery settings.");
    } else {
      const saved = await api(`/api/agents/${encodeURIComponent(form.dataset.agentId)}/config`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      const agent = byId(form.dataset.agentId, state.data.agents);
      if (agent) agent.configRevision = saved.revision;
      state.modal = null;
      render();
      notify("Agent settings saved. Waiting for confirmation, usually within 2 minutes or after the current scan.");
    }
  } catch (err) {
    button.disabled = false;
    button.textContent = "Save agent settings";
    configError(err.status === 409 ? "This agent's configuration changed in another session. Close and reopen settings before saving." : err.message);
  }
}
async function submitDeviceName(form) {
  const device = byId(form.dataset.id, state.data.devices);
  if (!device) return;
  const override = String(new FormData(form).get("nameOverride") || "").trim() || null;
  if (override === (device.nameOverride || null)) {
    state.modal = null;
    render();
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    if (state.demo) {
      device.nameOverride = override;
      state.modal = null;
      render();
      notify("Preview updated. Start the API to save permanent changes.");
    } else {
      await api(`/api/devices/${encodeURIComponent(device.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ nameOverride: override }),
      });
      state.modal = null;
      await loadAll(true);
      notify(override ? "Display name saved." : "Display name reset to the discovered or saved name.");
    }
  } catch (err) {
    button.disabled = false;
    notify(err.message, true);
  }
}
async function submitRecord(form) {
  const kind = form.dataset.kind;
  const id = form.dataset.id;
  let values = Object.fromEntries(new FormData(form).entries());
  const numberFields =
    {
      rack: ["heightU", "powerCapacityWatts"],
      device: ["rackUnit", "rackHeightU", "powerDrawWatts"],
      vlan: ["number"],
    }[kind] || [];
  for (const key of numberFields) {
    values[key] =
      values[key] === ""
        ? key === "rackUnit"
          ? null
          : 0
        : Number(values[key]);
  }
  if (kind === "device") {
    const existingDevice = id ? byId(id, state.data.devices) : null;
    if ("nameOverride" in values) values.nameOverride = String(values.nameOverride).trim() || null;
    if (existingDevice?.source === "agent" && form.dataset.rackEquipment !== "true") {
      delete values.name;
      delete values.hostname;
    } else if (existingDevice?.nameOverride) {
      delete values.name;
    }
    if (form.dataset.rackEquipment === "true" && existingDevice?.source !== "agent") values.rackItem = true;
    else if ("rackItem" in values) values.rackItem = values.rackItem === "true";
    values.rackId = values.rackId || null;
    if (form.dataset.rackEquipment === "true" && id) delete values.vlanId;
    else values.vlanId = values.vlanId || null;
    if (form.dataset.rackEquipment === "true") {
      const rack = byId(values.rackId, state.data.racks);
      const unit = Number(values.rackUnit);
      const height = Number(values.rackHeightU);
      if (!rack || !Number.isInteger(unit) || !Number.isInteger(height) || unit < 1 || height < 1 || unit + height - 1 > Number(rack.heightU)) {
        rackEquipmentError("Choose rack units that fit inside this rack.");
        return;
      }
      if (state.data.devices.some((device) => device.id !== id && device.rackId === rack.id &&
        Number(device.rackUnit) > 0 && Number(device.rackUnit) <= unit + height - 1 &&
        Number(device.rackUnit) + Number(device.rackHeightU || 1) - 1 >= unit)) {
        rackEquipmentError("Those rack units are occupied. Choose another position.");
        return;
      }
    }
    if (existingDevice?.source === "agent" && form.dataset.rackEquipment !== "true") {
      values = Object.fromEntries(Object.entries(values).filter(([key, value]) =>
        String(existingDevice[key] ?? "") !== String(value ?? "")));
    }
  }
  if (kind === "log") {
    values.deviceId = state.modal.prefill.deviceId;
    values.performedAt = new Date(
      `${values.performedAt}T12:00:00`,
    ).toISOString();
    values.nextDueAt = values.nextDueAt
      ? new Date(`${values.nextDueAt}T12:00:00`).toISOString()
      : null;
  }
  const key = {
    rack: "racks",
    device: "devices",
    cable: "cables",
    vlan: "vlans",
    log: "serviceLogs",
  }[kind];
  const route = kind === "log" ? "service-logs" : key;
  try {
    if (kind === "device" && id && !Object.keys(values).length) {
      state.modal = null;
      render();
      return;
    }
    if (state.demo) {
      if (id) {
        const existing = byId(id, state.data[key]);
        Object.assign(existing, values);
      } else {
        const newId = crypto.randomUUID();
        state.data[key].push({
          id: newId,
          ...values,
          source: "demo",
          createdAt: new Date().toISOString(),
        });
        if (form.dataset.rackEquipment === "true") state.selectedDeviceId = newId;
      }
      recomputeDemo();
      state.modal = null;
      notify("Preview updated. Start the API to save permanent changes.");
    } else {
      const saved = await api(`/api/${route}${id ? `/${encodeURIComponent(id)}` : ""}`, {
        method: id ? "PATCH" : "POST",
        body: JSON.stringify(values),
      });
      if (form.dataset.rackEquipment === "true") state.selectedDeviceId = saved.id || null;
      state.modal = null;
      await loadAll(true);
      notify(
        id
          ? "Changes saved."
          : form.dataset.rackEquipment === "true" ? "Rack equipment placed." : `${kind === "log" ? "Service note" : kind.charAt(0).toUpperCase() + kind.slice(1)} added.`,
      );
    }
  } catch (err) {
    if (form.dataset.rackEquipment === "true") rackEquipmentError(err.message);
    else notify(err.message, true);
  }
}
async function deleteRecord(kind, id) {
  const route = {
    rack: "racks",
    device: "devices",
    cable: "cables",
    vlan: "vlans",
  }[kind];
  if (!confirm(`Delete this ${kind}? This cannot be undone.`)) return;
  try {
    if (state.demo) {
      state.data[route] = state.data[route].filter((x) => x.id !== id);
      recomputeDemo();
    } else {
      await api(`/api/${route}/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    }
    if (state.modal?.id === id) state.modal = null;
    if (kind === "cable" && state.selectedCableId === id) state.selectedCableId = null;
    if (!state.demo) await loadAll(true);
    notify(`${kind.charAt(0).toUpperCase() + kind.slice(1)} deleted.`);
  } catch (err) {
    notify(err.message, true);
  }
}
function exportData() {
  const payload = {
    exportedAt: new Date().toISOString(),
    preview: state.demo,
    version: 2,
    tenant: state.tenancy?.tenant || null,
    site: activeSite(),
    ...state.data,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `patchnest-export-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notify("Workspace exported as JSON.");
}
function showAuthError(message, elementId = "auth-error") {
  const error = document.getElementById(elementId);
  if (!error) {
    notify(message, true);
    return;
  }
  error.textContent = message;
  error.hidden = false;
}
function authBusy(form, busy) {
  const button = form?.querySelector('[type="submit"]');
  if (button) button.disabled = busy;
  if (form) form.setAttribute("aria-busy", String(busy));
}
async function signedIn() {
  state.needsAuth = false;
  state.authView = "login";
  state.authMethod = "local";
  state.backupData = emptyBackupData();
  await loadAll();
}
async function loadSecurity() {
  if (state.demo || state.authUser?.provider !== "local" || state.securityLoading) return;
  state.securityLoading = true;
  try {
    const [me, keys] = await Promise.all([
      api("/api/auth/check"),
      api("/api/auth/local/passkeys"),
    ]);
    state.authUser = me.user || me;
    state.passkeys = keys.items || (Array.isArray(keys) ? keys : []);
  } catch (err) {
    notify(err.message, true);
  } finally {
    state.securityLoading = false;
    if (state.page === "settings") render();
  }
}
async function loadTlsSettings() {
  if (state.demo || !state.authUser?.isPlatformAdmin || state.tlsLoading) return;
  clearTimeout(state.tlsPollTimer);
  state.tlsLoading = true;
  try {
    state.tlsSettings = await api("/api/server/tls", { tenantScoped: false });
    state.tlsError = null;
    if (state.tlsTrust &&
      (state.tlsTrust.activeMode || state.tlsTrust.mode) !==
      (state.tlsSettings.activeMode || state.tlsSettings.mode)) void loadTlsTrust();
  } catch (err) {
    state.tlsError = err.message;
  } finally {
    state.tlsLoading = false;
    if (state.page === "settings") render();
    if (state.page === "settings" && state.tlsSettings?.mode === "letsencrypt" &&
      state.tlsSettings.letsEncrypt?.status === "pending") {
      state.tlsPollTimer = setTimeout(() => void loadTlsSettings(), 6000);
    }
  }
}
async function loadTlsTrust() {
  if (state.demo || !state.authUser || state.noWorkspaceAccess || state.tlsTrustLoading) return;
  state.tlsTrustLoading = true;
  try {
    state.tlsTrust = await api("/api/settings/tls/trust");
  } catch {
    state.tlsTrust = null;
  } finally {
    state.tlsTrustLoading = false;
    if (state.page === "settings" || state.page === "agents" || state.modal?.kind === "install") render();
  }
}
async function downloadAgentTrustCertificate() {
  const target = new URL(`${API_BASE}/api/settings/tls/certificate`, location.href);
  if (target.protocol !== "https:") throw new Error("Open Patchnest over HTTPS before downloading a trust certificate.");
  const response = await fetch(target, {
    credentials: API_BASE ? "include" : "same-origin",
    cache: "no-store",
    headers: state.selectedTenantId ? { "X-Patchnest-Tenant-ID": state.selectedTenantId } : {},
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Certificate download failed (${response.status})`);
  }
  const pem = await response.text();
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) throw new Error("The server did not return a PEM certificate.");
  const url = URL.createObjectURL(new Blob([pem], { type: "application/x-pem-file" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "patchnest-server-cert.pem";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function signInWithPasskey(username) {
  if (!window.SimpleWebAuthnBrowser?.startAuthentication) {
    showAuthError("Passkeys are not available in this browser.");
    return;
  }
  if (!username) {
    showAuthError("Enter your username first, then choose passkey sign-in.");
    document.querySelector('#auth-login-form [name="username"]')?.focus();
    return;
  }
  const button = document.querySelector('[data-action="auth-passkey-login"]');
  if (button) button.disabled = true;
  try {
    const begin = await api("/api/auth/local/passkeys/authentication/options", {
      method: "POST", body: JSON.stringify({ username }),
    });
    const response = await window.SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: begin.optionsJSON || begin.options || begin });
    await api("/api/auth/local/passkeys/authentication/verify", {
      method: "POST", body: JSON.stringify({ response }),
    });
    await signedIn();
  } catch (err) {
    showAuthError(err.name === "NotAllowedError" ? "Passkey sign-in was cancelled or timed out." : err.message);
  } finally {
    if (button) button.disabled = false;
  }
}
async function confirmPasskeyStep() {
  const step = state.passkeyStep;
  if (!step) return;
  if (!window.SimpleWebAuthnBrowser?.startAuthentication) {
    showAuthError(`Passkeys are not available in this browser.${step.mfaAvailable ? " Use an authenticator or recovery code instead." : ""}`);
    return;
  }
  const button = document.querySelector('[data-action="auth-passkey-confirm"]');
  if (button) button.disabled = true;
  try {
    const response = await window.SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: step.optionsJSON });
    await api("/api/auth/local/passkeys/authentication/verify", {
      method: "POST", body: JSON.stringify({ response }),
    });
    state.passkeyStep = null;
    await signedIn();
  } catch (err) {
    showAuthError(err.name === "NotAllowedError" ? "The passkey check was cancelled or timed out. Choose Use your passkey to try again." : err.message);
  } finally {
    if (button) button.disabled = false;
  }
}
async function registerPasskey(form) {
  if (!window.SimpleWebAuthnBrowser?.startRegistration) {
    showAuthError("Passkeys are not available in this browser.", "security-error");
    return;
  }
  authBusy(form, true);
  try {
    const name = String(new FormData(form).get("name") || "").trim();
    const begin = await api("/api/auth/local/passkeys/registration/options", { method: "POST" });
    const response = await window.SimpleWebAuthnBrowser.startRegistration({ optionsJSON: begin.optionsJSON || begin.options || begin });
    await api("/api/auth/local/passkeys/registration/verify", {
      method: "POST", body: JSON.stringify({ name, response }),
    });
    state.modal = null;
    await loadSecurity();
    notify("Passkey added. You can use it to sign in next time.");
  } catch (err) {
    showAuthError(err.name === "NotAllowedError" ? "Passkey setup was cancelled or timed out." : err.message, "security-error");
  } finally {
    authBusy(form, false);
  }
}
document.addEventListener("click", async (event) => {
  if (state.accountMenuOpen && !event.target.closest(`.account-menu-wrap--${state.accountMenuOpen}`)) closeAccountMenu();
  const pageEl = event.target.closest("[data-page]");
  if (pageEl) {
    event.preventDefault();
    closeAccountMenu();
    if (state.topologyFullscreen) setTopologyFullscreen(false);
    state.page = pageEl.dataset.page;
    state.mobileOpen = false;
    state.search = "";
    state.filter = "all";
    location.hash = state.page;
    render();
    if (state.page === "settings") {
      void loadSecurity();
      void loadTlsSettings();
      void loadTlsTrust();
    } else {
      clearTimeout(state.tlsPollTimer);
    }
    if (state.page === "health" && !state.demo && Date.now() - (state.healthRefreshedAt || 0) > 30000) void refreshHealth();
    if (state.page === "agents") {
      void loadAgentReleases();
      void loadTlsTrust();
      if (state.selectedAgentId) {
        void loadAgentTopology(state.selectedAgentId);
        void loadAgentActivity(state.selectedAgentId);
      }
    }
    if (state.page === "cables") void loadObservedTopology();
    if (state.page === "topology") void loadTopologyLayout();
    if (state.page === "backups") void loadBackups();
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  const topologyNode = event.target.closest("[data-topology-device]");
  if (topologyNode) {
    if (topologyView?.suppressClick) return;
    const id = topologyNode.dataset.topologyDevice;
    state.topologyDeviceId = state.topologyDeviceId === id && !state.topologyCableId ? null : id;
    state.topologyCableId = null;
    renderTopologyKeepingScroll();
    return;
  }
  if (topologyView?.suppressClick && event.target.closest(".topology-scroll")) return;
  const topologyCable = event.target.closest("[data-topology-cable]");
  if (topologyCable) {
    state.topologyCableId = topologyCable.dataset.topologyCable;
    state.topologyDeviceId = null;
    renderTopologyKeepingScroll();
    return;
  }
  if (event.target.closest(".topology-canvas") && (state.topologyCableId || state.topologyDeviceId)) {
    state.topologyCableId = null;
    state.topologyDeviceId = null;
    renderTopologyKeepingScroll();
    return;
  }
  const cableMapHit = event.target.closest("[data-cable-map-id]");
  if (cableMapHit) {
    state.selectedCableId = cableMapHit.dataset.cableMapId;
    renderCableKeepingScroll();
    return;
  }
  const rackInspectEl = event.target.closest("[data-rack-inspect]");
  if (rackInspectEl) {
    state.selectedDeviceId = rackInspectEl.dataset.rackInspect;
    renderRackKeepingScroll();
    return;
  }
  const rackEl = event.target.closest("[data-rack]");
  if (rackEl) {
    state.selectedRackId = rackEl.dataset.rack;
    state.rackPlacingDeviceId = null;
    render();
    return;
  }
  const deviceEl = event.target.closest("[data-device]");
  if (deviceEl) {
    const device = byId(deviceEl.dataset.device, state.data.devices);
    state.selectedDeviceId = deviceEl.dataset.device;
    state.page = isRackItem(device) ? "racks" : "devices";
    if (state.page === "racks" && device.rackId) state.selectedRackId = device.rackId;
    location.hash = state.page;
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  const agentEl = event.target.closest("[data-agent]");
  if (agentEl) {
    state.selectedAgentId = agentEl.dataset.agent;
    state.selectedSwitchIp = null;
    state.topologyExpanded = { neighbors: false, interfaces: false, fdb: false };
    state.topologyInterfaceSearch = "";
    state.topologyInterfaceFilter = "all";
    state.activityFilter = "all";
    state.activityExpanded = false;
    render();
    void loadAgentTopology(state.selectedAgentId);
    void loadAgentActivity(state.selectedAgentId);
    return;
  }
  const switchEl = event.target.closest("[data-switch-ip]");
  if (switchEl) {
    state.selectedSwitchIp = switchEl.dataset.switchIp;
    state.topologyExpanded = { neighbors: false, interfaces: false, fdb: false };
    state.topologyInterfaceSearch = "";
    state.topologyInterfaceFilter = "all";
    render();
    return;
  }
  const observedSwitchEl = event.target.closest("[data-observed-switch]");
  if (observedSwitchEl) {
    state.selectedObservedSwitchIp = observedSwitchEl.dataset.observedSwitch;
    state.observedPage = 0;
    render();
    return;
  }
  const backupDeviceEl = event.target.closest("[data-backup-device]");
  if (backupDeviceEl) {
    state.backupData.selectedKey = backupDeviceEl.dataset.backupDevice;
    state.backupData.selectedSnapshotId = null;
    const selected = backupDevices(state.backupData, state.data.agents)
      .find((device) => device.key === state.backupData.selectedKey);
    render();
    if (selected?.target) void loadBackupHistory(selected.target.id);
    return;
  }
  const backupSnapshotEl = event.target.closest("[data-backup-snapshot]");
  if (backupSnapshotEl) {
    state.backupData.selectedSnapshotId = backupSnapshotEl.dataset.backupSnapshot;
    render();
    void loadBackupPreview(state.backupData.selectedSnapshotId);
    return;
  }
  const actionEl = event.target.closest(
    "button[data-action],.mobile-overlay[data-action],.modal-backdrop[data-action]",
  );
  if (!actionEl) return;
  const action = actionEl.dataset.action;
  if (
    actionEl.classList.contains("modal-backdrop") &&
    event.target !== actionEl
  )
    return;
  if (action === "account-menu-toggle") {
    const placement = actionEl.dataset.placement;
    if (placement === "header" || placement === "sidebar") toggleAccountMenu(placement);
    return;
  }
  if (action === "backup-tab") {
    state.backupData.tab = actionEl.dataset.tab === "profiles" ? "profiles" : "devices";
    render();
    return;
  }
  if (action === "backup-filter") {
    state.backupData.filter = actionEl.dataset.filter || "all";
    render();
    return;
  }
  if (action === "backup-refresh") { await loadBackups(); return; }
  if (action === "backup-bulk-open") {
    const devices = backupDevices(state.backupData, state.data.agents);
    const selected = devices.find((device) => device.key === state.backupData.selectedKey);
    const available = devices.filter((device) => !device.target &&
      (state.selectedSiteId === "all" || device.siteId === state.selectedSiteId));
    const agentId = available.some((device) => device.agentId === selected?.agentId)
      ? selected.agentId : available[0]?.agentId;
    state.modal = { kind: "backup-bulk-targets", agentId };
    render();
    return;
  }
  if (action === "backup-review-keys") {
    state.modal = { kind: "backup-key-review" };
    render();
    return;
  }
  if (action === "backup-review-refresh") { await loadBackups(); return; }
  if (action === "backup-bulk-select-suggested") {
    const form = document.getElementById("backup-bulk-setup-form");
    if (!form) return;
    let selected = form.querySelectorAll(".backup-bulk-check:checked").length;
    for (const row of form.querySelectorAll(".backup-bulk-row:not([hidden])")) {
      const checkbox = row.querySelector(".backup-bulk-check");
      const driver = row.querySelector(".backup-bulk-driver select");
      if (selected >= 100) break;
      if (checkbox && !checkbox.checked && !checkbox.disabled && driver?.value &&
          !driver.selectedOptions[0]?.disabled) { checkbox.checked = true; selected++; }
    }
    updateBackupBatchSelection("switches");
    return;
  }
  if (action === "backup-select-first-keys") {
    const form = document.getElementById("backup-key-review-form");
    if (!form) return;
    let selected = 0;
    for (const checkbox of form.querySelectorAll(".backup-key-check")) {
      checkbox.checked = selected < 100;
      if (checkbox.checked) selected++;
    }
    updateBackupBatchSelection("keys");
    return;
  }
  if (action === "backup-inspect-changed-key") {
    state.backupData.selectedKey = actionEl.dataset.key;
    state.backupData.filter = "all";
    state.backupData.search = "";
    state.modal = null;
    const selected = backupDevices(state.backupData, state.data.agents)
      .find((device) => device.key === state.backupData.selectedKey);
    render();
    if (selected?.target) void loadBackupHistory(selected.target.id);
    return;
  }
  if (action === "backup-add-profile" || action === "backup-edit-profile") {
    const sourceDevice = state.modal?.kind === "backup-target"
      ? backupDevices(state.backupData, state.data.agents).find((device) => device.key === state.modal.key)
      : null;
    const sourceBulk = state.modal?.kind === "backup-bulk-targets" ? state.modal.agentId : null;
    const bulkAgent = sourceBulk ? state.data.agents.find((agent) => agent.id === sourceBulk) : null;
    state.modal = { kind: "backup-profile", id: actionEl.dataset.id || null,
      fromTarget: Boolean(sourceDevice), fromBulk: sourceBulk,
      siteId: sourceDevice?.siteId || bulkAgent?.siteId };
    render();
    return;
  }
  if (action === "backup-configure-device" || action === "backup-edit-device") {
    state.modal = { kind: "backup-target", key: actionEl.dataset.key };
    render();
    return;
  }
  if (action === "backup-delete-profile") {
    const profile = state.backupData.profiles.find((item) => item.id === actionEl.dataset.id);
    if (!profile || !confirm(`Remove access profile ${profile.name}?`)) return;
    if (state.demo) { notify("Profile changes need a connected Patchnest API.", true); return; }
    try {
      await api(`/api/config-backups/profiles/${encodeURIComponent(profile.id)}`, { method: "DELETE" });
      await loadBackups();
      notify("Access profile removed.");
    } catch (err) { notify(err.message, true); }
    return;
  }
  if (action === "backup-remove-device") {
    const target = state.backupData.targets.find((item) => item.id === actionEl.dataset.id);
    if (!target || !confirm(`Remove backup setup for ${target.ip}? This also deletes its saved configuration history.`)) return;
    if (state.demo) { notify("Backup changes need a connected Patchnest API.", true); return; }
    try {
      await api(`/api/config-backups/targets/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      state.modal = null;
      await loadBackups();
      notify("Backup setup removed.");
    } catch (err) { notify(err.message, true); }
    return;
  }
  if (action === "backup-run") {
    if (state.demo) { notify("Connect Patchnest to collect a live switch configuration.", true); return; }
    const backup = state.backupData;
    const targetId = actionEl.dataset.id;
    const target = backup.targets.find((item) => item.id === targetId);
    if (!target || backupInProgress(target) || backup.requestingTargetIds.has(targetId)) return;
    const device = backupDevices(backup, state.data.agents).find((item) => item.target?.id === targetId);
    if (device && device.key !== backup.selectedKey) {
      backup.selectedKey = device.key;
      backup.selectedSnapshotId = null;
    }
    backup.requestingTargetIds.add(targetId);
    renderBackupProgress();
    try {
      const result = await api(`/api/config-backups/targets/${encodeURIComponent(targetId)}/run`, { method: "POST" });
      if (state.backupData !== backup) return;
      notify(result.alreadyQueued ? "A backup job is already queued or running." : "Backup job queued for the site agent.");
      await loadBackups();
    } catch (err) {
      if (state.backupData === backup) notify(err.message, true);
    } finally {
      backup.requestingTargetIds.delete(targetId);
      if (state.backupData === backup) renderBackupProgress();
    }
    return;
  }
  if (action === "backup-approve-key") {
    const target = state.backupData.targets.find((item) => item.id === actionEl.dataset.id);
    if (!target?.candidateHostKeySha256) return;
    if (state.demo) { notify("Host-key approval needs a connected Patchnest API.", true); return; }
    actionEl.disabled = true;
    try {
      await api(`/api/config-backups/targets/${encodeURIComponent(target.id)}`, { method: "PATCH",
        body: JSON.stringify({ hostKeySha256: target.candidateHostKeySha256 }) });
      await api(`/api/config-backups/targets/${encodeURIComponent(target.id)}/run`, { method: "POST" });
      await loadBackups();
      notify("SSH identity approved. The first backup is queued.");
    } catch (err) { notify(err.message, true); actionEl.disabled = false; }
    return;
  }
  if (action === "backup-download-raw") {
    actionEl.disabled = true;
    try { await downloadBackupRaw(actionEl.dataset.id); notify("Original configuration downloaded."); }
    catch (err) { notify(err.message, true); }
    finally { actionEl.disabled = false; }
    return;
  }
  if (action === "devices-clear-filters") {
    state.search = "";
    state.filter = "all";
    render();
    document.getElementById("device-search")?.focus({ preventScroll: true });
    return;
  }
  if (action === "observed-map-page") {
    const next = Number(actionEl.dataset.pageNumber);
    if (Number.isInteger(next) && next >= 0) {
      state.observedPage = next;
      render();
    }
    return;
  }
  if (action === "refresh-observed-topology") {
    await loadObservedTopology();
    return;
  }
  if (action === "document-observed-link") {
    const link = state.observedTopology?.links?.find((item) => String(item.id) === actionEl.dataset.id);
    if (!link || link.confidence === "possible" || !link.sourceDeviceId || !link.remoteDeviceId) return;
    state.modal = { kind: "cable", prefill: {
      fromDeviceId: link.sourceDeviceId, fromPort: link.localPort,
      toDeviceId: link.remoteDeviceId, toPort: link.remotePort,
      ...(link.medium === "fiber" ? { type: "Fiber" } : link.medium === "twinax" ? { type: "DAC" } : {}),
      notes: `Observed via ${String(link.protocol || "neighbor").toUpperCase()} on ${link.sourceName || link.sourceIp}. Verify the physical route before saving.`,
    } };
    render();
    return;
  }
  if (action === "tls-mode") {
    state.tlsModeChoice = actionEl.dataset.mode === "manual" ? "manual" : "letsencrypt";
    render();
    return;
  }
  if (action === "tls-refresh") {
    await loadTlsSettings();
    return;
  }
  if (action === "tls-copy-origin") {
    try {
      await navigator.clipboard.writeText(state.tlsSettings?.publicOrigin || location.origin);
      notify("Public app address copied.");
    } catch {
      notify("Copy was blocked by your browser.", true);
    }
    return;
  }
  if (action === "tls-download-cert") {
    actionEl.disabled = true;
    try {
      await downloadAgentTrustCertificate();
      notify("Public server certificate downloaded. Verify its fingerprint before installing it on an agent.");
    } catch (err) {
      notify(err.message, true);
    } finally {
      actionEl.disabled = false;
    }
    return;
  }
  if (action === "tls-renew") {
    actionEl.disabled = true;
    try {
      await api("/api/server/tls/renew", { method: "POST", tenantScoped: false });
      await loadTlsSettings();
      notify("Certificate renewal started. Status will update here.");
    } catch (err) {
      notify(err.message, true);
    } finally {
      actionEl.disabled = false;
    }
    return;
  }
  if (action === "select-cable-map") {
    state.selectedCableId = actionEl.dataset.id;
    renderCableKeepingScroll();
    return;
  }
  if (action === "select-topology-cable") {
    state.topologyCableId = actionEl.dataset.id;
    state.topologyDeviceId = null;
    renderTopologyKeepingScroll();
    return;
  }
  if (action === "topology-clear-filters") {
    state.topologyFilters = { type: "all", subnet: "all", vlan: "all" };
    state.topologyCableId = null;
    state.topologyDeviceId = null;
    renderTopologyKeepingScroll();
    if (state.topologyZoomAuto) fitTopology(true);
    return;
  }
  if (action === "topology-zoom-in" || action === "topology-zoom-out") {
    const factor = action === "topology-zoom-in" ? 1.25 : 0.8;
    setTopologyZoom(state.topologyZoom * factor);
    return;
  }
  if (action === "topology-zoom-reset") {
    setTopologyZoom(1);
    return;
  }
  if (action === "topology-zoom-fit") {
    fitTopology();
    return;
  }
  if (action === "topology-fullscreen") {
    setTopologyFullscreen(!state.topologyFullscreen);
    return;
  }
  if (action === "topology-export-pdf") {
    try {
      exportTopologyPdf();
      notify("Topology PDF downloaded.");
    } catch (err) {
      notify(err.message, true);
    }
    return;
  }
  if (action === "topology-auto-arrange") {
    if (!confirm("Reset this map to the automatic layout? Saved positions for this site view will be cleared for everyone.")) return;
    const key = topologyScopeKey();
    clearTimeout(topologySaveTimer);
    topologySaveSequence++;
    try {
      if (!state.demo) await api(`/api/topology/layout${siteQuery()}`, { method: "DELETE" });
      state.topologyLayouts[key] = { positions: {}, loaded: true };
      state.topologySaveState = "";
      notify("Map arranged automatically.");
    } catch (err) {
      notify(err.message, true);
    }
    return;
  }
  if (action === "rack-slot") {
    const unit = Number(actionEl.dataset.rackDropUnit);
    const rackId = actionEl.dataset.rackId;
    if (state.rackPlacingDeviceId) await placeDeviceInRack(state.rackPlacingDeviceId, rackId, unit);
    else {
      state.modal = { kind: "rack-equipment", presetKey: rackEquipmentPresets[0].key,
        prefill: { rackId, rackUnit: unit, siteId: byId(rackId, state.data.racks)?.siteId || activeSite()?.id } };
      render();
    }
    return;
  }
  if (action === "rack-add-equipment") {
    const rackId = actionEl.dataset.rackId || state.selectedRackId;
    if (!byId(rackId, state.data.racks)) return;
    state.modal = { kind: "rack-equipment", presetKey: rackEquipmentPresets[0].key,
      prefill: { rackId, siteId: byId(rackId, state.data.racks)?.siteId || activeSite()?.id } };
    render();
    return;
  }
  if (action === "rack-choose-preset") {
    const preset = rackEquipmentPresets.find((item) => item.key === actionEl.dataset.preset);
    if (!preset || state.modal?.kind !== "rack-equipment") return;
    if (preset.key === state.modal.presetKey) return;
    const catalogScroll = document.querySelector(".rack-equipment-catalog")?.scrollTop || 0;
    const modalScroll = document.querySelector(".rack-equipment-modal")?.scrollTop || 0;
    const currentPreset = rackEquipmentPresets.find((item) => item.key === state.modal.presetKey);
    const existing = byId(state.modal.id, state.data.devices);
    const form = document.getElementById("record-form");
    const values = form ? Object.fromEntries(new FormData(form).entries()) : {};
    state.modal.prefill = {
      ...state.modal.prefill,
      rackUnit: values.rackUnit || "",
      notes: values.notes || "",
      name: existing || values.name !== currentPreset?.name ? values.name : preset.name,
      rackHeightU: existing || Number(values.rackHeightU) !== currentPreset?.heightU
        ? values.rackHeightU : preset.heightU,
      powerDrawWatts: values.powerDrawWatts || 0,
    };
    state.modal.presetKey = preset.key;
    state.modal.presetChanged = true;
    render();
    document.querySelector(".rack-equipment-catalog")?.scrollTo(0, catalogScroll);
    document.querySelector(".rack-equipment-modal")?.scrollTo(0, modalScroll);
    [...document.querySelectorAll("[data-preset]")]
      .find((button) => button.dataset.preset === preset.key)?.focus({ preventScroll: true });
    return;
  }
  if (action === "rack-add-network-device") {
    const form = document.getElementById("record-form");
    const prefill = { ...(state.modal?.prefill || {}),
      ...(form ? Object.fromEntries(new FormData(form).entries()) : {}) };
    if (!state.modal?.id) {
      const preset = rackEquipmentPresets.find((item) => item.key === state.modal?.presetKey);
      if (prefill.name === preset?.name) prefill.name = "";
      prefill.type = "server";
    }
    state.modal = { kind: "device", id: state.modal?.id, prefill };
    render();
    return;
  }
  if (action === "rename-device") {
    let device = byId(actionEl.dataset.id, state.data.devices);
    if (!device && !state.demo) {
      await loadAll(true);
      device = byId(actionEl.dataset.id, state.data.devices);
    }
    if (!device) return;
    state.modal = { kind: "device-name", id: device.id };
    render();
    document.querySelector('#device-name-form [name="nameOverride"]')?.focus();
    return;
  }
  if (action === "clear-device-name-override") {
    const input = document.querySelector('#device-name-form [name="nameOverride"]');
    if (input) {
      input.value = "";
      input.focus();
      actionEl.disabled = true;
    }
    return;
  }
  if (action === "edit-device") {
    const device = byId(actionEl.dataset.id, state.data.devices);
    if (device && isRackEquipment(device) && device.source !== "agent" && device.rackId && Number(device.rackUnit) > 0) {
      const typePresets = rackEquipmentPresets.filter((preset) => preset.type.toLowerCase() === deviceType(device));
      const preset = typePresets.find((entry) => entry.heightU === Number(device.rackHeightU)) || typePresets[0] || rackEquipmentPresets.at(-1);
      state.modal = { kind: "rack-equipment", id: device.id, presetKey: preset.key,
        prefill: { rackId: device.rackId, rackUnit: device.rackUnit, siteId: device.siteId, notes: device.notes } };
      render();
      return;
    }
  }
  if (action === "rack-start-place") {
    const device = byId(actionEl.dataset.id, state.data.devices);
    const rack = byId(state.selectedRackId, state.data.racks);
    if (!device || !rack || (rack.siteId && device.siteId && rack.siteId !== device.siteId)) return;
    state.rackPlacingDeviceId = device.id;
    state.selectedDeviceId = device.id;
    renderRackKeepingScroll();
    return;
  }
  if (action === "rack-cancel-place") {
    state.rackPlacingDeviceId = null;
    renderRackKeepingScroll();
    return;
  }
  if (action === "rack-unplace-device") {
    await unplaceRackDevice(actionEl.dataset.id);
    return;
  }
  if (action === "rack-new-cable") {
    state.modal = { kind: "cable", prefill: { fromDeviceId: actionEl.dataset.id } };
    render();
    return;
  }
  if (action === "auth-method-local" || action === "auth-method-ldap") {
    state.authMethod = action === "auth-method-ldap" ? "ldap" : "local";
    render();
    return;
  }
  if (action === "auth-view-ldap") {
    state.authView = "login";
    state.authMethod = "ldap";
    render();
    return;
  }
  if (action === "auth-view-setup" || action === "auth-view-login") {
    state.authView = action === "auth-view-setup" ? "setup" : "login";
    render();
    return;
  }
  if (action === "auth-view-join") {
    state.authView = "join";
    render();
    return;
  }
  if (action === "auth-back") {
    state.authView = "login";
    state.passkeyStep = null;
    render();
    return;
  }
  if (action === "auth-view-mfa") {
    state.authView = "mfa";
    state.passkeyStep = null;
    render();
    return;
  }
  if (action === "auth-passkey-confirm") {
    await confirmPasskeyStep();
    return;
  }
  if (action === "auth-passkey-login") {
    const username = document.querySelector('#auth-login-form [name="username"]')?.value.trim();
    await signInWithPasskey(username);
    return;
  }
  if (action === "auth-logout") {
    closeAccountMenu();
    actionEl.disabled = true;
    try {
      await api("/api/auth/logout", { method: "POST" });
      state.authUser = null;
      state.passkeys = [];
      state.tenancy = null;
      state.selectedTenantId = null;
      state.tlsSettings = null;
      state.tlsTrust = null;
      state.needsAuth = true;
      state.authView = "login";
      state.mobileOpen = false;
      state.modal = null;
      try {
        state.authOptions = await api("/api/auth/options", { tenantScoped: false });
      } catch { /* Keep the last known sign-in methods if the connection drops. */ }
      render();
    } catch (err) {
      notify(err.status === 502
        ? "The reverse proxy returned 502 during sign-out. Check its error log for /api/auth/logout, then retry."
        : err.message, true);
    } finally {
      actionEl.disabled = false;
    }
    return;
  }
  if (action === "auth-enable-totp") {
    actionEl.disabled = true;
    try {
      const result = await api("/api/auth/local/totp/begin", { method: "POST" });
      state.modal = { kind: "totp-setup", secret: result.secret, otpauthUri: result.otpauthUri, qrCode: result.qrCode };
      render();
    } catch (err) {
      notify(err.message, true);
    }
    return;
  }
  if (action === "auth-copy-secret" || action === "auth-copy-codes") {
    try {
      const text = action === "auth-copy-secret" ? state.modal?.secret : state.modal?.codes?.join("\n");
      await navigator.clipboard.writeText(text || "");
      notify(action === "auth-copy-secret" ? "Setup key copied." : "Recovery codes copied.");
    } catch {
      showAuthError("Copy was blocked by your browser. Select the text and copy it manually.", "security-error");
    }
    return;
  }
  if (action === "auth-add-passkey") {
    state.modal = { kind: "add-passkey" };
    render();
    return;
  }
  if (action === "auth-remove-passkey") {
    const key = state.passkeys.find((item) => item.id === actionEl.dataset.id);
    if (!key) return;
    state.modal = { kind: "remove-passkey", id: key.id, name: key.name };
    render();
    return;
  }
  if (action === "auth-confirm-remove-passkey") {
    actionEl.disabled = true;
    try {
      await api(`/api/auth/local/passkeys/${encodeURIComponent(state.modal.id)}`, { method: "DELETE" });
      state.modal = null;
      await loadSecurity();
      notify("Passkey removed.");
    } catch (err) {
      showAuthError(err.message, "security-error");
      actionEl.disabled = false;
    }
    return;
  }
  if (action === "new-tenant") {
    state.modal = { kind: "tenant-form" };
    render();
    return;
  }
  if (action === "new-site" || action === "edit-site") {
    state.modal = { kind: "site-form", id: actionEl.dataset.id || null };
    render();
    return;
  }
  if (action === "view-site") {
    state.selectedSiteId = actionEl.dataset.id;
    if (state.selectedTenantId) localStorage.setItem(`patchnest_site_${state.selectedTenantId}`, state.selectedSiteId);
    state.page = "overview";
    location.hash = "overview";
    await loadAll();
    return;
  }
  if (action === "site-enrollment-key") {
    const id = actionEl.dataset.id || document.getElementById("install-site-select")?.value;
    const site = state.tenancy?.sites?.find((entry) => entry.id === id);
    if (!site || !canManageSites()) return;
    if (state.demo) { notify("Enrollment keys are available when the API is connected.", true); return; }
    if (!confirm(`Generate a new enrollment key for ${site.name}? The previous unused key will stop working.`)) return;
    actionEl.disabled = true;
    try {
      const result = await api(`/api/sites/${encodeURIComponent(site.id)}/enrollment-key`, { method: "POST" });
      state.modal = { kind: "site-key", key: result.enrollmentKey, siteName: site.name };
      render();
    } catch (err) {
      notify(err.message, true);
      actionEl.disabled = false;
    }
    return;
  }
  if (action === "delete-site") {
    const id = actionEl.dataset.id;
    const site = state.tenancy?.sites?.find((entry) => entry.id === id);
    if (!site || !confirm(`Delete ${site.name}? Sites with inventory or agents must be emptied first.`)) return;
    try {
      if (state.demo) state.tenancy.sites = state.tenancy.sites.filter((entry) => entry.id !== id);
      else await api(`/api/sites/${encodeURIComponent(id)}`, { method: "DELETE" });
      state.modal = null;
      if (state.selectedSiteId === id) state.selectedSiteId = "all";
      if (!state.demo) await loadAll(true);
      else render();
      notify("Site deleted.");
    } catch (err) { notify(err.message, true); }
    return;
  }
  if (action === "new-invite") {
    state.modal = { kind: "invite-form" };
    render();
    return;
  }
  if (action === "join-tenant") {
    state.modal = { kind: "join-tenant" };
    render();
    return;
  }
  if (action === "copy-linux-wget") {
    const command = linuxWgetCommand(state.agentReleases[0]);
    if (!command) { notify("The Linux download command is unavailable. Refresh the release catalog.", true); return; }
    try { await navigator.clipboard.writeText(command); notify("Linux agent download commands copied."); }
    catch { notify("Copy was blocked. Select the commands to copy them manually.", true); }
    return;
  }
  if (action === "copy-site-key" || action === "copy-invite-code") {
    const value = action === "copy-site-key" ? state.modal?.key : state.modal?.code;
    try { await navigator.clipboard.writeText(value || ""); notify("Code copied."); }
    catch { notify("Copy was blocked. Select the code to copy it manually.", true); }
    return;
  }
  if (action === "close-mobile") {
    state.mobileOpen = false;
    render();
    return;
  }
  if (action === "open-mobile") {
    state.mobileOpen = true;
    render();
    return;
  }
  if (action === "close-modal") {
    state.modal = null;
    render();
    return;
  }
  if (action === "refresh") {
    await loadAll();
    return;
  }
  if (action === "health-refresh") {
    await refreshHealth(true);
    return;
  }
  if (action === "health-group" || action === "health-filter") {
    if (action === "health-group") state.healthGroup = actionEl.dataset.value || "network";
    else state.healthStatus = actionEl.dataset.value || "all";
    render();
    return;
  }
  if (action === "export") {
    exportData();
    return;
  }
  if (action === "show-install") {
    state.modal = { kind: "install", siteId: actionEl.dataset.id || activeSite()?.id || state.tenancy?.sites?.[0]?.id };
    render();
    void loadAgentReleases();
    void loadTlsTrust();
    return;
  }
  if (action === "refresh-agent-releases") {
    await loadAgentReleases(true);
    return;
  }
  if (action === "toggle-agent-auto-update") {
    const agent = byId(actionEl.dataset.id, state.data.agents);
    if (!agent) return;
    const enabled = !agent.autoUpdate;
    actionEl.disabled = true;
    await saveAgentUpdatePolicy(agent.id, { autoUpdate: enabled, desiredVersion: null }, enabled ? "Automatic updates enabled. The agent will check shortly." : "Automatic updates turned off.");
    return;
  }
  if (action === "install-agent-release") {
    const agent = byId(actionEl.dataset.id, state.data.agents);
    const version = document.getElementById("agent-release-select")?.value;
    if (!agent || !state.agentReleases.some((release) => release.version === version)) return;
    actionEl.disabled = true;
    await saveAgentUpdatePolicy(agent.id, { autoUpdate: false, desiredVersion: version }, `Update to v${version} requested. The agent will check shortly.`);
    return;
  }
  if (action === "clear-agent-update") {
    const agent = byId(actionEl.dataset.id, state.data.agents);
    if (!agent) return;
    actionEl.disabled = true;
    await saveAgentUpdatePolicy(agent.id, { autoUpdate: false, desiredVersion: null }, "Pinned version cleared.");
    return;
  }
  if (action === "configure-agent") {
    actionEl.disabled = true;
    await openDiscoveryConfig(actionEl.dataset.id);
    actionEl.disabled = false;
    return;
  }
  if (action === "refresh-topology") {
    await Promise.all([loadAgentTopology(actionEl.dataset.id), loadAgentActivity(actionEl.dataset.id), loadAgentStatus()]);
    return;
  }
  if (action === "refresh-agent-activity") {
    await Promise.all([loadAgentActivity(actionEl.dataset.id), loadAgentTopology(actionEl.dataset.id), loadAgentStatus()]);
    return;
  }
  if (action === "jump-agent-activity") {
    document.getElementById("agent-activity")?.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  if (action === "filter-agent-activity") {
    state.activityFilter = actionEl.dataset.filter === "issues" ? "issues" : "all";
    state.activityExpanded = false;
    render();
    return;
  }
  if (action === "expand-agent-activity") {
    state.activityExpanded = !state.activityExpanded;
    render();
    return;
  }
  if (action === "filter-topology-interfaces") {
    state.topologyInterfaceFilter = ["all", "neighbors", "up", "down"].includes(actionEl.dataset.filter) ? actionEl.dataset.filter : "all";
    state.topologyExpanded.interfaces = false;
    const scroll = window.scrollY;
    render();
    window.scrollTo(0, scroll);
    document.querySelector(`.interface-filters [data-filter="${state.topologyInterfaceFilter}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (action === "clear-topology-interface-filters") {
    state.topologyInterfaceSearch = "";
    state.topologyInterfaceFilter = "all";
    state.topologyExpanded.interfaces = false;
    const scroll = window.scrollY;
    render();
    window.scrollTo(0, scroll);
    document.getElementById("topology-interface-search")?.focus({ preventScroll: true });
    return;
  }
  if (action === "toggle-topology-table") {
    const table = actionEl.dataset.table;
    if (Object.hasOwn(state.topologyExpanded, table)) {
      const scroll = window.scrollY;
      state.topologyExpanded[table] = !state.topologyExpanded[table];
      render();
      window.scrollTo(0, scroll);
      document.querySelector(`[data-action="toggle-topology-table"][data-table="${table}"]`)?.focus({ preventScroll: true });
    }
    return;
  }
  if (action === "add-network-scope" || action === "import-vlan-scope") {
    const list = document.getElementById("network-scope-list");
    if (!list || list.children.length >= 64) {
      configError("An agent can scan up to 64 network segments.");
      return;
    }
    const scope = action === "import-vlan-scope" ? actionEl.dataset.scope || "" : "";
    if (scope && [...list.querySelectorAll('input[name="discovery-network"]')].some((input) => input.value.trim() === scope)) {
      configError(`${scope} is already in this agent's scan scope.`);
      return;
    }
    const empty = [...list.querySelectorAll('input[name="discovery-network"]')].find((input) => !input.value.trim());
    if (scope && empty) empty.value = scope;
    else list.insertAdjacentHTML("beforeend", renderNetworkScopeRow(scope, list.children.length + 1));
    refreshNetworkScopeRows();
    configError("");
    if (!scope) list.lastElementChild?.querySelector("input")?.focus();
    return;
  }
  if (action === "remove-network-scope") {
    actionEl.closest(".network-scope-row")?.remove();
    refreshNetworkScopeRows();
    configError("");
    return;
  }
  if (action === "refresh-agent-status") {
    actionEl.disabled = true;
    await loadAgentStatus();
    return;
  }
  if (action === "add-snmp-profile") {
    const list = document.getElementById("snmp-profile-list");
    if (!list || list.children.length >= 4) {
      configError("An agent can try up to 4 automatic discovery profiles.");
      return;
    }
    const index = list.children.length + 1;
    list.insertAdjacentHTML("beforeend", renderSnmpProfile({ id: crypto.randomUUID(), name: `Credential profile ${index}`, version: "3", securityLevel: "authPriv", authProtocol: "SHA", collect: { system: true, interfaces: true, lldp: true, cdp: true, fdb: true } }, index));
    list.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    actionEl.querySelector("span").textContent = `${n(list.children.length)} / 4`;
    return;
  }
  if (action === "remove-snmp-profile") {
    actionEl.closest(".snmp-profile")?.remove();
    const count = document.querySelectorAll(".snmp-profile").length;
    const badge = document.querySelector('[data-action="add-snmp-profile"] span');
    if (badge) badge.textContent = `${n(count)} / 4`;
    configError("");
    return;
  }
  if (action === "move-snmp-profile-up" || action === "move-snmp-profile-down") {
    const card = actionEl.closest(".snmp-profile");
    if (action === "move-snmp-profile-up" && card?.previousElementSibling) card.parentElement.insertBefore(card, card.previousElementSibling);
    if (action === "move-snmp-profile-down" && card?.nextElementSibling) card.parentElement.insertBefore(card.nextElementSibling, card);
    return;
  }
  if (action === "add-snmp-target") {
    const list = document.getElementById("snmp-target-list");
    if (!list || list.children.length >= 32) {
      configError("An agent can poll up to 32 explicit switch targets.");
      return;
    }
    const index = list.children.length + 1;
    list.insertAdjacentHTML("beforeend", renderSnmpTarget({ id: crypto.randomUUID(), version: "3", securityLevel: "authPriv", collect: { system: true, interfaces: true, lldp: true, cdp: true, fdb: true } }, index));
    list.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    actionEl.querySelector("span").textContent = `${n(list.children.length)} / 32`;
    const summary = document.querySelector(".explicit-targets > summary > span:last-child");
    if (summary) summary.textContent = `${n(list.children.length)} configured`;
    return;
  }
  if (action === "remove-snmp-target") {
    actionEl.closest(".snmp-target")?.remove();
    const count = document.querySelectorAll(".snmp-target").length;
    const badge = document.querySelector('[data-action="add-snmp-target"] span');
    if (badge) badge.textContent = `${n(count)} / 32`;
    const summary = document.querySelector(".explicit-targets > summary > span:last-child");
    if (summary) summary.textContent = `${n(count)} configured`;
    configError("");
    return;
  }
  const match = action.match(
    /^(new|edit|delete)-(rack|device|cable|vlan|log)$/,
  );
  if (!match) return;
  const [, verb, kind] = match;
  const id = actionEl.dataset.id;
  if (verb === "delete") {
    await deleteRecord(kind, id);
    return;
  }
  if (verb === "new") {
    const prefill = {};
    if (kind === "device" && actionEl.dataset.rackId) {
      prefill.rackId = actionEl.dataset.rackId;
      prefill.rackUnit = Number(actionEl.dataset.rackUnit);
    }
    if (kind === "log") prefill.deviceId = id;
    state.modal = { kind, prefill };
    render();
    return;
  }
  state.modal = { kind, id };
  render();
});
document.addEventListener("dragstart", (event) => {
  const source = event.target.closest("[data-rack-draggable]");
  if (!source || state.page !== "racks") return;
  state.rackDraggingDeviceId = source.dataset.rackDraggable;
  event.dataTransfer?.setData("application/x-patchnest-device", state.rackDraggingDeviceId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  source.classList.add("dragging");
});
document.addEventListener("dragover", (event) => {
  const slot = event.target.closest("[data-rack-drop-unit]");
  if (!slot || !state.rackDraggingDeviceId) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  document.querySelectorAll(".rack-open-unit.drag-target").forEach((item) => item.classList.remove("drag-target"));
  slot.classList.add("drag-target");
});
document.addEventListener("dragleave", (event) => {
  event.target.closest("[data-rack-drop-unit]")?.classList.remove("drag-target");
});
document.addEventListener("drop", async (event) => {
  const slot = event.target.closest("[data-rack-drop-unit]");
  if (!slot || !state.rackDraggingDeviceId) return;
  event.preventDefault();
  const id = state.rackDraggingDeviceId;
  state.rackDraggingDeviceId = null;
  slot.classList.remove("drag-target");
  await placeDeviceInRack(id, slot.dataset.rackId, Number(slot.dataset.rackDropUnit));
});
document.addEventListener("dragend", () => {
  state.rackDraggingDeviceId = null;
  document.querySelectorAll(".rack-open-unit.drag-target, [data-rack-draggable].dragging")
    .forEach((item) => item.classList.remove("drag-target", "dragging"));
});
document.addEventListener("submit", async (event) => {
  if (event.target.id === "backup-profile-form") {
    event.preventDefault();
    const form = event.target;
    if (state.demo) { showAuthError("Profile changes need a connected Patchnest API.", "backup-form-error"); return; }
    const values = new FormData(form);
    const id = form.dataset.id;
    const body = { name: String(values.get("name") || "").trim(),
      username: String(values.get("username") || "").trim(),
      port: Number(values.get("port") || 22),
      authType: String(values.get("authType") || "password") };
    if (!id) body.siteId = String(values.get("siteId") || "");
    for (const name of body.authType === "privateKey" ? ["privateKey", "passphrase", "enablePassword"] : ["password", "enablePassword"]) {
      const secret = String(values.get(name) || "");
      if (secret) body[name] = secret;
    }
    if (!id && !(body.authType === "privateKey" ? body.privateKey : body.password)) {
      showAuthError("Enter the SSH password or private key before saving.", "backup-form-error");
      return;
    }
    authBusy(form, true);
    try {
      await api(id ? `/api/config-backups/profiles/${encodeURIComponent(id)}` : "/api/config-backups/profiles",
        { method: id ? "PATCH" : "POST", body: JSON.stringify(body) });
      const fromTarget = state.modal?.fromTarget;
      const fromBulk = state.modal?.fromBulk;
      state.modal = null;
      await loadBackups();
      if (fromTarget && state.backupData.selectedKey)
        state.modal = { kind: "backup-target", key: state.backupData.selectedKey };
      else if (fromBulk)
        state.modal = { kind: "backup-bulk-targets", agentId: fromBulk };
      render();
      notify(id ? "Access profile saved." : fromBulk ? "Access profile created. Select switches to protect." : "Access profile created. Now assign it to a switch.");
    } catch (err) { showAuthError(err.message, "backup-form-error"); }
    finally { authBusy(form, false); }
    return;
  }
  if (event.target.id === "backup-bulk-setup-form") {
    event.preventDefault();
    const form = event.target;
    if (state.demo) { showAuthError("Backup changes need a connected Patchnest API.", "backup-form-error"); return; }
    const values = new FormData(form);
    const agentId = String(values.get("agentId") || "");
    const profileId = String(values.get("profileId") || "");
    const selected = [...form.querySelectorAll(".backup-bulk-check:checked")];
    if (!selected.length || selected.length > 100) {
      showAuthError("Select 1 to 100 switches for this batch.", "backup-form-error"); return;
    }
    if (!profileId) { showAuthError("Choose an SSH access profile for this site.", "backup-form-error"); return; }
    const devices = backupDevices(state.backupData, state.data.agents);
    const targets = [];
    for (const checkbox of selected) {
      const device = devices.find((item) => item.key === checkbox.value && item.agentId === agentId && !item.target);
      const driver = checkbox.closest(".backup-bulk-row")?.querySelector(".backup-bulk-driver select")?.value;
      if (!device || !backupDrivers.some((item) => item.id === driver)) {
        showAuthError("Choose a supported switch OS for every selected switch.", "backup-form-error"); return;
      }
      targets.push({ ip: device.ip, driver });
    }
    authBusy(form, true);
    try {
      await api("/api/config-backups/targets/bulk", { method: "POST", body: JSON.stringify({
        agentId, profileId, intervalMinutes: Number(values.get("intervalMinutes") || 1440), targets,
      }) });
      state.modal = null;
      await loadBackups();
      notify(`${targets.length} ${targets.length === 1 ? "switch is" : "switches are"} set up. Review SSH fingerprints as the agent checks them.`);
    } catch (err) { showAuthError(err.message, "backup-form-error"); }
    finally { authBusy(form, false); }
    return;
  }
  if (event.target.id === "backup-key-review-form") {
    event.preventDefault();
    const form = event.target;
    if (state.demo) { showAuthError("Host-key approval needs a connected Patchnest API.", "backup-form-error"); return; }
    const selected = [...form.querySelectorAll(".backup-key-check:checked")];
    if (!selected.length || selected.length > 100) {
      showAuthError("Select 1 to 100 first-time SSH keys to approve.", "backup-form-error"); return;
    }
    const keys = selected.map((checkbox) => ({ targetId: checkbox.value,
      fingerprint: checkbox.dataset.fingerprint }));
    if (keys.some((item) => !item.targetId || !item.fingerprint)) {
      showAuthError("A fingerprint changed while this review was open. Refresh and inspect it again.", "backup-form-error"); return;
    }
    authBusy(form, true);
    try {
      await api("/api/config-backups/host-keys/approve", { method: "POST", body: JSON.stringify({ keys }) });
      state.modal = null;
      await loadBackups();
      notify(`${keys.length} SSH ${keys.length === 1 ? "key" : "keys"} approved. Configuration reads are queued.`);
    } catch (err) { showAuthError(err.message, "backup-form-error"); }
    finally { authBusy(form, false); }
    return;
  }
  if (event.target.id === "backup-target-form") {
    event.preventDefault();
    const form = event.target;
    if (state.demo) { showAuthError("Backup changes need a connected Patchnest API.", "backup-form-error"); return; }
    const values = new FormData(form);
    const id = form.dataset.id;
    const body = { agentId: String(values.get("agentId") || ""),
      driver: String(values.get("driver") || ""),
      profileId: String(values.get("profileId") || ""),
      enabled: values.get("enabled") === "on",
      intervalMinutes: Number(values.get("intervalMinutes") || 1440) };
    if (!id) body.ip = form.dataset.ip;
    authBusy(form, true);
    try {
      await api(id ? `/api/config-backups/targets/${encodeURIComponent(id)}` : "/api/config-backups/targets",
        { method: id ? "PATCH" : "POST", body: JSON.stringify(body) });
      state.backupData.selectedKey = `${body.agentId}:${form.dataset.ip}`;
      state.modal = null;
      await loadBackups();
      notify(id ? "Backup settings saved." : "Backup enabled. Check the SSH identity to continue.");
    } catch (err) { showAuthError(err.message, "backup-form-error"); }
    finally { authBusy(form, false); }
    return;
  }
  if (event.target.id === "account-profile-form") {
    event.preventDefault();
    const form = event.target;
    const values = new FormData(form);
    authBusy(form, true);
    try {
      const result = await api("/api/auth/profile", {
        method: "PATCH", tenantScoped: false,
        body: JSON.stringify({
          displayName: String(values.get("displayName") || "").trim(),
          email: String(values.get("email") || "").trim() || null,
        }),
      });
      state.authUser = result.user || state.authUser;
      await loadSecurity();
      notify("Your profile was saved.");
    } catch (err) {
      showAuthError(err.message, "profile-error");
    } finally {
      authBusy(form, false);
    }
    return;
  }
  if (event.target.id === "account-password-form") {
    event.preventDefault();
    const form = event.target;
    const values = new FormData(form);
    const currentPassword = String(values.get("currentPassword") || "");
    const newPassword = String(values.get("newPassword") || "");
    if (newPassword !== String(values.get("confirmPassword") || "")) {
      showAuthError("The new passwords do not match.", "password-error");
      return;
    }
    authBusy(form, true);
    try {
      await api("/api/auth/local/password", {
        method: "POST", tenantScoped: false,
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      form.reset();
      notify("Your password was updated.");
    } catch (err) {
      showAuthError(err.message, "password-error");
    } finally {
      authBusy(form, false);
    }
    return;
  }
  if (event.target.id === "tls-letsencrypt-form") {
    event.preventDefault();
    const form = event.target;
    const values = new FormData(form);
    authBusy(form, true);
    try {
      await api("/api/server/tls", {
        method: "PUT", tenantScoped: false,
        body: JSON.stringify({
          mode: "letsencrypt",
          domain: String(values.get("domain") || "").trim(),
          email: String(values.get("email") || "").trim(),
          termsAgreed: values.get("acceptTerms") === "on",
        }),
      });
      state.tlsModeChoice = null;
      await loadTlsSettings();
      await loadTlsTrust();
      notify("Certificate request started. Status will update here.");
    } catch (err) {
      showAuthError(err.message, "tls-error");
    } finally {
      authBusy(form, false);
    }
    return;
  }
  if (event.target.id === "tls-manual-form") {
    event.preventDefault();
    const form = event.target;
    const values = new FormData(form);
    authBusy(form, true);
    try {
      const certificateFile = form.elements.namedItem("certificateFile")?.files?.[0];
      const privateKeyFile = form.elements.namedItem("privateKeyFile")?.files?.[0];
      const certificatePem = String(certificateFile ? await certificateFile.text() : values.get("certificatePem") || "").trim();
      const privateKeyPem = String(privateKeyFile ? await privateKeyFile.text() : values.get("privateKeyPem") || "").trim();
      if (!certificatePem || !privateKeyPem) {
        showAuthError("Choose both PEM files, or paste the certificate chain and private key.", "tls-error");
        return;
      }
      await api("/api/server/tls", {
        method: "PUT", tenantScoped: false,
        body: JSON.stringify({ mode: "manual", certificatePem, privateKeyPem }),
      });
      state.tlsModeChoice = null;
      await loadTlsSettings();
      await loadTlsTrust();
      notify("Certificate saved. Patchnest is serving it now.");
    } catch (err) {
      showAuthError(err.message, "tls-error");
    } finally {
      authBusy(form, false);
    }
    return;
  }
  if (event.target.id === "site-form") {
    event.preventDefault();
    const form = event.target;
    const id = form.dataset.id;
    const values = Object.fromEntries(new FormData(form).entries());
    authBusy(form, true);
    try {
      if (state.demo) {
        if (id) Object.assign(state.tenancy.sites.find((site) => site.id === id), values);
        else state.tenancy.sites.push({ id: crypto.randomUUID(), ...values, agentCount: 0, deviceCount: 0 });
        state.modal = null;
        render();
        notify("Preview updated. Connect the API to save a site and receive its agent key.");
      } else {
        const result = await api(`/api/sites${id ? `/${encodeURIComponent(id)}` : ""}`, {
          method: id ? "PATCH" : "POST", body: JSON.stringify(values),
        });
        await loadAll(true);
        if (!id && result.enrollmentKey) {
          state.modal = { kind: "site-key", key: result.enrollmentKey, siteName: result.site?.name || values.name };
          render();
        } else {
          state.modal = null;
          render();
          notify("Site saved.");
        }
      }
    } catch (err) { notify(err.message, true); authBusy(form, false); }
    return;
  }
  if (event.target.id === "tenant-form") {
    event.preventDefault();
    const form = event.target;
    authBusy(form, true);
    try {
      const name = String(new FormData(form).get("name") || "").trim();
      const result = await api("/api/tenants", { method: "POST", tenantScoped: false, body: JSON.stringify({ name }) });
      const tenant = result.tenant || result;
      state.selectedTenantId = tenant.id;
      state.selectedSiteId = "all";
      localStorage.setItem("patchnest_tenant_id", tenant.id);
      state.modal = null;
      state.page = "sites";
      location.hash = "sites";
      await loadAll();
      if (result.enrollmentKey) {
        state.modal = { kind: "site-key", key: result.enrollmentKey, siteName: result.site?.name || "Default site" };
        render();
      } else notify(`${tenant.name || name} workspace created.`);
    } catch (err) { notify(err.message, true); authBusy(form, false); }
    return;
  }
  if (event.target.id === "invite-form") {
    event.preventDefault();
    const form = event.target;
    authBusy(form, true);
    try {
      const role = String(new FormData(form).get("role") || "member");
      const result = await api(`/api/tenants/${encodeURIComponent(state.selectedTenantId)}/invites`, {
        method: "POST", body: JSON.stringify({ role }),
      });
      state.modal = { kind: "invite-code", code: result.code, expiresAt: result.expiresAt };
      render();
    } catch (err) { notify(err.message, true); authBusy(form, false); }
    return;
  }
  if (event.target.id === "join-tenant-form") {
    event.preventDefault();
    const form = event.target;
    authBusy(form, true);
    try {
      const code = String(new FormData(form).get("code") || "").trim();
      const result = await api("/api/auth/invites/accept", {
        method: "POST", tenantScoped: false, body: JSON.stringify({ code }),
      });
      state.selectedTenantId = result.tenant?.id || result.tenantId || null;
      state.selectedSiteId = "all";
      if (state.selectedTenantId) localStorage.setItem("patchnest_tenant_id", state.selectedTenantId);
      state.modal = null;
      await loadAll();
      notify("Welcome to your new workspace.");
    } catch (err) { notify(err.message, true); authBusy(form, false); }
    return;
  }
  if (event.target.id === "discovery-config-form") {
    event.preventDefault();
    await submitDiscoveryConfig(event.target);
    return;
  }
  if (event.target.id === "record-form") {
    event.preventDefault();
    await submitRecord(event.target);
    return;
  }
  if (event.target.id === "device-name-form") {
    event.preventDefault();
    await submitDeviceName(event.target);
    return;
  }
  if (event.target.id === "auth-join-form") {
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    const password = String(data.get("password") || "");
    if (password !== String(data.get("confirm") || "")) {
      showAuthError("Passwords do not match.");
      return;
    }
    authBusy(form, true);
    try {
      const result = await api("/api/auth/local/join", {
        method: "POST", tenantScoped: false,
        body: JSON.stringify({
          code: String(data.get("code") || "").trim(),
          username: String(data.get("username") || "").trim(),
          password,
        }),
      });
      state.selectedTenantId = result.tenantId || result.tenant?.id || null;
      if (state.selectedTenantId) localStorage.setItem("patchnest_tenant_id", state.selectedTenantId);
      state.selectedSiteId = "all";
      await signedIn();
    } catch (err) { showAuthError(err.message); }
    finally { authBusy(form, false); }
    return;
  }
  if (event.target.id === "auth-setup-form") {
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    const password = String(data.get("password") || "");
    if (password !== String(data.get("confirm") || "")) {
      showAuthError("Passwords do not match.");
      return;
    }
    authBusy(form, true);
    try {
      await api("/api/auth/local/setup", {
        method: "POST",
        headers: state.authOptions?.setupTokenRequired ? { Authorization: `Bearer ${String(data.get("token") || "")}` } : {},
        body: JSON.stringify({ username: String(data.get("username") || "").trim(), password }),
      });
      sessionStorage.removeItem("patchnest_admin_token");
      await signedIn();
    } catch (err) {
      showAuthError(err.message);
    } finally {
      authBusy(form, false);
    }
    return;
  }
  if (event.target.id === "auth-login-form") {
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    authBusy(form, true);
    try {
      const result = await api(state.authMethod === "ldap" ? "/api/auth/ldap/login" : "/api/auth/local/login", {
        method: "POST",
        body: JSON.stringify({ username: String(data.get("username") || "").trim(), password: String(data.get("password") || "") }),
      });
      if (result?.passkeyRequired) {
        state.passkeyStep = { optionsJSON: result.optionsJSON, mfaAvailable: Boolean(result.mfaAvailable) };
        state.authView = "passkey";
        render();
        // The Sign in click usually still counts as a user gesture here. If the browser refuses, the button retries.
        await confirmPasskeyStep();
      } else if (result?.mfaRequired) {
        state.authView = "mfa";
        render();
      } else {
        await signedIn();
      }
    } catch (err) {
      showAuthError(err.message);
    } finally {
      authBusy(form, false);
    }
    return;
  }
  if (event.target.id === "auth-mfa-form") {
    event.preventDefault();
    const form = event.target;
    authBusy(form, true);
    try {
      await api("/api/auth/local/mfa", { method: "POST", body: JSON.stringify({ code: String(new FormData(form).get("code") || "").trim() }) });
      await signedIn();
    } catch (err) {
      showAuthError(err.message);
    } finally {
      authBusy(form, false);
    }
    return;
  }
  if (event.target.id === "auth-totp-form") {
    event.preventDefault();
    const form = event.target;
    authBusy(form, true);
    try {
      const result = await api("/api/auth/local/totp/confirm", {
        method: "POST", body: JSON.stringify({ code: String(new FormData(form).get("code") || "").trim() }),
      });
      state.authUser = { ...state.authUser, mfaEnabled: true };
      state.modal = { kind: "recovery-codes", codes: result.recoveryCodes || [] };
      render();
    } catch (err) {
      showAuthError(err.message, "security-error");
    } finally {
      authBusy(form, false);
    }
    return;
  }
  if (event.target.id === "auth-passkey-form") {
    event.preventDefault();
    await registerPasskey(event.target);
    return;
  }
});
document.addEventListener("input", (event) => {
  if (event.target.id === "backup-bulk-search") {
    const query = event.target.value.trim().toLowerCase();
    for (const row of document.querySelectorAll(".backup-bulk-row"))
      row.hidden = Boolean(query && !row.dataset.search.includes(query));
    return;
  }
  if (event.target.id === "backup-search") {
    const cursor = event.target.selectionStart;
    const scroll = window.scrollY;
    state.backupData.search = event.target.value;
    render();
    window.scrollTo(0, scroll);
    const input = document.getElementById("backup-search");
    input?.focus({ preventScroll: true });
    input?.setSelectionRange(cursor, cursor);
    return;
  }
  if (event.target.id === "topology-interface-search") {
    const cursor = event.target.selectionStart;
    const scroll = window.scrollY;
    state.topologyInterfaceSearch = event.target.value;
    state.topologyExpanded.interfaces = false;
    render();
    window.scrollTo(0, scroll);
    const input = document.getElementById("topology-interface-search");
    input?.focus({ preventScroll: true });
    input?.setSelectionRange(cursor, cursor);
    return;
  }
  if (event.target.id === "cable-map-search") {
    state.cableMapSearch = event.target.value;
    const matches = filterCableLinks(state.data.cables.filter((cable) => cable.fromDeviceId && cable.toDeviceId),
      state.data.devices, state.cableMapSearch);
    if (matches.length && !matches.some((cable) => String(cable.id) === String(state.selectedCableId)))
      state.selectedCableId = matches[0].id;
    renderCableKeepingScroll();
    document.querySelector(".cable-map-links")?.scrollTo(0, 0);
    return;
  }
  if (event.target.matches('#device-name-form [name="nameOverride"]')) {
    const clear = document.querySelector('.device-name-clear');
    if (clear) clear.disabled = !event.target.value.trim();
  }
  if (event.target.id === "device-search") {
    const cursor = event.target.selectionStart;
    state.search = event.target.value;
    render();
    const el = document.getElementById("device-search");
    el?.focus();
    el?.setSelectionRange(cursor, cursor);
  }
});
document.addEventListener("change", async (event) => {
  if (event.target.id === "backup-target-driver") {
    for (const hint of document.querySelectorAll("[data-backup-driver-help]")) {
      hint.hidden = event.target.value !== hint.dataset.backupDriverHelp;
    }
    return;
  }
  if (event.target.id === "backup-bulk-agent") {
    if (state.modal?.kind === "backup-bulk-targets") {
      state.modal.agentId = event.target.value;
      state.modal.profileId = null;
      render();
    }
    return;
  }
  if (event.target.matches('#backup-bulk-setup-form [name="profileId"]')) {
    if (state.modal?.kind === "backup-bulk-targets") state.modal.profileId = event.target.value;
    updateBackupBatchSelection("switches");
    return;
  }
  if (event.target.matches(".backup-bulk-driver select")) {
    const checkbox = event.target.closest(".backup-bulk-row")?.querySelector(".backup-bulk-check");
    if (checkbox && event.target.value && !checkbox.checked &&
      document.querySelectorAll(".backup-bulk-check:checked").length < 100) checkbox.checked = true;
    updateBackupBatchSelection("switches");
    return;
  }
  if (event.target.matches(".backup-bulk-check, .backup-key-check")) {
    const isKeys = event.target.matches(".backup-key-check");
    const selector = isKeys ? ".backup-key-check:checked" : ".backup-bulk-check:checked";
    if (document.querySelectorAll(selector).length > 100) {
      event.target.checked = false;
      showAuthError("Select at most 100 items per batch.", "backup-form-error");
    }
    updateBackupBatchSelection(isKeys ? "keys" : "switches");
    return;
  }
  if (event.target.id === "backup-profile-auth") {
    const key = event.target.value === "privateKey";
    document.querySelectorAll(".backup-auth-key").forEach((field) => { field.hidden = !key; });
    document.querySelectorAll(".backup-auth-password").forEach((field) => { field.hidden = key; });
    return;
  }
  if (["topology-filter-type", "topology-filter-subnet", "topology-filter-vlan"].includes(event.target.id)) {
    const field = event.target.id.slice("topology-filter-".length);
    state.topologyFilters[field] = event.target.value;
    state.topologyCableId = null;
    state.topologyDeviceId = null;
    renderTopologyKeepingScroll();
    if (state.topologyZoomAuto) fitTopology(true);
    document.getElementById(event.target.id)?.focus({ preventScroll: true });
    return;
  }
  if (event.target.id === "web-managed-scope") {
    const managed = event.target.checked;
    const settings = document.getElementById("web-scope-settings");
    if (settings) {
      settings.hidden = !managed;
      settings.querySelectorAll("input").forEach((input) => { input.disabled = !managed; });
    }
    const mode = document.querySelector(".network-scope-mode");
    if (mode) mode.innerHTML = managed
      ? "<strong>Managed from Patchnest</strong><span>The running service checks for changes at its configured interval (normally 2 minutes). An active scan finishes first; no reinstall is needed.</span>"
      : "<strong>Using installed scan scope</strong><span>Turn on web management to add or change segments without reinstalling the agent.</span>";
    configError("");
    return;
  }
  if (event.target.id === "snmp-auto-discover" && event.target.checked) {
    const enabled = document.getElementById("snmp-enabled");
    if (enabled) enabled.checked = true;
    return;
  }
  if (event.target.id === "snmp-enabled" && !event.target.checked) {
    const auto = document.getElementById("snmp-auto-discover");
    if (auto) auto.checked = false;
    return;
  }
  if (event.target.id === "tenant-select") {
    state.selectedTenantId = event.target.value;
    localStorage.setItem("patchnest_tenant_id", state.selectedTenantId);
    state.selectedSiteId = "all";
    state.selectedRackId = null;
    state.selectedCableId = null;
    state.cableMapSearch = "";
    state.rackPlacingDeviceId = null;
    state.selectedDeviceId = null;
    state.selectedAgentId = null;
    state.topologyInterfaceSearch = "";
    state.topologyInterfaceFilter = "all";
    state.agentTopologies = {};
    state.observedTopology = null;
    state.selectedObservedSwitchIp = null;
    state.observedPage = 0;
    state.topologyLayouts = {};
    state.topologyFilters = { type: "all", subnet: "all", vlan: "all" };
    state.topologyCableId = null;
    state.topologyDeviceId = null;
    state.topologySaveState = "";
    state.backupData = emptyBackupData();
    await loadAll();
    return;
  }
  if (event.target.id === "topology-show-unconnected") {
    state.topologyShowUnconnected = event.target.checked;
    renderTopologyKeepingScroll();
    document.getElementById("topology-show-unconnected")?.focus({ preventScroll: true });
    return;
  }
  if (event.target.id === "site-filter" || event.target.id === "mobile-site-filter") {
    state.selectedSiteId = event.target.value;
    if (state.selectedTenantId) localStorage.setItem(`patchnest_site_${state.selectedTenantId}`, state.selectedSiteId);
    state.selectedRackId = null;
    state.selectedCableId = null;
    state.cableMapSearch = "";
    state.rackPlacingDeviceId = null;
    state.selectedDeviceId = null;
    state.selectedAgentId = null;
    state.topologyInterfaceSearch = "";
    state.topologyInterfaceFilter = "all";
    state.agentTopologies = {};
    state.observedTopology = null;
    state.selectedObservedSwitchIp = null;
    state.observedPage = 0;
    state.topologyCableId = null;
    state.topologyFilters = { type: "all", subnet: "all", vlan: "all" };
    state.topologyDeviceId = null;
    state.topologySaveState = "";
    state.backupData = emptyBackupData();
    await loadAll();
    return;
  }
  if (event.target.id === "install-site-select") {
    state.modal.siteId = event.target.value;
    render();
    return;
  }
  if (event.target.matches('#record-form [name="siteId"]')) {
    const siteId = event.target.value;
    const rackSelect = document.querySelector('#record-form [name="rackId"]');
    if (rackSelect) rackSelect.replaceChildren(new Option("Unassigned", ""), ...state.data.racks
      .filter((item) => !item.siteId || item.siteId === siteId)
      .map((item) => new Option(item.name, item.id)));
    return;
  }
  if (event.target.matches('#record-form [name="fromDeviceId"]')) {
    const device = byId(event.target.value, state.data.devices);
    const toSelect = document.querySelector('#record-form [name="toDeviceId"]');
    if (toSelect) toSelect.replaceChildren(new Option("Choose a device", ""), ...state.data.devices
      .filter((item) => !device?.siteId || item.siteId === device.siteId)
      .map((item) => new Option(`${deviceName(item)} · ${siteName(item.siteId)}`, item.id)));
    return;
  }
  if (event.target.matches('.snmp-target [name="version"], .snmp-target [name="securityLevel"], .snmp-profile [name="version"], .snmp-profile [name="securityLevel"]')) {
    updateSnmpCard(event.target.closest(".snmp-target, .snmp-profile"));
    return;
  }
  if (event.target.id === "device-filter") {
    state.filter = event.target.value;
    render();
  }
});
document.addEventListener("pointerdown", (event) => {
  if (state.page !== "topology" || !topologyView || state.modal) return;
  if (event.button === 0 && event.target.closest?.("[data-topology-device]")) {
    beginTopologyDrag(event, topologyView, { onDrop: () => queueTopologySave() });
    return;
  }
  if (event.target.closest?.(".topology-scroll")) beginTopologyPan(event, topologyView);
});
document.addEventListener("wheel", handleTopologyWheel, { passive: false });
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && state.topologyFullscreen) setTopologyFullscreen(false);
});
const topologyArrows = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.modal) {
    if (state.modal.kind === "recovery-codes") return;
    state.modal = null;
    render();
    return;
  }
  if (state.accountMenuOpen) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeAccountMenu({ restoreFocus: true });
      return;
    }
    const menu = event.target.closest?.(".account-menu");
    if (menu && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      if (items.length) {
        event.preventDefault();
        const current = items.indexOf(event.target.closest('[role="menuitem"]'));
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : event.key === "ArrowDown" ? (current + 1) % items.length : (current - 1 + items.length) % items.length;
        items[next].focus();
        return;
      }
    }
  }
  if (event.key === "Escape" && state.topologyFullscreen) {
    setTopologyFullscreen(false);
    return;
  }
  const node = event.target.closest?.("[data-topology-device]");
  if (node && topologyView && topologyArrows[event.key] && !event.altKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    const id = node.dataset.topologyDevice;
    const current = topologyView.positions.get(id);
    if (!current) return;
    const [dx, dy] = topologyArrows[event.key];
    const step = event.shiftKey ? 48 : 8;
    moveTopologyNode(node, topologyView, id, { x: current.x + dx * step, y: current.y + dy * step });
    queueTopologySave(500);
  }
});
const healthTipTarget = (event) => event.target.closest?.("[data-heat-tile]");
document.addEventListener("pointerover", (event) => {
  const tile = healthTipTarget(event);
  if (tile) showHealthTip(tile);
});
document.addEventListener("pointerout", (event) => {
  if (healthTipTarget(event) && !event.relatedTarget?.closest?.("[data-heat-tile]")) hideHealthTip();
});
document.addEventListener("focusin", (event) => {
  const tile = healthTipTarget(event);
  if (tile) showHealthTip(tile);
  else hideHealthTip();
});
document.addEventListener("focusout", (event) => {
  if (healthTipTarget(event)) hideHealthTip();
});
window.addEventListener("scroll", hideHealthTip, { passive: true, capture: true });
setInterval(() => { void refreshBackupStatuses(); }, 3000);
document.addEventListener("visibilitychange", () => { void refreshBackupStatuses({ force: true }); });
setInterval(() => {
  if (state.page !== "health" || state.demo || state.loading || state.needsAuth || state.modal || state.mobileOpen) return;
  if (document.visibilityState !== "visible") return;
  void refreshHealth();
}, 60000);
const initialPage = location.hash.replace("#", "");
if ([...navPrimary.map((x) => x[0]), "settings"].includes(initialPage))
  state.page = initialPage;
loadAll();
