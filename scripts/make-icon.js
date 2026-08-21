// Generates the app icon (build/icon.ico, build/icon.png) and a small
// in-GUI badge (renderer/assets/badge.png) from scratch — pure Node,
// no native deps. Draws a stylised 6-petal "sunburst" mark (in the spirit
// of Claude's asterisk mark, not a copy of any Anthropic asset file) on a
// rounded terracotta square.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BG = [217, 119, 87]; // terracotta / "Claude orange"-ish
const FG = [255, 250, 245]; // near-white petals

function makeCRCTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}
const CRC_TABLE = makeCRCTable();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // filter: none
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

// ---- shape ----

function petalCoverage(px, py, size) {
  const cx = size / 2;
  const cy = size / 2;
  const dx = px - cx;
  const dy = py - cy;
  const r = Math.sqrt(dx * dx + dy * dy);
  const R = size * 0.42;
  if (r > R || r < size * 0.02) return 0;
  let theta = Math.atan2(dy, dx);
  if (theta < 0) theta += Math.PI * 2;
  const petalAngle = (Math.PI * 2) / 6;
  let a = theta % petalAngle;
  if (a > petalAngle / 2) a = petalAngle - a; // mirror into [0, petalAngle/2]
  const halfWidthAngle = (petalAngle / 2) * Math.sin((Math.PI * r) / R);
  return a <= halfWidthAngle ? 1 : 0;
}

function renderIcon(size) {
  const SS = 4; // supersample factor for anti-aliasing
  const big = size * SS;
  const rgba = Buffer.alloc(size * size * 4);
  const cornerR = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // rounded-square background coverage (supersampled)
      let bgHits = 0;
      let petalHits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          if (insideRoundedSquare(px, py, size, cornerR)) {
            bgHits++;
            if (petalCoverage(px, py, size)) petalHits++;
          }
        }
      }
      const total = SS * SS;
      const bgCov = bgHits / total;
      const petalCov = petalHits / total;
      const idx = (y * size + x) * 4;
      // composite: background color at bgCov alpha, petals (fg) on top at petalCov
      const a = bgCov;
      const r = FG[0] * petalCov + BG[0] * (1 - petalCov);
      const g = FG[1] * petalCov + BG[1] * (1 - petalCov);
      const b = FG[2] * petalCov + BG[2] * (1 - petalCov);
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = Math.round(a * 255);
    }
  }
  return rgba;
}

function insideRoundedSquare(x, y, size, r) {
  const minX = 0, minY = 0, maxX = size, maxY = size;
  const cx = Math.min(Math.max(x, minX + r), maxX - r);
  const cy = Math.min(Math.max(y, minY + r), maxY - r);
  const dx = x - cx;
  const dy = y - cy;
  if (dx === 0 || dy === 0) return x >= minX && x <= maxX && y >= minY && y <= maxY;
  return dx * dx + dy * dy <= r * r;
}

function buildICO(sizes, pngBuffers) {
  const count = sizes.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const entries = [];
  const datas = [];
  let offset = 6 + 16 * count;
  for (let i = 0; i < count; i++) {
    const size = sizes[i];
    const png = pngBuffers[i];
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    datas.push(png);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...datas]);
}

const outDir = path.join(__dirname, '..', 'build');
fs.mkdirSync(outDir, { recursive: true });
const assetsDir = path.join(__dirname, '..', 'renderer', 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const pngBuffers = icoSizes.map((s) => encodePNG(s, s, renderIcon(s)));
fs.writeFileSync(path.join(outDir, 'icon.ico'), buildICO(icoSizes, pngBuffers));
fs.writeFileSync(path.join(outDir, 'icon.png'), pngBuffers[pngBuffers.length - 1]);

const badgePng = encodePNG(64, 64, renderIcon(64));
fs.writeFileSync(path.join(assetsDir, 'badge.png'), badgePng);

console.log('Icon written to build/icon.ico, build/icon.png, renderer/assets/badge.png');
