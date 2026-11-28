// Generates assets/icon.ico (Windows, multi-size) and assets/icon.png.
// Pure Node: no image libraries are required, so the icon can be regenerated
// on any machine that can build the project.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');
const MASTER = 512;
const pixels = new Float64Array(MASTER * MASTER * 4);

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const smooth = (distance) => clamp(0.5 - distance, 0, 1);

function blend(x, y, color, coverage) {
  if (coverage <= 0 || x < 0 || y < 0 || x >= MASTER || y >= MASTER) return;
  const index = (y * MASTER + x) * 4;
  const alpha = coverage * color[3];
  const oldAlpha = pixels[index + 3];
  const outAlpha = alpha + oldAlpha * (1 - alpha);
  for (let channel = 0; channel < 3; channel += 1) {
    const value = color[channel] * alpha + pixels[index + channel] * oldAlpha * (1 - alpha);
    pixels[index + channel] = outAlpha > 0 ? value / outAlpha : 0;
  }
  pixels[index + 3] = outAlpha;
}

function roundedRect(x0, y0, x1, y1, radius, color) {
  for (let y = Math.floor(y0 - 1); y <= Math.ceil(y1 + 1); y += 1) {
    for (let x = Math.floor(x0 - 1); x <= Math.ceil(x1 + 1); x += 1) {
      const dx = Math.max(x0 + radius - x, 0, x - (x1 - radius));
      const dy = Math.max(y0 + radius - y, 0, y - (y1 - radius));
      let distance;
      if (dx === 0 && dy === 0) distance = -radius;
      else if (dx > 0 && dy > 0) distance = Math.hypot(dx, dy) - radius;
      else distance = Math.max(dx, dy) - radius;
      blend(x, y, color, smooth(distance));
    }
  }
}

function circle(cx, cy, radius, color, inner = null) {
  for (let y = Math.floor(cy - radius - 2); y <= Math.ceil(cy + radius + 2); y += 1) {
    for (let x = Math.floor(cx - radius - 2); x <= Math.ceil(cx + radius + 2); x += 1) {
      const distance = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const coverage = smooth(radius - distance);
      if (coverage <= 0) continue;
      const source = inner
        ? color.map((channel, index) => channel + (inner[index] - channel) * clamp((cy + radius - y) / (radius * 2), 0, 1))
        : color;
      blend(x, y, source, coverage);
    }
  }
}

function segment(ax, ay, bx, by, width, color) {
  const vx = bx - ax;
  const vy = by - ay;
  const lengthSquared = vx * vx + vy * vy;
  for (let y = Math.floor(Math.min(ay, by) - width); y <= Math.ceil(Math.max(ay, by) + width); y += 1) {
    for (let x = Math.floor(Math.min(ax, bx) - width); x <= Math.ceil(Math.max(ax, bx) + width); x += 1) {
      const t = lengthSquared ? clamp(((x - ax) * vx + (y - ay) * vy) / lengthSquared, 0, 1) : 0;
      const distance = Math.hypot(x - ax - t * vx, y - ay - t * vy);
      blend(x, y, color, smooth(width / 2 - distance));
    }
  }
}

function polygon(points, color) {
  const minY = Math.floor(Math.min(...points.map((p) => p[1])));
  const maxY = Math.ceil(Math.max(...points.map((p) => p[1])));
  const minX = Math.floor(Math.min(...points.map((p) => p[0])));
  const maxX = Math.ceil(Math.max(...points.map((p) => p[0])));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      let inside = false;
      for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
        const [xi, yi] = points[i];
        const [xj, yj] = points[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      }
      if (inside) blend(x, y, color, 1);
    }
  }
}

function star(cx, cy, outer, inner, points, color) {
  const vertices = [];
  for (let i = 0; i < points * 2; i += 1) {
    const angle = (Math.PI * i) / points - Math.PI / 2;
    const radius = i % 2 === 0 ? outer : inner;
    vertices.push([cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius]);
  }
  polygon(vertices, color);
}

function buildMaster() {
  // Dark rounded tile with a subtle vertical gradient.
  for (let y = 0; y < MASTER; y += 1) {
    const t = y / MASTER;
    const color = [9 + t * 9, 18 + t * 14, 34 + t * 20, 1];
    for (let x = 0; x < MASTER; x += 1) {
      const dx = Math.max(96 - x, 0, x - (MASTER - 96));
      const dy = Math.max(96 - y, 0, y - (MASTER - 96));
      let distance;
      if (dx === 0 && dy === 0) distance = -96;
      else if (dx > 0 && dy > 0) distance = Math.hypot(dx, dy) - 96;
      else distance = Math.max(dx, dy) - 96;
      blend(x, y, color, smooth(distance));
    }
  }
  roundedRect(26, 26, MASTER - 26, MASTER - 26, 88, [58, 96, 150, 0.85]);
  roundedRect(34, 34, MASTER - 34, MASTER - 34, 82, [12, 23, 42, 1]);

  // Motion trail behind the chasing blue ball.
  for (let i = 0; i < 3; i += 1) {
    const offset = i * 34;
    segment(96 + offset, 388 - i * 10, 170 + offset, 344 - i * 8, 12, [46, 142, 255, 0.28 - i * 0.06]);
  }

  // Blue police ball and red criminal ball.
  circle(196, 306, 112, [24, 108, 255, 1], [76, 164, 255, 1]);
  circle(330, 206, 96, [255, 62, 70, 1], [255, 112, 106, 1]);

  // Police badge on the blue ball.
  star(196, 306, 54, 24, 5, [245, 250, 255, 1]);
  circle(196, 306, 12, [26, 96, 220, 1]);

  // Small chevron marker on the red ball.
  segment(306, 218, 330, 186, 11, [255, 255, 255, 0.95]);
  segment(330, 186, 354, 218, 11, [255, 255, 255, 0.95]);

  // Specular highlights.
  circle(162, 270, 17, [255, 255, 255, 0.2]);
  circle(306, 180, 14, [255, 255, 255, 0.18]);
}

function downscale(size) {
  const out = new Uint8Array(size * size * 4);
  const ratio = MASTER / size;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      const y0 = Math.floor(y * ratio);
      const y1 = Math.min(MASTER, Math.ceil((y + 1) * ratio));
      const x0 = Math.floor(x * ratio);
      const x1 = Math.min(MASTER, Math.ceil((x + 1) * ratio));
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const index = (sy * MASTER + sx) * 4;
          const weight = pixels[index + 3];
          r += pixels[index] * weight;
          g += pixels[index + 1] * weight;
          b += pixels[index + 2] * weight;
          a += weight;
        }
      }
      const count = Math.max(1, (x1 - x0) * (y1 - y0));
      const index = (y * size + x) * 4;
      out[index] = clamp(Math.round(r / a || 0), 0, 255);
      out[index + 1] = clamp(Math.round(g / a || 0), 0, 255);
      out[index + 2] = clamp(Math.round(b / a || 0), 0, 255);
      out[index + 3] = clamp(Math.round((a / count) * 255), 0, 255);
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y += 1) {
    const offset = y * (1 + size * 4);
    raw[offset] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * size * 4, size * 4).copy(raw, offset + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function ico(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let offset = 6 + entries.length * 16;
  const directory = [];
  for (const entry of entries) {
    const item = Buffer.alloc(16);
    item[0] = entry.size === 256 ? 0 : entry.size;
    item[1] = entry.size === 256 ? 0 : entry.size;
    item[2] = 0;
    item[3] = 0;
    item.writeUInt16LE(1, 4);
    item.writeUInt16LE(32, 6);
    item.writeUInt32LE(entry.data.length, 8);
    item.writeUInt32LE(offset, 12);
    offset += entry.data.length;
    directory.push(item);
  }
  return Buffer.concat([header, ...directory, ...entries.map((entry) => entry.data)]);
}

function main() {
  fs.mkdirSync(ASSETS, { recursive: true });
  buildMaster();
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const entries = sizes.map((size) => ({ size, data: png(size, downscale(size)) }));
  fs.writeFileSync(path.join(ASSETS, 'icon.ico'), ico(entries));
  fs.writeFileSync(path.join(ASSETS, 'icon.png'), entries[entries.length - 1].data);
  console.log(`Wrote ${path.join(ASSETS, 'icon.ico')} (${entries.length} sizes).`);
}

main();
