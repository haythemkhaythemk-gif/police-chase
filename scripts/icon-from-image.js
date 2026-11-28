// Converts the supplied cinematic PNG artwork into a Windows multi-size ICO.
// Usage: node scripts/icon-from-image.js [source.png]
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { encodePng, encodeIco } = require('./icon-format');

const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'assets');
const SOURCE = process.argv[2]
  || path.join(ASSETS, 'icon-source.png');

function decodePng(buffer) {
  if (buffer.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Not a PNG file.');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idat = [];
  while (pos < buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const data = buffer.slice(pos + 8, pos + 8 + length);
    pos += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('Only 8-bit non-interlaced PNGs are supported.');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!channels) throw new Error(`Unsupported PNG color type ${colorType}.`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const scanlines = Buffer.alloc(height * stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor];
    cursor += 1;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[cursor + x];
      const left = x >= channels ? scanlines[y * stride + x - channels] : 0;
      const up = y > 0 ? scanlines[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? scanlines[(y - 1) * stride + x - channels] : 0;
      let decoded;
      switch (filter) {
        case 0: decoded = value; break;
        case 1: decoded = value + left; break;
        case 2: decoded = value + up; break;
        case 3: decoded = value + Math.floor((left + up) / 2); break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          decoded = value + predictor;
          break;
        }
        default: throw new Error(`Unsupported PNG filter ${filter}.`);
      }
      scanlines[y * stride + x] = decoded & 0xff;
    }
    cursor += stride;
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    if (channels === 1) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = scanlines[i];
      rgba[i * 4 + 3] = 255;
    } else if (channels === 3) {
      rgba[i * 4] = scanlines[i * 3];
      rgba[i * 4 + 1] = scanlines[i * 3 + 1];
      rgba[i * 4 + 2] = scanlines[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    } else {
      rgba.set(scanlines.slice(i * 4, i * 4 + 4), i * 4);
    }
  }
  return { width, height, rgba };
}

function resize(source, size) {
  const out = new Uint8Array(size * size * 4);
  const { width, height, rgba } = source;
  const ratioX = width / size;
  const ratioY = height / size;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const x0 = Math.floor(x * ratioX);
      const x1 = Math.min(width, Math.ceil((x + 1) * ratioX));
      const y0 = Math.floor(y * ratioY);
      const y1 = Math.min(height, Math.ceil((y + 1) * ratioY));
      let r = 0; let g = 0; let b = 0; let a = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const index = (sy * width + sx) * 4;
          const alpha = rgba[index + 3] / 255;
          r += rgba[index] * alpha;
          g += rgba[index + 1] * alpha;
          b += rgba[index + 2] * alpha;
          a += alpha;
          count += 1;
        }
      }
      const index = (y * size + x) * 4;
      out[index] = a ? Math.round(r / a) : 0;
      out[index + 1] = a ? Math.round(g / a) : 0;
      out[index + 2] = a ? Math.round(b / a) : 0;
      out[index + 3] = Math.round((a / Math.max(1, count)) * 255);
    }
  }
  return out;
}

function main() {
  const sourcePath = path.resolve(SOURCE);
  if (!fs.existsSync(sourcePath)) {
    console.error(`Source image not found: ${sourcePath}`);
    process.exit(1);
  }
  fs.mkdirSync(ASSETS, { recursive: true });
  const image = decodePng(fs.readFileSync(sourcePath));
  if (image.width !== image.height) throw new Error('The icon source should be square.');
  fs.copyFileSync(sourcePath, path.join(ASSETS, 'icon-source.png'));

  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const entries = sizes.map((size) => ({ size, data: encodePng(size, resize(image, size)) }));
  fs.writeFileSync(path.join(ASSETS, 'icon.ico'), encodeIco(entries));
  fs.writeFileSync(path.join(ASSETS, 'icon.png'), entries[entries.length - 1].data);
  console.log(`Wrote icon.ico with ${sizes.join(', ')} px sizes from ${path.basename(sourcePath)}.`);
}

main();
