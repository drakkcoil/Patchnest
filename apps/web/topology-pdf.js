import { colorOf, iconOf, nameOf, nodeLocation, typeOf, uniquePorts } from './cable-map.js';
import { NODE_HEIGHT, NODE_WIDTH, topologyWirePath } from './topology-map.js';

const HEADER = 104;
const MARGIN = 48;
const MIN_PAGE_WIDTH = 760;
const PX_TO_PT = 0.75;
const MAX_PAGE_PT = 14400;
const KAPPA = 0.5523;

const theme = {
  page: '#101e24', header: '#152328', rule: '#3a534f', grid: '#15262c',
  eyebrow: '#b3e896', title: '#edf8ed', subtitle: '#a9bfba',
  pillFill: '#264037', pillStroke: '#496651', pillText: '#bfe9a5',
  nodeFill: '#20363a', nodeStroke: '#41605d', iconFill: '#3a5749', iconStroke: '#bbef9a',
  type: '#9eb7b1', name: '#f0f8f3', location: '#98b0ad',
  portFill: '#1c3538', portStroke: '#4b6964', portText: '#bad2cb', noPort: '#779491',
  online: '#a9ed76', offline: '#f39386', unknown: '#728c8b',
};

const winAnsi = { '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89,
  'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96,
  '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f };
const fallbacks = { '→': '->', '←': '<-', '↔': '<->', '≥': '>=', '≤': '<=' };

function pdfString(text) {
  let out = '';
  for (const character of String(text ?? '')) {
    if (fallbacks[character]) { out += fallbacks[character]; continue; }
    const code = character.codePointAt(0);
    if (winAnsi[character]) out += String.fromCharCode(winAnsi[character]);
    else if (code >= 0x20 && code <= 0x7e) out += character;
    else if (code >= 0xa0 && code <= 0xff) out += character;
    else if (code === 0x09) out += ' ';
    else out += '?';
  }
  return `(${out.replace(/[\\()]/g, (match) => `\\${match}`)})`;
}

let measureContext;
function textWidth(text, size, font = 'regular') {
  if (font === 'mono') return String(text).length * size * 0.6;
  if (measureContext === undefined) {
    try { measureContext = document.createElement('canvas').getContext('2d'); } catch { measureContext = null; }
  }
  if (!measureContext) return String(text).length * size * (font === 'bold' ? 0.6 : 0.55);
  measureContext.font = `${font === 'bold' ? '700 ' : ''}${size}px Helvetica, Arial, "Liberation Sans", sans-serif`;
  return measureContext.measureText(String(text)).width;
}
function fit(text, size, maxWidth, font = 'regular', spacing = 0) {
  const value = String(text ?? '');
  const width = (candidate) => textWidth(candidate, size, font) + spacing * candidate.length;
  if (width(value) <= maxWidth) return value;
  let low = 0, high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (width(`${value.slice(0, middle)}...`) <= maxWidth) low = middle; else high = middle - 1;
  }
  return `${value.slice(0, low).trimEnd()}...`;
}

const number = (value) => {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
};
function rgb(hex) {
  const value = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''))?.[1] || '8ed8ca';
  return [0, 2, 4].map((index) => number(parseInt(value.slice(index, index + 2), 16) / 255)).join(' ');
}
function mix(hex, toward, amount) {
  const parse = (value) => [0, 2, 4].map((index) => parseInt(value.replace('#', '').slice(index, index + 2), 16));
  const a = parse(/^#[0-9a-f]{6}$/i.test(hex) ? hex : '#8ed8ca');
  const b = parse(toward);
  return `#${a.map((channel, index) => Math.round(channel + (b[index] - channel) * amount).toString(16).padStart(2, '0')).join('')}`;
}

class Canvas {
  constructor() { this.ops = []; }
  push(op) { this.ops.push(op); return this; }
  fill(hex) { return this.push(`${rgb(hex)} rg`); }
  stroke(hex) { return this.push(`${rgb(hex)} RG`); }
  lineWidth(width) { return this.push(`${number(width)} w`); }
  roundedRect(x, y, w, h, r) {
    const k = r * KAPPA;
    return this.push([
      `${number(x + r)} ${number(y)} m`,
      `${number(x + w - r)} ${number(y)} l`,
      `${number(x + w - r + k)} ${number(y)} ${number(x + w)} ${number(y + r - k)} ${number(x + w)} ${number(y + r)} c`,
      `${number(x + w)} ${number(y + h - r)} l`,
      `${number(x + w)} ${number(y + h - r + k)} ${number(x + w - r + k)} ${number(y + h)} ${number(x + w - r)} ${number(y + h)} c`,
      `${number(x + r)} ${number(y + h)} l`,
      `${number(x + r - k)} ${number(y + h)} ${number(x)} ${number(y + h - r + k)} ${number(x)} ${number(y + h - r)} c`,
      `${number(x)} ${number(y + r)} l`,
      `${number(x)} ${number(y + r - k)} ${number(x + r - k)} ${number(y)} ${number(x + r)} ${number(y)} c`, 'h',
    ].join('\n'));
  }
  ellipse(cx, cy, rx, ry) {
    const kx = rx * KAPPA, ky = ry * KAPPA;
    return this.push([
      `${number(cx + rx)} ${number(cy)} m`,
      `${number(cx + rx)} ${number(cy + ky)} ${number(cx + kx)} ${number(cy + ry)} ${number(cx)} ${number(cy + ry)} c`,
      `${number(cx - kx)} ${number(cy + ry)} ${number(cx - rx)} ${number(cy + ky)} ${number(cx - rx)} ${number(cy)} c`,
      `${number(cx - rx)} ${number(cy - ky)} ${number(cx - kx)} ${number(cy - ry)} ${number(cx)} ${number(cy - ry)} c`,
      `${number(cx + kx)} ${number(cy - ry)} ${number(cx + rx)} ${number(cy - ky)} ${number(cx + rx)} ${number(cy)} c`, 'h',
    ].join('\n'));
  }
  text(x, y, value, { size = 12, font = 'regular', color = '#ffffff', spacing = 0 } = {}) {
    const fontName = font === 'bold' ? 'F2' : font === 'mono' ? 'F3' : 'F1';
    return this.push(`BT /${fontName} ${number(size)} Tf ${number(spacing)} Tc ${rgb(color)} rg 1 0 0 -1 ${number(x)} ${number(y)} Tm ${pdfString(value)} Tj ET`);
  }
}

function iconPath(canvas, markup) {
  for (const [, tag, attributes] of String(markup).matchAll(/<(rect|path|circle|ellipse)\s([^>]*?)\/?>/g)) {
    const attribute = (name) => Number(new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1] || 0);
    if (tag === 'rect') {
      const r = Math.min(attribute('rx'), attribute('width') / 2, attribute('height') / 2);
      if (r > 0) canvas.roundedRect(attribute('x'), attribute('y'), attribute('width'), attribute('height'), r);
      else canvas.push(`${number(attribute('x'))} ${number(attribute('y'))} ${number(attribute('width'))} ${number(attribute('height'))} re`);
      canvas.push('S');
    } else if (tag === 'circle') {
      canvas.ellipse(attribute('cx'), attribute('cy'), attribute('r'), attribute('r')).push('S');
    } else if (tag === 'ellipse') {
      canvas.ellipse(attribute('cx'), attribute('cy'), attribute('rx'), attribute('ry')).push('S');
    } else {
      const d = /(?:^|\s)d="([^"]*)"/.exec(attributes)?.[1] || '';
      svgPath(canvas, d);
      canvas.push('S');
    }
  }
}

function svgPath(canvas, d) {
  const tokens = [...d.matchAll(/([MmLlHhVvCcSsZzAaQqTt])|(-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)/g)];
  let index = 0, command = '', x = 0, y = 0, startX = 0, startY = 0, controlX = null, controlY = null;
  const read = () => Number(tokens[index++]?.[2] ?? 0);
  const hasNumber = () => index < tokens.length && tokens[index][2] !== undefined;
  const line = (nx, ny) => { canvas.push(`${number(nx)} ${number(ny)} l`); x = nx; y = ny; controlX = null; };
  const curve = (x1, y1, x2, y2, nx, ny) => {
    canvas.push(`${number(x1)} ${number(y1)} ${number(x2)} ${number(y2)} ${number(nx)} ${number(ny)} c`);
    controlX = x2; controlY = y2; x = nx; y = ny;
  };
  while (index < tokens.length) {
    if (tokens[index][1]) command = tokens[index++][1];
    else if (!command) { index++; continue; }
    const relative = command === command.toLowerCase();
    const ox = relative ? x : 0, oy = relative ? y : 0;
    switch (command.toUpperCase()) {
      case 'M': {
        const nx = read() + ox, ny = read() + oy;
        canvas.push(`${number(nx)} ${number(ny)} m`);
        x = startX = nx; y = startY = ny; controlX = null;
        command = relative ? 'l' : 'L';
        break;
      }
      case 'L': line(read() + ox, read() + oy); break;
      case 'H': line(read() + ox, y); break;
      case 'V': line(x, read() + oy); break;
      case 'C': { const v = [read() + ox, read() + oy, read() + ox, read() + oy, read() + ox, read() + oy]; curve(...v); break; }
      case 'S': {
        const x1 = controlX === null ? x : 2 * x - controlX;
        const y1 = controlX === null ? y : 2 * y - controlY;
        const v = [read() + ox, read() + oy, read() + ox, read() + oy];
        curve(x1, y1, ...v);
        break;
      }
      case 'A': { for (let skip = 0; skip < 5; skip++) read(); line(read() + ox, read() + oy); break; }
      case 'Q': { read(); read(); line(read() + ox, read() + oy); break; }
      case 'T': line(read() + ox, read() + oy); break;
      case 'Z': canvas.push('h'); x = startX; y = startY; controlX = null; break;
      default: index++;
    }
    if (command.toUpperCase() === 'Z' && hasNumber()) command = '';
  }
}

function drawNode(canvas, node, position, ports, icons) {
  const device = node.device;
  const { x, y } = position;
  canvas.fill(theme.nodeFill).stroke(theme.nodeStroke).lineWidth(1).roundedRect(x, y, NODE_WIDTH, NODE_HEIGHT, 12).push('B');
  canvas.fill(theme.iconFill).roundedRect(x + 13, y + 11, 26, 26, 7).push('f');
  canvas.push('q').push(`1 0 0 1 ${number(x + 17)} ${number(y + 15)} cm 0.75 0 0 0.75 0 0 cm`)
    .stroke(theme.iconStroke).lineWidth(1.7).push('1 J 1 j');
  iconPath(canvas, icons[iconOf(device)] || icons.devices || '');
  canvas.push('Q');
  const status = ['online', 'offline'].includes(device?.status) ? device.status : 'unknown';
  canvas.fill(theme[status]).ellipse(x + NODE_WIDTH - 16, y + 24, 3, 3).push('f');
  canvas.text(x + 46, y + 27.5, fit(typeOf(device).toUpperCase(), 9.5, NODE_WIDTH - 46 - 28, 'bold', 0.6),
    { size: 9.5, font: 'bold', color: theme.type, spacing: 0.6 });
  canvas.text(x + 13, y + 56, fit(nameOf(device), 13, NODE_WIDTH - 26, 'bold'), { size: 13, font: 'bold', color: theme.name });
  canvas.text(x + 13, y + 71, fit(nodeLocation(device), 10, NODE_WIDTH - 26), { size: 10, color: theme.location });
  const unique = uniquePorts(ports);
  let chipX = x + 13;
  const chipY = y + 82;
  const chip = (label, color, maxWidth = 64) => {
    const text = fit(label, 9, maxWidth, 'mono');
    const width = textWidth(text, 9, 'mono') + 10;
    canvas.fill(theme.portFill).stroke(theme.portStroke).lineWidth(1).roundedRect(chipX, chipY, width, 16, 4).push('B');
    canvas.text(chipX + 5, chipY + 11.5, text, { size: 9, font: 'mono', color });
    chipX += width + 4;
  };
  if (!unique.length) chip('No port label', theme.noPort, 90);
  unique.slice(0, 3).forEach((port) => chip(port, theme.portText));
  if (unique.length > 3) chip(`+${unique.length - 3}`, theme.portText);
}

function buildContent(view, { title, subtitle, icons }) {
  const positions = view.nodes.map((node) => view.positions.get(node.id)).filter(Boolean);
  const minX = Math.min(...positions.map((position) => position.x)) - MARGIN;
  const minY = Math.min(...positions.map((position) => position.y)) - MARGIN;
  const maxX = Math.max(...positions.map((position) => position.x + NODE_WIDTH)) + MARGIN + 60;
  const maxY = Math.max(...positions.map((position) => position.y + NODE_HEIGHT)) + MARGIN;
  const diagramWidth = maxX - minX;
  const width = Math.max(MIN_PAGE_WIDTH, diagramWidth);
  const height = HEADER + (maxY - minY);
  const offsetX = (width - diagramWidth) / 2 - minX;
  const offsetY = HEADER - minY;
  const canvas = new Canvas();

  canvas.fill(theme.page).push(`0 0 ${number(width)} ${number(height)} re f`);
  canvas.stroke(theme.grid).lineWidth(1);
  for (let gx = 24; gx < width; gx += 24) canvas.push(`${gx} ${HEADER} m ${gx} ${number(height)} l S`);
  for (let gy = HEADER + 24; gy < height; gy += 24) canvas.push(`0 ${gy} m ${number(width)} ${gy} l S`);
  canvas.fill(theme.header).push(`0 0 ${number(width)} ${HEADER} re f`);
  canvas.stroke(theme.rule).lineWidth(1).push(`0 ${HEADER - 0.5} m ${number(width)} ${HEADER - 0.5} l S`);
  canvas.text(28, 32, 'PATCHNEST  ·  NETWORK TOPOLOGY', { size: 9.5, font: 'bold', color: theme.eyebrow, spacing: 1.4 });
  const pills = [`${view.nodes.length} ${view.nodes.length === 1 ? 'DEVICE' : 'DEVICES'}`, `${view.links.length} ${view.links.length === 1 ? 'LINK' : 'LINKS'}`];
  let pillRight = width - 28;
  const pillWidths = pills.map((label) => textWidth(label, 10, 'bold') + label.length * 0.6 + 26);
  const reserved = pillWidths.reduce((sum, value) => sum + value + 8, 0);
  canvas.text(28, 60, fit(title, 24, width - 56 - reserved, 'bold'), { size: 24, font: 'bold', color: theme.title });
  canvas.text(28, 82, fit(subtitle, 11.5, width - 56 - reserved), { size: 11.5, color: theme.subtitle });
  [...pills].reverse().forEach((label, reverseIndex) => {
    const pillWidth = pillWidths[pills.length - 1 - reverseIndex];
    pillRight -= pillWidth;
    canvas.fill(theme.pillFill).stroke(theme.pillStroke).lineWidth(1).roundedRect(pillRight, 40, pillWidth, 28, 14).push('B');
    canvas.text(pillRight + 13, 58, label, { size: 10, font: 'bold', color: theme.pillText, spacing: 0.6 });
    pillRight -= 8;
  });

  canvas.push('q').push(`1 0 0 1 ${number(offsetX)} ${number(offsetY)} cm`).push('1 J 1 j');
  const wires = view.links.flatMap((link) => {
    const from = view.positions.get(link.fromId);
    const to = view.positions.get(link.toId);
    if (!from || !to) return [];
    const [x0, y0, x1, y1, x2, y2, x3, y3] = topologyWirePath(from, to, link.offset).points;
    return [{ color: colorOf(link.cable),
      curve: `${number(x0)} ${number(y0)} m ${number(x1)} ${number(y1)} ${number(x2)} ${number(y2)} ${number(x3)} ${number(y3)} c S` }];
  });
  for (const wire of wires) canvas.stroke(mix(wire.color, theme.page, 0.72)).lineWidth(7).push(wire.curve);
  for (const wire of wires) canvas.stroke(wire.color).lineWidth(2.5).push(wire.curve);
  for (const node of view.nodes) {
    const position = view.positions.get(node.id);
    if (position) drawNode(canvas, node, position, view.linkedPorts.get(node.id) || [], icons);
  }
  canvas.push('Q');
  return { content: canvas.ops.join('\n'), width, height };
}

function pdfDate(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

/** Builds a single-page vector PDF of the arranged topology and returns its bytes. */
export function topologyPdfBytes(view, { title = 'Network topology', subtitle = '', icons = {}, createdAt = new Date() } = {}) {
  if (!view?.nodes?.length) throw new Error('There is nothing on the map to export yet.');
  const { content, width, height } = buildContent(view, { title, subtitle, icons });
  const scale = Math.min(PX_TO_PT, MAX_PAGE_PT / width, MAX_PAGE_PT / height);
  const pageWidth = number(width * scale);
  const pageHeight = number(height * scale);
  const stream = `${number(scale)} 0 0 ${number(-scale)} 0 ${pageHeight} cm\n${content}`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    `<< /Title ${pdfString(`${title}${subtitle ? ` - ${subtitle}` : ''}`)} /Producer (Patchnest) /Creator (Patchnest) /CreationDate (${pdfDate(createdAt)}) >>`,
  ];
  let output = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(output.length);
    output += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = output.length;
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const bytes = new Uint8Array(output.length);
  for (let index = 0; index < output.length; index++) bytes[index] = output.charCodeAt(index) & 0xff;
  return bytes;
}

export function downloadTopologyPdf(view, options = {}) {
  const bytes = topologyPdfBytes(view, options);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = options.filename || 'patchnest-topology.pdf';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
