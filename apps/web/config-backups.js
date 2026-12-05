export const backupDrivers = [
  { id: "cisco_ios", label: "Cisco IOS / IOS XE", command: "show running-config", minVersion: "0.6.0" },
  { id: "aruba_aoss", label: "Aruba AOS-S", command: "show running-config", minVersion: "0.6.0" },
  { id: "aruba_aoscx", label: "Aruba AOS-CX", command: "show running-config", minVersion: "0.6.1" },
  { id: "hpe_comware7", label: "HPE Comware 7", command: "display current-configuration", minVersion: "0.6.4" },
];

export function suggestBackupDriver(device) {
  const platform = [device.vendor, device.make, device.model, device.systemDescription]
    .filter(Boolean).join(" ").toLowerCase();
  const comwareVersion = platform.match(/\bcomware(?:\s+(?:platform\s+)?software,?\s+(?:software\s+)?version)?\s+v?(\d+)\b/);
  if (comwareVersion) return comwareVersion[1] === "7" ? "hpe_comware7" : "";
  if (/\bjg933a\b|\bs?5130\b[^\n]*?\bei\b/.test(platform)) return "hpe_comware7";
  if (/\bcomware\b/.test(platform)) return "";
  const identity = [device.vendor, device.make, device.model, device.systemDescription, device.systemName]
    .filter(Boolean).join(" ").toLowerCase();
  if (/(?:arubaos|aos)[-.\s]?cx|\baruba\s+cx|\bcx[-\s]?\d{4,5}\b/.test(identity) ||
    (/aruba|hewlett.packard|\bhpe\b/.test(identity) &&
      /\b(?:4100|5420|6000|6100|6200|6300|6400|8100|8320|8360|8400|9300|10000)[a-z]?\b/.test(identity))) return "aruba_aoscx";
  if (/aos.s|procurve/.test(identity) ||
    (/aruba|hewlett.packard|\bhpe\b/.test(identity) && /\b(25\d\d|29\d\d|38\d\d|54\d\d|55\d\d)[a-z]?\b/.test(identity))) return "aruba_aoss";
  if (!/nexus|nx.os/.test(identity) && /catalyst|ios.xe|ios software/.test(identity)) return "cisco_ios";
  return "";
}

export function backupDevices(backup, agents) {
  const all = new Map();
  for (const device of backup.switches || []) {
    if (!device.agentId || !device.ip) continue;
    const key = `${device.agentId}:${device.ip}`;
    all.set(key, { ...device, key, agentId: device.agentId, ip: device.ip,
      siteId: device.siteId || agents.find((agent) => agent.id === device.agentId)?.siteId || "",
      target: null });
  }
  for (const target of backup.targets || []) {
    const key = target.agentId ? `${target.agentId}:${target.ip}` : `unassigned:${target.id}`;
    let previous = all.get(key);
    if (!previous && !target.agentId) {
      // A replacement agent may already have rediscovered this switch. Keep
      // the saved target as the row's identity so its history stays together.
      const observed = [...all.values()].find((device) => device.ip === target.ip &&
        device.siteId === target.siteId && !device.target);
      if (observed) {
        previous = observed;
        all.delete(observed.key);
      }
    }
    previous ||= { key, agentId: target.agentId, ip: target.ip,
      siteId: target.siteId || agents.find((agent) => agent.id === target.agentId)?.siteId || "" };
    all.set(key, { ...previous, key, agentId: target.agentId, target });
  }
  return [...all.values()].sort((left, right) => {
    const name = (device) => device.displayName || device.systemName || device.hostname || device.ip;
    return String(name(left)).localeCompare(String(name(right)), undefined, { numeric: true });
  });
}

export function backupBulkCandidates(backup, agents, agentId) {
  return backupDevices(backup, agents).filter((device) => !device.target && device.agentId === agentId);
}

export function backupKeyReview(backup, agents, siteId = "all") {
  const devices = backupDevices(backup, agents).filter((device) =>
    siteId === "all" || device.siteId === siteId);
  const pending = devices.filter((device) => device.target?.agentId &&
    device.target.status === "pending_host_key" &&
    device.target.candidateHostKeySha256 &&
    device.target.candidateHostKeySha256 !== device.target.hostKeySha256);
  const waiting = devices.filter((device) => device.target?.enabled && device.target.agentId &&
    !device.target.hostKeySha256 && !device.target.candidateHostKeySha256 &&
    !device.target.lastErrorCode).length;
  const failed = devices.filter((device) => device.target?.enabled && device.target.agentId &&
    !device.target.hostKeySha256 && device.target.lastErrorCode &&
    !device.target.candidateHostKeySha256).length;
  return {
    firstSeen: pending.filter((device) => !device.target.hostKeySha256 &&
      device.target.lastErrorCode === "host_key_untrusted"),
    changed: pending.filter((device) => device.target.hostKeySha256 ||
      device.target.lastErrorCode !== "host_key_untrusted"),
    waiting,
    failed,
  };
}

function nameOf(device) { return device.displayName || device.systemName || device.hostname || device.ip || "Switch"; }
function driverSpec(driver) { return backupDrivers.find((item) => item.id === driver); }
function driverName(driver) { return driverSpec(driver)?.label || "Unsupported switch OS"; }
function unsupportedHint(device) {
  const identity = [device.vendor, device.make, device.model, device.systemDescription].filter(Boolean).join(" ").toLowerCase();
  if (/junos|juniper/.test(identity)) return "Juniper Junos does not have a tested backup adapter yet.";
  if (/nexus|nx.os/.test(identity)) return "Cisco Nexus / NX-OS does not have a tested backup adapter yet.";
  if (/\bcomware\b/.test(identity)) return "Confirm the firmware before choosing HPE Comware 7. Other Comware versions are not supported.";
  return "Platform not identified. Backups support Cisco IOS/IOS XE, Aruba AOS-S, Aruba AOS-CX, and HPE Comware 7.";
}

function backupRunning(target) {
  return target?.status === "running" || target?.status === "leased";
}

export function backupInProgress(target) {
  return target?.status === "queued" || backupRunning(target);
}

function badge(device) {
  const target = device.target;
  if (!target) return { label: "Not configured", tone: "quiet" };
  if (!target.agentId) return { label: "Agent missing", tone: "amber" };
  if (!target.enabled) return { label: "Paused", tone: "quiet" };
  if (!backupDrivers.some((item) => item.id === target.driver)) return { label: "Unsupported", tone: "amber" };
  if (target.candidateHostKeySha256 && target.candidateHostKeySha256 !== target.hostKeySha256) return { label: "Verify host key", tone: "amber" };
  if (target.status === "pending_host_key") return { label: "Verify host key", tone: "amber" };
  if (["failed", "error"].includes(target.status)) return { label: "Needs attention", tone: "red" };
  if (target.status === "queued") return { label: "Queued", tone: "blue" };
  if (backupRunning(target)) return target.hostKeySha256 ? { label: "Collecting", tone: "blue", collecting: true }
    : { label: "Checking SSH key", tone: "blue" };
  if (target.lastSuccessAt) return { label: "Backed up", tone: "green" };
  return { label: "Awaiting backup", tone: "blue" };
}
function statusTag(device, esc, announce = false) {
  const value = badge(device);
  const motionClass = value.collecting ? " backup-status--collecting" : "";
  return `<span class="backup-status backup-status--${value.tone}${motionClass}"${announce ? ' role="status"' : ""}><i aria-hidden="true"></i>${esc(value.label)}</span>`;
}
function place(siteId, sites) { return sites.find((site) => site.id === siteId)?.name || "Site"; }
function agentAtLeast(agent, required) {
  const match = String(agent?.version || "").replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const actual = match.slice(1).map(Number);
  const minimum = required.split(".").map(Number);
  return actual[0] > minimum[0] || actual[0] === minimum[0] &&
    (actual[1] > minimum[1] || actual[1] === minimum[1] && actual[2] >= minimum[2]);
}
function failureStage(code) {
  if (["auth_failed", "ssh_auth_failed"].includes(code)) return "SSH sign-in";
  if (["login_prompt_timeout", "login_confirmation_required"].includes(code)) return "switch CLI login";
  if (["privilege_required", "insufficient_privilege", "privilege_prompt_timeout"].includes(code)) return "CLI privileges";
  if (["command_failed", "command_rejected", "config_confirmation_required", "config_header_missing"].includes(code)) return "running-config command";
  if (code === "paging_prompt_timeout") return "paging setup";
  if (["pager_stalled", "config_prompt_timeout", "prompt_timeout", "connection_closed", "incomplete_output", "invalid_output", "output_too_large"].includes(code)) return "configuration read";
  if (["connection_failed", "ssh_connect_failed"].includes(code)) return "SSH connection";
  if (code === "timeout") return "backup completion";
  if (["scope_denied", "out_of_scope", "policy_unavailable"].includes(code)) return "agent network scope";
  return "backup capture";
}
function compactTime(value, dateAgo) { return value ? dateAgo(value) : "Never"; }
function rowCount(content) { return content ? content.split("\n").length : 0; }
function renderLines(content, esc, mode) {
  const lines = String(content || "").split("\n");
  const shown = lines.slice(0, 350);
  const preview = shown.map((line, index) => {
    const tone = mode === "diff" ? line.startsWith("+") && !line.startsWith("+++") ? "add"
      : line.startsWith("-") && !line.startsWith("---") ? "remove" : line.startsWith("@@") ? "hunk" : "" : "";
    return `<div class="backup-code-line ${tone}"><span aria-hidden="true">${index + 1}</span><code>${esc(line || " ")}</code></div>`;
  }).join("");
  return `${preview}${lines.length > shown.length ? `<div class="backup-code-more">Showing ${shown.length} of ${lines.length} lines. Download the original to inspect the full backup.</div>` : ""}`;
}

export function renderConfigBackups({ backup, agents, sites, siteId, esc, svg, dateAgo, pageHeader }) {
  if (backup.forbidden) return `${pageHeader("Configuration history", "Switch backups", "Capture and compare the configurations that keep your network running.")}<section class="panel backup-access"><span>${svg("lock", 27)}</span><div><h2>Owner access required</h2><p>Running configurations can contain secrets. Ask a workspace owner for access to manage backup credentials and inspect configuration history.</p></div></section>`;
  const all = backupDevices(backup, agents).filter((device) => siteId === "all" || device.siteId === siteId);
  const query = (backup.search || "").trim().toLowerCase();
  const filtered = all.filter((device) => {
    const status = badge(device);
    const selectedInProgress = device.key === backup.selectedKey && backupInProgress(device.target);
    if (backup.filter === "attention" && status.tone !== "red" && status.tone !== "amber" && !selectedInProgress) return false;
    if (backup.filter === "protected" && status.label !== "Backed up" &&
        !(device.target?.lastSuccessAt && backupInProgress(device.target))) return false;
    if (backup.filter === "unconfigured" && device.target) return false;
    return !query || [nameOf(device), device.ip, device.vendor, device.model, place(device.siteId, sites)]
      .some((value) => String(value || "").toLowerCase().includes(query));
  });
  const selected = filtered.find((device) => device.key === backup.selectedKey) || filtered[0];
  const enabled = all.filter((device) => device.target?.enabled);
  const protectedCount = enabled.filter((device) => device.target.lastSuccessAt).length;
  const attention = all.filter((device) => ["red", "amber"].includes(badge(device).tone)).length;
  const changed = enabled.filter((device) => device.target.lastChangedAt && Date.now() - new Date(device.target.lastChangedAt).getTime() < 7 * 86400000).length;
  const profileCount = (backup.profiles || []).filter((profile) => siteId === "all" || profile.siteId === siteId).length;
  const unconfiguredCount = all.filter((device) => !device.target).length;
  const keyReview = backupKeyReview(backup, agents, siteId);
  const reviewCount = keyReview.firstSeen.length + keyReview.changed.length;
  const tab = backup.tab || "devices";
  const tabs = `<div class="backup-tabs" role="tablist" aria-label="Switch backup views"><button type="button" role="tab" aria-selected="${tab === "devices"}" class="${tab === "devices" ? "active" : ""}" data-action="backup-tab" data-tab="devices">${svg("switch", 17)}Devices <span>${all.length}</span></button><button type="button" role="tab" aria-selected="${tab === "profiles"}" class="${tab === "profiles" ? "active" : ""}" data-action="backup-tab" data-tab="profiles">${svg("lock", 17)}Access profiles <span>${profileCount}</span></button></div>`;
  const stage = !selected?.target ? 1 : selected.target.lastSuccessAt ? 4 : 3;
  const flow = tab === "devices" ? `<div class="backup-flow" aria-label="Backup setup steps">${[
    ["Select a switch", "switch"], ["Assign access", "lock"], ["Verify SSH key", "check"], ["Review history", "backup"],
  ].map(([label, icon], index) => `<div class="${stage >= index + 1 ? "reached" : ""} ${stage === index + 1 ? "current" : ""}"><span>${svg(icon, 15)}</span><small>${index + 1}. ${label}</small></div>`).join("")}</div>` : "";
  return `<div class="backup-page">${pageHeader("Configuration history", "Switch backups", "Capture the running configuration, see what changed, and know when a switch needs attention.", `<button class="btn quiet" data-action="backup-refresh">${svg("activity", 16)}Refresh</button>${tab === "profiles" ? `<button class="btn primary" data-action="backup-add-profile">${svg("plus", 16)}New profile</button>` : unconfiguredCount ? `<button class="btn primary" data-action="backup-bulk-open">${svg("plus", 16)}Set up multiple</button>` : ""}`)}
    <section class="backup-hero"><div class="backup-hero-copy"><span class="backup-hero-chip">${svg("lock", 14)} SITE-LOCAL COLLECTION</span><h2>Every change<br><em>has a history.</em></h2><p>Your agent reads approved switches over SSH. Patchnest keeps encrypted versions and a clear record of every capture.</p></div><div class="backup-hero-art" aria-hidden="true"><span class="backup-hero-device">${svg("switch", 33)}<i></i><i></i><i></i></span><span class="backup-hero-line"></span><span class="backup-hero-pages"><b></b><b></b><b></b></span><span class="backup-hero-seal">${svg("check", 20)}</span></div></section>
    <div class="backup-metrics"><div><span>${svg("check", 18)}</span><strong>${protectedCount}<small> / ${enabled.length}</small></strong><p>with backups</p></div><div><span>${svg("activity", 18)}</span><strong>${changed}</strong><p>changed this week</p></div><div><span>${svg("info", 18)}</span><strong>${attention}</strong><p>need attention</p></div><div><span>${svg("lock", 18)}</span><strong>${profileCount}</strong><p>access profiles</p></div></div>
    ${tabs}${flow}${tab === "devices" && (reviewCount || keyReview.waiting || keyReview.failed) ? `<section class="backup-key-progress" aria-label="SSH identity progress"><span class="backup-key-progress-icon">${svg("lock", 19)}</span><div><strong>${reviewCount ? `${reviewCount} SSH ${reviewCount === 1 ? "identity" : "identities"} ready for review` : "SSH identity checks are in progress"}</strong><p>${keyReview.firstSeen.length} first-time ${keyReview.firstSeen.length === 1 ? "key" : "keys"} · ${keyReview.changed.length} changed · ${keyReview.waiting} awaiting check${keyReview.failed ? ` · ${keyReview.failed} failed` : ""}. Fingerprints arrive as site agents check switches.</p></div>${reviewCount ? `<button class="btn small primary" data-action="backup-review-keys">Review fingerprints</button>` : ""}<button class="btn small quiet" data-action="backup-refresh">${svg("activity", 15)}Refresh</button></section>` : ""}${backup.error ? `<div class="backup-notice backup-notice--error" role="alert">${svg("info", 18)}${esc(backup.error)}<button data-action="backup-refresh">Retry</button></div>` : ""}
    ${tab === "profiles" ? renderProfiles({ backup, sites, siteId, esc, svg }) : renderDevices({ backup, all, filtered, selected, agents, sites, esc, svg, dateAgo })}</div>`;
}

function renderProfiles({ backup, sites, siteId, esc, svg }) {
  const profiles = (backup.profiles || []).filter((profile) => siteId === "all" || profile.siteId === siteId);
  const targets = backup.targets || [];
  if (!profiles.length) return `<section class="panel backup-onboard"><span class="backup-onboard-icon">${svg("lock", 27)}</span><p class="eyebrow">FIRST STEP</p><h2>Create an SSH access profile</h2><p>Store a switch account once, then assign it only to the devices it should reach. Passwords and keys stay hidden after saving.</p><button class="btn primary" data-action="backup-add-profile">${svg("plus", 16)}Add access profile</button></section>`;
  return `<div class="backup-profile-intro"><div><p class="eyebrow">REUSABLE ACCESS</p><h2>Profiles stay within their site.</h2><p>Assign a profile to selected switches. Patchnest verifies each device's SSH identity before the agent sends credentials.</p></div><span>${svg("lock", 19)} Secrets hidden after save</span></div><div class="backup-profile-grid">${profiles.map((profile) => {
    const assigned = targets.filter((target) => target.profileId === profile.id).length;
    return `<section class="panel backup-profile-card"><div class="backup-profile-head"><span>${svg("lock", 20)}</span><small>${esc(place(profile.siteId, sites))}</small></div><h3>${esc(profile.name)}</h3><p>${esc(profile.username)} <i>·</i> SSH ${esc(profile.port || 22)}</p><div class="backup-profile-meta"><span>${profile.authType === "privateKey" ? "Private key" : "Password"}</span><span>${assigned} ${assigned === 1 ? "device" : "devices"}</span></div><div class="backup-profile-actions"><button class="btn small quiet" data-action="backup-edit-profile" data-id="${esc(profile.id)}">${svg("edit", 14)}Edit</button><button class="btn small quiet" data-action="backup-delete-profile" data-id="${esc(profile.id)}" ${assigned ? "disabled title=\"Remove device assignments first\"" : ""}>${svg("trash", 14)}Remove</button></div></section>`;
  }).join("")}</div>`;
}

function renderDevices({ backup, all, filtered, selected, agents, sites, esc, svg, dateAgo }) {
  if (backup.loading && !all.length) return `<section class="panel backup-onboard"><span class="backup-onboard-icon">${svg("activity", 27)}</span><h2>Finding discovered switches…</h2><p>Loading observed devices and backup status from this workspace.</p></section>`;
  if (!all.length) return `<section class="panel backup-onboard"><span class="backup-onboard-icon">${svg("switch", 27)}</span><p class="eyebrow">WAITING FOR DISCOVERY</p><h2>Switches will appear here.</h2><p>Configure SNMP discovery on a site agent. When it identifies a switch, you can assign a backup profile and choose its switch OS.</p><button class="btn quiet" data-page="agents">${svg("agent", 16)}Go to agents</button></section>`;
  const rows = filtered.map((device) => `<button type="button" class="backup-device ${selected?.key === device.key ? "selected" : ""}" data-backup-device="${esc(device.key)}"><span class="backup-device-icon">${svg("switch", 19)}</span><span class="backup-device-main"><strong>${esc(nameOf(device))}</strong><small>${esc(device.ip)} · ${esc([device.vendor, device.model].filter(Boolean).join(" ") || place(device.siteId, sites))}</small></span>${statusTag(device, esc)}</button>`).join("");
  const list = `<section class="panel backup-device-list"><div class="backup-list-head"><div><p class="eyebrow">DISCOVERED SWITCHES</p><h2>${filtered.length} ${filtered.length === 1 ? "device" : "devices"}</h2></div><button class="icon-button" data-action="backup-refresh" aria-label="Refresh backups">${svg("activity", 17)}</button></div><label class="backup-search">${svg("search", 17)}<input id="backup-search" type="search" placeholder="Search name, IP or model" value="${esc(backup.search || "")}" aria-label="Search backup devices"></label><div class="backup-filter-row"><button class="${backup.filter === "all" || !backup.filter ? "active" : ""}" data-action="backup-filter" data-filter="all">All</button><button class="${backup.filter === "attention" ? "active" : ""}" data-action="backup-filter" data-filter="attention">Attention</button><button class="${backup.filter === "protected" ? "active" : ""}" data-action="backup-filter" data-filter="protected">Backed up</button><button class="${backup.filter === "unconfigured" ? "active" : ""}" data-action="backup-filter" data-filter="unconfigured">Not set up</button></div><div class="backup-device-rows">${rows || `<div class="backup-no-match">No switches match this view.</div>`}</div></section>`;
  return `<div class="backup-layout">${list}${selected ? renderSelected({ backup, device: selected, agents, sites, esc, svg, dateAgo }) : ""}</div>`;
}

function renderSelected({ backup, device, agents, sites, esc, svg, dateAgo }) {
  const target = device.target;
  const profile = (backup.profiles || []).find((item) => item.id === target?.profileId);
  const agent = agents.find((item) => item.id === device.agentId);
  const agentMissing = Boolean(target && !target.agentId);
  const platform = driverSpec(target?.driver || suggestBackupDriver(device));
  const requiredVersion = platform?.minVersion || "0.6.0";
  const needsUpdate = !agentMissing && !agentAtLeast(agent, requiredVersion);
  const versionNotice = agentMissing ? `<div class="backup-notice backup-notice--update"><span>${svg("agent", 19)}</span><div><strong>Assign a replacement site agent</strong><p>The previous agent was removed. Choose another agent at this site in Settings to resume backups without losing the saved history.</p></div></div>` : needsUpdate ? `<div class="backup-notice backup-notice--update"><span>${svg("agent", 19)}</span><div><strong>Update this site agent to v${requiredVersion}</strong><p>${agent?.version ? `It reports v${esc(String(agent.version).replace(/^v/, ""))}.` : "Its version is not reported yet."} ${platform ? `${esc(platform.label)} backups require this version or later.` : "Older agents cannot collect configuration backups."} Update it from the Agents page, then return here.</p></div><button class="btn small quiet" data-page="agents">Open agents</button></div>` : "";
  const identity = `<div class="backup-selected-head"><div class="backup-selected-icon">${svg("switch", 26)}</div><div><p class="eyebrow">${esc(place(device.siteId, sites))} · ${esc(agent?.name || (agentMissing ? "No agent assigned" : "Site agent"))}</p><h2>${esc(nameOf(device))}</h2><span>${esc(device.ip)}${device.model ? ` · ${esc(device.model)}` : ""}</span></div>${statusTag(device, esc, true)}</div>`;
  if (!target) return `<section class="panel backup-detail">${identity}${versionNotice}<div class="backup-unconfigured"><span>${svg("lock", 26)}</span><h3>Ready for a first backup.</h3><p>Choose a supported switch OS and a site access profile. The first run only checks the SSH host key; you approve it before credentials are used.</p>${suggestBackupDriver(device) ? `<div class="backup-suggestion">Suggested platform <strong>${esc(driverName(suggestBackupDriver(device)))}</strong></div>` : `<div class="backup-suggestion backup-suggestion--manual">${esc(unsupportedHint(device))} Choose a driver only if it matches this switch.</div>`}<button class="btn primary" data-action="backup-configure-device" data-key="${esc(device.key)}">${svg("plus", 16)}Enable backups</button></div></section>`;
  const unsupportedAdapter = !backupDrivers.some((item) => item.id === target.driver);
  const unsupportedNotice = unsupportedAdapter ? `<div class="backup-notice backup-notice--key"><span>${svg("info", 19)}</span><div><strong>Adapter not available in this release</strong><p>This target uses ${esc(target.driver)}. Select a supported switch OS in Settings, or wait for a compatible agent release.</p></div></div>` : "";
  const candidate = target.candidateHostKeySha256;
  const keyNotice = candidate && candidate !== target.hostKeySha256 ? `<div class="backup-notice backup-notice--key"><span>${svg("lock", 21)}</span><div><strong>${target.hostKeySha256 ? "SSH host key changed" : "Verify this switch's SSH identity"}</strong><p>${target.hostKeySha256 ? "Collection stopped because this fingerprint differs from the one you approved. Investigate the change before approving the replacement." : "Compare the SHA-256 fingerprint with the switch or a trusted record. The agent has not sent credentials yet."}</p>${target.hostKeySha256 ? `<small>Previously trusted: ${esc(target.hostKeySha256)}</small>` : ""}<code>${esc(candidate)}</code></div><button class="btn small primary" data-action="backup-approve-key" data-id="${esc(target.id)}">${target.hostKeySha256 ? "Trust replacement" : "Approve key"}</button></div>` : "";
  const aosPagingTimeout = target.driver === "aruba_aoss" && target.lastErrorCode === "paging_prompt_timeout";
  const pagingFixVersion = "0.6.3";
  const needsPagingFix = aosPagingTimeout && agent?.version && !agentAtLeast(agent, pagingFixVersion);
  const comwareLoginFixVersion = "0.6.5";
  const needsComwareLoginFix = target.driver === "hpe_comware7" && target.lastErrorCode === "login_prompt_timeout" &&
    !needsUpdate && !agentMissing && !agentAtLeast(agent, comwareLoginFixVersion);
  let errorMessage = target.lastErrorMessage;
  if (needsPagingFix) {
    errorMessage = `The agent reached the switch CLI, but the optional paging command timed out. Update the site agent to v${pagingFixVersion} or later, then retry.`;
  } else if (aosPagingTimeout && agentAtLeast(agent, pagingFixVersion)) {
    errorMessage = "This attempt timed out during paging setup. Retry with the updated site agent to see the new result.";
  } else if (needsComwareLoginFix) {
    errorMessage = `The switch did not present a recognizable CLI prompt. Update the site agent to v${comwareLoginFixVersion} or later for improved Comware login compatibility, then retry.`;
  }
  const error = errorMessage && target.status === "failed" ? `<div class="backup-notice backup-notice--error"><span>${svg("info", 19)}</span><div><strong>Backup failed during ${esc(failureStage(target.lastErrorCode))}</strong><p>${esc(errorMessage)}</p>${target.lastAttemptAt ? `<small>Attempted ${esc(new Date(target.lastAttemptAt).toLocaleString())}</small>` : ""}</div>${needsPagingFix || needsComwareLoginFix ? `<button type="button" class="btn small quiet" data-page="agents">Open Agents</button>` : ""}</div>` : "";
  const snapshots = backup.snapshots?.[target.id] || [];
  // History can arrive before the next status response after a successful run.
  const lastSuccess = target.lastSuccessAt || snapshots[0]?.capturedAt;
  const requesting = backup.requestingTargetIds?.has(target.id);
  const busy = requesting || backupInProgress(target);
  let runLabel = target.hostKeySha256 ? "Back up now" : "Check SSH identity";
  if (target.status === "queued") runLabel = "Waiting for agent";
  else if (backupRunning(target)) runLabel = target.hostKeySha256 ? "Collecting…" : "Checking SSH key…";
  else if (requesting) runLabel = "Queuing…";
  const runDisabled = busy || !target.enabled || agentMissing || needsUpdate || unsupportedAdapter ||
    Boolean(candidate && candidate !== target.hostKeySha256);
  const runAction = `<button type="button" class="btn ${busy ? "backup-run--busy" : "primary"}" data-action="backup-run" data-id="${esc(target.id)}"${runDisabled ? " disabled" : ""}>${svg(target.status === "queued" ? "clock" : "activity", 16)}${runLabel}</button>`;
  const selected = snapshots.find((snapshot) => snapshot.id === backup.selectedSnapshotId) || snapshots[0];
  const preview = selected ? backup.previews?.[selected.id] : null;
  const history = `<div class="backup-history"><div class="backup-section-head"><div><p class="eyebrow">VERSION HISTORY</p><h3>${snapshots.length ? `${snapshots.length} saved ${snapshots.length === 1 ? "version" : "versions"}` : "No versions yet"}</h3></div>${backup.historyLoading ? `<span class="backup-tiny-loader">Loading…</span>` : ""}</div>${snapshots.length ? `<div class="backup-history-list">${snapshots.map((snapshot, index) => `<button class="backup-history-item ${selected?.id === snapshot.id ? "active" : ""}" data-backup-snapshot="${esc(snapshot.id)}"><span class="backup-history-point"></span><span><strong>${index === 0 ? "Latest capture" : `Version ${snapshots.length - index}`}</strong><small>${esc(new Date(snapshot.capturedAt).toLocaleString())} · ${Math.round((snapshot.byteSize || 0) / 1024)} KB</small></span><em class="${snapshot.changed ? "changed" : ""}">${snapshot.changed ? "Changed" : "Verified"}</em></button>`).join("")}</div>` : `<div class="backup-history-empty">${svg("clock", 20)}<p>Run a backup to start this switch's configuration history.</p></div>`}</div>`;
  const previewPanel = selected ? `<div class="backup-preview"><div class="backup-section-head"><div><p class="eyebrow">${preview?.diff ? "CHANGE REVIEW" : "MASKED PREVIEW"}</p><h3>${preview?.diff ? "Compared with previous version" : "Running configuration"}</h3></div><button class="btn small quiet" data-action="backup-download-raw" data-id="${esc(selected.id)}">${svg("download", 14)}Download original</button></div>${preview ? `<div class="backup-code-summary"><span>${svg("lock", 15)} Best-effort masking · treat this preview as sensitive</span><span>${rowCount(preview.diff || preview.redactedContent)} lines</span></div><div class="backup-code" role="region" aria-label="Redacted configuration ${preview.diff ? "difference" : "preview"}" tabindex="0">${renderLines(preview.diff || preview.redactedContent, esc, preview.diff ? "diff" : "content")}</div>` : `<div class="backup-preview-loading">${svg("activity", 18)}Loading a masked preview…</div>`}</div>` : "";
  return `<section class="panel backup-detail">
    ${identity}<div class="backup-detail-divider"></div>
    <div class="backup-detail-facts"><div><span>Switch OS</span><strong>${esc(driverName(target.driver))}</strong></div><div><span>Access profile</span><strong>${esc(profile?.name || "Missing profile")}</strong><small>Credentials only; OS set separately</small></div><div><span>Last success</span><strong>${esc(compactTime(lastSuccess, dateAgo))}</strong>${lastSuccess ? `<small>${esc(new Date(lastSuccess).toLocaleString())}</small>` : ""}</div><div><span>Checks every</span><strong>${esc(target.intervalMinutes || 1440)} min</strong></div></div>
    ${versionNotice}${unsupportedNotice}${keyNotice}${error}
    <div class="backup-detail-actions">${runAction}<button type="button" class="btn quiet" data-action="backup-edit-device" data-key="${esc(device.key)}">${svg("settings", 16)}Settings</button></div>
    <div class="backup-inline-tip">${svg("info", 15)}${target.hostKeySha256 ? `Pinned SSH fingerprint: <code>${esc(target.hostKeySha256)}</code>` : "First capture checks the SSH identity before sending credentials."}</div>
    ${history}${previewPanel}</section>`;
}

function renderBulkSetupModal({ modal, backup, agents, sites, siteId, esc, svg }) {
  const availableAgents = agents.filter((agent) =>
    (siteId === "all" || agent.siteId === siteId) && backupBulkCandidates(backup, agents, agent.id).length);
  const selectedAgent = availableAgents.find((agent) => agent.id === modal.agentId) || availableAgents[0];
  const profiles = (backup.profiles || []).filter((profile) => profile.siteId === selectedAgent?.siteId);
  const candidates = selectedAgent ? backupBulkCandidates(backup, agents, selectedAgent.id) : [];
  const agentOptions = availableAgents.map((agent) => `<option value="${esc(agent.id)}" ${agent.id === selectedAgent?.id ? "selected" : ""}>${esc(agent.name || agent.hostname || "Agent")} · ${esc(place(agent.siteId, sites))}</option>`).join("");
  const profileOptions = profiles.map((profile) => `<option value="${esc(profile.id)}" ${profile.id === modal.profileId ? "selected" : ""}>${esc(profile.name)} · ${esc(profile.username)}</option>`).join("");
  const rows = candidates.map((device) => {
    const suggested = suggestBackupDriver(device);
    const platform = driverSpec(suggested);
    const minVersion = platform?.minVersion || "0.6.0";
    const supportsDriver = agentAtLeast(selectedAgent, minVersion);
    const note = !supportsDriver ? platform ? `${platform.label} needs agent v${minVersion}` : `Update this agent to v${minVersion}`
      : suggested ? "Suggested OS" : "Choose this switch's OS";
    const options = backupDrivers.map((driver) => `<option value="${esc(driver.id)}" ${suggested === driver.id ? "selected" : ""} ${!agentAtLeast(selectedAgent, driver.minVersion) ? "disabled" : ""}>${esc(driver.label)}</option>`).join("");
    return `<div class="backup-bulk-row" data-bulk-row="${esc(device.key)}" data-search="${esc(`${nameOf(device)} ${device.ip} ${device.vendor || ""} ${device.model || ""}`.toLowerCase())}"><label class="backup-bulk-identity"><input class="backup-bulk-check" type="checkbox" value="${esc(device.key)}" ${supportsDriver ? "" : "disabled"}><span><strong>${esc(nameOf(device))}</strong><small>${esc(device.ip)} · ${esc([device.vendor, device.model].filter(Boolean).join(" ") || place(device.siteId, sites))}</small></span></label><label class="backup-bulk-driver"><span>${esc(note)}</span><select aria-label="Switch OS for ${esc(nameOf(device))}" ${supportsDriver ? "" : "disabled"}><option value="">Choose switch OS</option>${options}</select></label></div>`;
  }).join("");
  return `<div class="modal-backdrop" data-action="close-modal"><section class="modal backup-modal backup-bulk-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">BULK BACKUP SETUP</p><h2 id="modal-title">Set up discovered switches</h2><p>Assign one site agent and SSH access profile, then confirm each switch OS, which controls the backup commands.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body">${availableAgents.length ? `<form id="backup-bulk-setup-form"><div class="form-grid"><label class="field"><span class="backup-field-label">Site agent</span><select id="backup-bulk-agent" name="agentId" required>${agentOptions}</select></label><label class="field"><span class="backup-field-label">SSH access profile</span><select name="profileId" required>${profileOptions ? `<option value="">Choose a profile</option>${profileOptions}` : `<option value="">No profile at this site</option>`}</select></label><label class="field"><span class="backup-field-label">Backup interval</span><select name="intervalMinutes"><option value="60">Every hour</option><option value="360">Every 6 hours</option><option value="1440" selected>Every day</option><option value="10080">Every week</option></select></label></div>${!profiles.length ? `<div class="backup-bulk-empty-profile">Create an SSH access profile for ${esc(place(selectedAgent.siteId, sites))} before setting up these switches. <button type="button" class="btn small quiet" data-action="backup-add-profile">New profile</button></div>` : ""}<div class="backup-bulk-picker-head"><div><strong>Unconfigured switches</strong><small>${candidates.length} found on this agent · maximum 100 per batch</small></div><button type="button" class="btn small quiet" data-action="backup-bulk-select-suggested">Select suggested OS</button></div><label class="backup-bulk-search">${svg("search", 16)}<input id="backup-bulk-search" type="search" placeholder="Filter switches by name, IP or model" aria-label="Filter switches"></label><div class="backup-bulk-list">${rows || `<div class="backup-bulk-no-results">No unconfigured switches on this agent.</div>`}</div><p class="backup-form-note">The agent checks SSH identities before credentials are used. Fingerprints arrive as it polls; review them together from this page.</p><div id="backup-form-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><span class="backup-bulk-count" id="backup-bulk-count">0 selected</span><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary" disabled>Set up selected</button></div></form>` : `<div class="backup-bulk-no-results">No discovered switches are available for bulk setup in this view.</div>`}</div></section></div>`;
}

function renderKeyReviewModal({ backup, agents, sites, siteId, esc, svg }) {
  const review = backupKeyReview(backup, agents, siteId);
  const agentName = (device) => agents.find((agent) => agent.id === device.agentId)?.name || device.agentId || "Agent";
  const firstSeen = review.firstSeen.map((device) => `<label class="backup-key-row"><input class="backup-key-check" type="checkbox" value="${esc(device.target.id)}" data-fingerprint="${esc(device.target.candidateHostKeySha256)}"><span class="backup-key-row-body"><strong>${esc(nameOf(device))}</strong><small>${esc(place(device.siteId, sites))} · ${esc(agentName(device))} · ${esc(device.ip)}</small><code>${esc(device.target.candidateHostKeySha256)}</code></span></label>`).join("");
  const changed = review.changed.map((device) => `<div class="backup-key-row backup-key-row--changed"><span class="backup-key-row-body"><strong>${esc(nameOf(device))}</strong><small>${esc(place(device.siteId, sites))} · ${esc(agentName(device))} · ${esc(device.ip)}</small><small>${device.target.hostKeySha256 ? "Previously trusted" : "Previously trusted key was cleared"}</small>${device.target.hostKeySha256 ? `<code>${esc(device.target.hostKeySha256)}</code>` : ""}<small>Now reported</small><code>${esc(device.target.candidateHostKeySha256)}</code></span><button type="button" class="btn small quiet" data-action="backup-inspect-changed-key" data-key="${esc(device.key)}">Review individually</button></div>`).join("");
  return `<div class="modal-backdrop" data-action="close-modal"><section class="modal backup-modal backup-key-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">SSH IDENTITY REVIEW</p><h2 id="modal-title">Review switch fingerprints</h2><p>Compare each SHA-256 fingerprint with a trusted switch record before approving it.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><div class="backup-key-summary"><span>${review.firstSeen.length} first-time ${review.firstSeen.length === 1 ? "key" : "keys"}</span><span>${review.changed.length} changed</span><span>${review.waiting} awaiting check</span>${review.failed ? `<span>${review.failed} failed</span>` : ""}<button type="button" class="btn small quiet" data-action="backup-review-refresh">${svg("activity", 15)}Refresh</button></div><form id="backup-key-review-form"><div class="backup-key-section-head"><div><strong>First-time identities</strong><small>These switches have no previously trusted key.</small></div>${review.firstSeen.length ? `<button type="button" class="btn small quiet" data-action="backup-select-first-keys">Select up to 100</button>` : ""}</div><div class="backup-key-list">${firstSeen || `<div class="backup-bulk-no-results">No first-time fingerprints are ready yet. Refresh as agents check switches.</div>`}</div>${review.changed.length ? `<div class="backup-key-section-head backup-key-section-head--changed"><div><strong>Changed identities</strong><small>Investigate each changed fingerprint before approving it.</small></div></div><div class="backup-key-list">${changed}</div>` : ""}<div id="backup-form-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><span class="backup-bulk-count" id="backup-key-count">0 selected</span><button type="button" class="btn quiet" data-action="close-modal">Close</button><button type="submit" class="btn primary" disabled>Approve selected keys</button></div></form></div></section></div>`;
}

export function renderBackupModal({ modal, backup, agents, sites, siteId, esc, svg }) {
  if (modal.kind === "backup-bulk-targets")
    return renderBulkSetupModal({ modal, backup, agents, sites, siteId, esc, svg });
  if (modal.kind === "backup-key-review")
    return renderKeyReviewModal({ backup, agents, sites, siteId, esc, svg });
  if (modal.kind === "backup-profile") {
    const profile = (backup.profiles || []).find((item) => item.id === modal.id);
    const siteOptions = sites.map((site) => `<option value="${esc(site.id)}" ${site.id === (profile?.siteId || modal.siteId || (siteId === "all" ? sites[0]?.id : siteId)) ? "selected" : ""}>${esc(site.name)}</option>`).join("");
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal backup-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">SECURE SWITCH ACCESS</p><h2 id="modal-title">${profile ? "Edit access profile" : "New access profile"}</h2><p>One profile can serve selected switches at the same site. It stores SSH sign-in details; each switch OS controls the backup commands.</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body"><form id="backup-profile-form" data-id="${esc(profile?.id || "")}"><div class="form-grid"><label class="field"><span class="backup-field-label">Site</span><select id="backup-profile-site" name="siteId" ${profile ? "disabled" : "required"}>${siteOptions}</select></label><label class="field"><span class="backup-field-label">Profile name</span><input id="backup-profile-name" name="name" required maxlength="120" value="${esc(profile?.name || "")}" placeholder="Switch read-only account"></label><label class="field"><span class="backup-field-label">SSH username</span><input id="backup-profile-username" name="username" required maxlength="120" autocomplete="off" value="${esc(profile?.username || "")}"></label><label class="field"><span class="backup-field-label">SSH port</span><input id="backup-profile-port" name="port" type="number" min="1" max="65535" required value="${esc(profile?.port || 22)}"></label><label class="field"><span class="backup-field-label">Authentication</span><select id="backup-profile-auth" name="authType"><option value="password" ${profile?.authType !== "privateKey" ? "selected" : ""}>Password</option><option value="privateKey" ${profile?.authType === "privateKey" ? "selected" : ""}>Private key</option></select></label><label class="field backup-auth-password" ${profile?.authType === "privateKey" ? "hidden" : ""}><span class="backup-field-label">SSH password</span><input id="backup-profile-password" name="password" type="password" autocomplete="new-password" placeholder="${profile?.hasPassword ? "Saved · leave blank to keep" : "Enter password"}"></label><label class="field full backup-auth-key" ${profile?.authType === "privateKey" ? "" : "hidden"}><span class="backup-field-label">Private key (PEM)</span><textarea id="backup-profile-private-key" name="privateKey" spellcheck="false" autocomplete="off" placeholder="${profile?.hasPrivateKey ? "Saved · leave blank to keep" : "Paste a PEM private key"}"></textarea></label><label class="field backup-auth-key" ${profile?.authType === "privateKey" ? "" : "hidden"}><span class="backup-field-label">Key passphrase</span><input id="backup-profile-passphrase" name="passphrase" type="password" autocomplete="new-password" placeholder="Optional"></label><label class="field"><span class="backup-field-label">Enable password</span><input id="backup-profile-enable" name="enablePassword" type="password" autocomplete="new-password" placeholder="${profile?.hasEnablePassword ? "Saved · leave blank to keep" : "Only if switch requires it"}"></label></div><p class="backup-form-note">Use a configuration-read account where your switch supports one. Credentials are sent only to the assigned site agent for an approved backup job.</p><div id="backup-form-error" class="auth-error" role="alert" hidden></div><div class="form-actions"><button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">${profile ? "Save profile" : "Create profile"}</button></div></form></div></section></div>`;
  }
  if (modal.kind !== "backup-target") return "";
  const device = backupDevices(backup, agents).find((item) => item.key === modal.key);
  if (!device) return "";
  const target = device.target;
  const profiles = (backup.profiles || []).filter((item) => item.siteId === device.siteId);
  const profileOptions = profiles.map((profile) => `<option value="${esc(profile.id)}" ${profile.id === target?.profileId ? "selected" : ""}>${esc(profile.name)} · ${esc(profile.username)}</option>`).join("");
  const siteAgents = agents.filter((item) => item.siteId === device.siteId);
  const agentField = `<label class="field full"><span class="backup-field-label">Site agent</span><select name="agentId" required><option value="">Choose an enrolled agent</option>${siteAgents.map((item) => `<option value="${esc(item.id)}" ${item.id === device.agentId ? "selected" : ""}>${esc(item.name || item.hostname || "Agent")} · ${esc(item.platform || item.os || "collector")}</option>`).join("")}</select><small>Only agents at ${esc(place(device.siteId, sites))} can reach this switch.</small></label>`;
  const driver = target?.driver || suggestBackupDriver(device);
  const selectedAgent = siteAgents.find((item) => item.id === device.agentId);
  const versionRequirements = backupDrivers.filter((item) => item.minVersion !== "0.6.0")
    .map((item) => `${item.label} needs agent v${item.minVersion} or later.`).join(" ");
  const selectedPlatform = driverSpec(driver);
  const selectedAgentIsOld = selectedAgent && selectedPlatform && !agentAtLeast(selectedAgent, selectedPlatform.minVersion);
  const driverHelp = `${versionRequirements}${selectedAgentIsOld ? ` The selected agent reports ${selectedAgent.version ? `v${esc(String(selectedAgent.version).replace(/^v/, ""))}` : "no version"}.` : ""}`;
  const cxAccessHint = "For AOS-CX, use an SSH account authorized for show running-config. The no page command may require manager or admin access.";
  const comwareAccessHint = "For Comware 7, use an SSH account authorized for display current-configuration.";
  const osOptions = backupDrivers.map((item) => `<option value="${esc(item.id)}" ${driver === item.id ? "selected" : ""}>${esc(item.label)} · ${esc(item.command)}</option>`).join("");
  return `<div class="modal-backdrop" data-action="close-modal"><section class="modal backup-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><div><p class="eyebrow">SWITCH BACKUP</p><h2 id="modal-title">${target ? "Backup settings" : "Enable backups"}</h2><p>${esc(nameOf(device))} · ${esc(device.ip)}</p></div><button class="modal-close" data-action="close-modal" aria-label="Close">×</button></div><div class="modal-body">${profiles.length ? `<form id="backup-target-form" data-id="${esc(target?.id || "")}" data-agent-id="${esc(device.agentId)}" data-ip="${esc(device.ip)}"><div class="form-grid">${agentField}<label class="field full"><span class="backup-field-label">Switch operating system</span><select id="backup-target-driver" name="driver" required><option value="">Choose a supported switch OS</option>${osOptions}</select><small>${driverHelp}</small><small id="backup-target-cx-access-hint" ${driver === "aruba_aoscx" ? "" : "hidden"} data-backup-driver-help="aruba_aoscx">${cxAccessHint}</small><small ${driver === "hpe_comware7" ? "" : "hidden"} data-backup-driver-help="hpe_comware7">${comwareAccessHint}</small></label><label class="field"><span class="backup-field-label">Access profile</span><select id="backup-target-profile" name="profileId" required><option value="">Choose a profile</option>${profileOptions}</select><small>This profile supplies SSH credentials and port. Switch operating system above controls the CLI commands.</small></label><label class="field"><span class="backup-field-label">Backup interval</span><select id="backup-target-interval" name="intervalMinutes"><option value="60" ${target?.intervalMinutes === 60 ? "selected" : ""}>Every hour</option><option value="360" ${target?.intervalMinutes === 360 ? "selected" : ""}>Every 6 hours</option><option value="1440" ${!target || target.intervalMinutes === 1440 ? "selected" : ""}>Every day</option><option value="10080" ${target?.intervalMinutes === 10080 ? "selected" : ""}>Every week</option></select></label><label class="backup-switch full"><input type="checkbox" name="enabled" ${target?.enabled !== false ? "checked" : ""}><span><strong>Enable scheduled backups</strong><small>The first run checks the SSH host key before any credentials are sent.</small></span></label></div><div id="backup-form-error" class="auth-error" role="alert" hidden></div><div class="form-actions">${target ? `<button type="button" class="btn danger" data-action="backup-remove-device" data-id="${esc(target.id)}">Remove setup</button>` : ""}<button type="button" class="btn quiet" data-action="close-modal">Cancel</button><button type="submit" class="btn primary">${target ? "Save settings" : "Enable backups"}</button></div></form>` : `<div class="backup-modal-empty"><span>${svg("lock", 25)}</span><h3>Create an access profile first</h3><p>This switch needs an SSH profile for ${esc(place(device.siteId, sites))}. Profiles cannot cross site boundaries.</p><button class="btn primary" data-action="backup-add-profile">${svg("plus", 16)}New site profile</button></div>`}</div></section></div>`;
}
