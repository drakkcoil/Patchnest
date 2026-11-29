const repository = 'drakkcoil/Patchnest';
const releaseApi = `https://api.github.com/repos/${repository}/releases?per_page=30`;
const requiredAssets = [
  'patchnest-agent-linux-amd64',
  'patchnest-agent-linux-arm64',
  'patchnest-agent-windows-amd64.exe',
  'patchnest-agent-windows-arm64.exe',
  'Patchnest-Agent-Setup-amd64.exe',
  'Patchnest-Agent-Setup-arm64.exe',
  'install-linux.sh',
  'SHA256SUMS',
] as const;
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export interface AgentRelease {
  version: string;
  tag: string;
  publishedAt: string;
  url: string;
  assets: Record<string, string>;
}

export function isStableVersion(value: string): boolean {
  return stableTag.test(`v${value}`);
}

function compareVersion(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] - a[i];
  return 0;
}

export async function fetchOfficialAgentReleases(): Promise<AgentRelease[]> {
  let response: Response;
  try {
    response = await fetch(releaseApi, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Patchnest-update-catalog' },
      signal: AbortSignal.timeout(6_000),
    });
  } catch {
    throw new Error('Could not reach the official Patchnest releases');
  }
  if (!response.ok) throw new Error(`Official Patchnest releases returned HTTP ${response.status}`);
  const payload: unknown = await response.json();
  return parseOfficialAgentReleases(payload);
}

export function parseOfficialAgentReleases(payload: unknown): AgentRelease[] {
  if (!Array.isArray(payload)) throw new Error('Invalid release catalog response');
  const releases: AgentRelease[] = [];
  for (const item of payload) {
    if (!item || typeof item !== 'object') continue;
    const value = item as Record<string, unknown>;
    const tag = typeof value.tag_name === 'string' ? value.tag_name : '';
    if (!stableTag.test(tag) || value.draft === true || value.prerelease === true) continue;
    const assets = Array.isArray(value.assets) ? value.assets : [];
    const uploaded = new Set(assets.filter((asset): asset is Record<string, unknown> =>
      Boolean(asset && typeof asset === 'object' && (asset as Record<string, unknown>).state === 'uploaded'))
      .map((asset) => asset.name).filter((name): name is string => typeof name === 'string'));
    if (!requiredAssets.every((name) => uploaded.has(name))) continue;
    const links: Record<string, string> = {};
    for (const name of uploaded) {
      if (/^(patchnest-agent-(?:linux|windows)-(?:amd64|arm64)(?:\.exe)?|Patchnest-Agent-Setup-(?:amd64|arm64)\.exe|SHA256SUMS|LICENSE|THIRD_PARTY_NOTICES\.txt|install-(?:linux\.sh|windows\.ps1))$/.test(name)) {
        links[name] = `https://github.com/${repository}/releases/download/${tag}/${name}`;
      }
    }
    releases.push({
      version: tag.slice(1), tag,
      publishedAt: typeof value.published_at === 'string' ? value.published_at : '',
      url: `https://github.com/${repository}/releases/tag/${tag}`,
      assets: links,
    });
  }
  return releases.sort((a, b) => compareVersion(a.version, b.version));
}

export function createReleaseCatalog(provider: () => Promise<AgentRelease[]> = fetchOfficialAgentReleases) {
  let cached: AgentRelease[] | null = null;
  let expiresAt = 0;
  let failedUntil = 0;
  let pending: Promise<AgentRelease[]> | null = null;
  return {
    async list(): Promise<AgentRelease[]> {
      if (cached && Date.now() < expiresAt) return cached;
      if (pending) return pending;
      if (Date.now() < failedUntil) {
        if (cached) return cached;
        throw new Error('Official Patchnest releases are temporarily unavailable');
      }
      pending = (async () => {
        try {
          cached = await provider();
          expiresAt = Date.now() + (cached.length ? 10 * 60 * 1000 : 30_000);
          failedUntil = 0;
          return cached;
        } catch (error) {
          failedUntil = Date.now() + 30_000;
          if (cached) return cached;
          throw error;
        }
      })();
      try { return await pending; }
      finally { pending = null; }
    },
  };
}
