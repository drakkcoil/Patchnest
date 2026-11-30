const portLimit = 100;

export type CableEnds = { fromDeviceId: string; fromPort: string; toDeviceId: string; toPort: string };

// Vendors abbreviate interface types differently (Gi, GE, GigabitEthernet), and
// Comware's ifDescr adds an " Interface" suffix that CDP neighbors then repeat.
const interfaceTypes: Array<[RegExp, string]> = [
  [/^(?:ten-?gigabitethernet|tengig(?:abit)?e|te|xge)\s*(?=\d)/, 'te'],
  [/^(?:twenty-?five-?gig(?:abit)?e(?:thernet)?|twe|wge)\s*(?=\d)/, 'twe'],
  [/^(?:forty-?gig(?:abit)?e(?:thernet)?|fo|fge)\s*(?=\d)/, 'fo'],
  [/^(?:hundred-?gig(?:abit)?e(?:thernet)?|hu|hge)\s*(?=\d)/, 'hu'],
  [/^(?:gigabitethernet|gige|gi|ge)\s*(?=\d)/, 'gi'],
  [/^(?:fastethernet|fa)\s*(?=\d)/, 'fa'],
  [/^(?:ethernet|eth)\s*(?=\d)/, 'eth'],
  [/^(?:port-?channel|po)\s*(?=\d)/, 'po'],
];
const macLike = /^(?:[\da-f]{2}[:-]){5}[\da-f]{2}$|^[\da-f]{4}\.[\da-f]{4}\.[\da-f]{4}$/;

export function normalizeCablePort(value: string): string {
  let port = value.trim().toLowerCase().replace(/\s+/g, ' ').replace(/ interface$/, '');
  for (const [pattern, short] of interfaceTypes) {
    if (pattern.test(port)) { port = port.replace(pattern, short); break; }
  }
  return port.slice(0, portLimit);
}

/** Whether a port string names one physical port. Some switches report a shared MAC or a description instead. */
export function identifiesPort(value: string): boolean {
  const port = normalizeCablePort(value);
  return Boolean(port) && !macLike.test(port) && !/\s/.test(port);
}

function samePort(left: string, right: string): boolean {
  return identifiesPort(left) && normalizeCablePort(left) === normalizeCablePort(right);
}

/**
 * A port holds one cable, so two records joining the same devices are the same
 * cable when either end names the same port. The other end may be spelled
 * differently because each switch reports its neighbor's port in its own way.
 */
export function sameCable(left: CableEnds, right: CableEnds): boolean {
  if (left.fromDeviceId === right.fromDeviceId && left.toDeviceId === right.toDeviceId &&
    (samePort(left.fromPort, right.fromPort) || samePort(left.toPort, right.toPort))) return true;
  return left.fromDeviceId === right.toDeviceId && left.toDeviceId === right.fromDeviceId &&
    (samePort(left.fromPort, right.toPort) || samePort(left.toPort, right.fromPort));
}
