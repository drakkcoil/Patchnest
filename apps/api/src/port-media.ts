export type PortMedium = 'copper' | 'fiber' | 'twinax';

// IANA dot3MauType numbers (IANA-MAU-MIB) grouped by the cable they run over.
// Generic coding families such as 1000BASE-X (21, 22) and 10GBASE-R/W (31, 33,
// 37) are left out because they run over fiber or direct-attach copper alike.
// Backplane types (KX, KR) and AUI have no external cable.
const copper = new Set([2, 4, 5, 9, 10, 11, 14, 15, 16, 19, 20, 29, 30, 42, 43, 54]);
const fiber = new Set([3, 6, 7, 8, 12, 13, 17, 18, 23, 24, 25, 26, 32, 34, 35, 36, 38, 39, 40,
  44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 55, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69,
  72, 73, 74, 76, 77, 78]);
const twinax = new Set([27, 28, 41, 71, 75]);

export function mediumForMauType(value: unknown): PortMedium | null {
  const type = Number(value);
  if (copper.has(type)) return 'copper';
  if (fiber.has(type)) return 'fiber';
  if (twinax.has(type)) return 'twinax';
  return null;
}

/** The medium of a cable from what each end reports. Disagreeing ends suggest a media converter, so stay unknown. */
export function cableMedium(local: PortMedium | null, remote: PortMedium | null): PortMedium | null {
  if (local && remote) return local === remote ? local : null;
  return local || remote;
}

/** The cable `type` saved for a detected medium, matching the media choices in the web app. */
export function cableTypeForMedium(medium: PortMedium | null): string | null {
  return medium === 'fiber' ? 'Fiber' : medium === 'twinax' ? 'DAC' : medium === 'copper' ? 'ethernet' : null;
}
