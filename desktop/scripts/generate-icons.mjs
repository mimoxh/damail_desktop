import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const outDir = path.resolve(import.meta.dirname, '..', 'src-tauri', 'icons');
mkdirSync(outDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Signed distance to a rounded rectangle centered at (cx, cy) with half-extents (hx, hy) and radius r
function sdRoundRect(px, py, cx, cy, hx, hy, r) {
  const dx = Math.abs(px - cx) - (hx - r);
  const dy = Math.abs(py - cy) - (hy - r);
  const out = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return out + inside - r;
}

// Distance from point (px, py) to segment (ax, ay)-(bx, by)
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

// Matches website/public/favicon.svg (64x64 viewBox):
// - Rounded square 0..64 rx=18, linear gradient #5a9bff -> #1677ff
// - White envelope rect x=14 y=19 w=36 h=26 rx=5
// - Blue V-stroke M16 22.5 L32 34 L48 22.5 stroke-width=3.2 round
function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 4;
  const inv = 1 / samples;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = ((x + (sx + 0.5) * inv) / size) * 64;
          const v = ((y + (sy + 0.5) * inv) / size) * 64;

          const bgDist = sdRoundRect(u, v, 32, 32, 31.5, 31.5, 18);
          if (bgDist > 0) continue;

          // Linear gradient from (0,0) #5a9bff (90,155,255) to (64,64) #1677ff (22,119,255)
          const t = Math.max(0, Math.min(1, (u + v) / 128));
          let r = 90 + (22 - 90) * t;
          let g = 155 + (119 - 155) * t;
          let b = 255;

          const envDist = sdRoundRect(u, v, 32, 32, 18, 13, 5);
          if (envDist <= 0) {
            r = 255;
            g = 255;
            b = 255;

            const d1 = sdSegment(u, v, 16, 22.5, 32, 34);
            const d2 = sdSegment(u, v, 32, 34, 48, 22.5);
            if (Math.min(d1, d2) <= 1.75) {
              r = 22;
              g = 119;
              b = 255;
            }
          }

          rSum += r;
          gSum += g;
          bSum += b;
          aSum += 255;
        }
      }

      const idx = (y * size + x) * 4;
      const totalSamples = samples * samples;
      if (aSum > 0) {
        const covered = aSum / 255;
        rgba[idx] = Math.round(rSum / covered);
        rgba[idx + 1] = Math.round(gSum / covered);
        rgba[idx + 2] = Math.round(bSum / covered);
        rgba[idx + 3] = Math.round(aSum / totalSamples);
      }
    }
  }
  return encodePng(size, size, rgba);
}

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;
  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

const png16 = renderIcon(16);
const png32 = renderIcon(32);
const png48 = renderIcon(48);
const png64 = renderIcon(64);
const png128 = renderIcon(128);
const png256 = renderIcon(256);
const png512 = renderIcon(512);
const png1024 = renderIcon(1024);

writeFileSync(path.join(outDir, '32x32.png'), png32);
writeFileSync(path.join(outDir, '128x128.png'), png128);
writeFileSync(path.join(outDir, '128x128@2x.png'), png256);
writeFileSync(path.join(outDir, 'icon.png'), png256);
writeFileSync(
  path.join(outDir, 'icon.ico'),
  encodeIco([
    { size: 16, png: png16 },
    { size: 32, png: png32 },
    { size: 48, png: png48 },
    { size: 256, png: png256 },
  ]),
);

if (process.platform === 'darwin') {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'damail-iconset-'));
  const iconsetDir = path.join(tmpRoot, 'DaMail.iconset');
  mkdirSync(iconsetDir, { recursive: true });
  try {
    const icnsEntries = [
      ['icon_16x16.png', png16],
      ['icon_16x16@2x.png', png32],
      ['icon_32x32.png', png32],
      ['icon_32x32@2x.png', png64],
      ['icon_128x128.png', png128],
      ['icon_128x128@2x.png', png256],
      ['icon_256x256.png', png256],
      ['icon_256x256@2x.png', png512],
      ['icon_512x512.png', png512],
      ['icon_512x512@2x.png', png1024],
    ];
    for (const [name, data] of icnsEntries) {
      writeFileSync(path.join(iconsetDir, name), data);
    }
    execFileSync('/usr/bin/iconutil', [
      '-c',
      'icns',
      iconsetDir,
      '-o',
      path.join(outDir, 'icon.icns'),
    ]);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('Generated DaMail Desktop icons in', outDir);
