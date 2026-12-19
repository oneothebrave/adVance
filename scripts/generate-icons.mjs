import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Signed distance to axis-aligned rounded box centered at (cx, cy) with half-sizes (hx, hy)
function sdRoundedBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - (hx - r);
  const qy = Math.abs(py - cy) - (hy - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

// Signed distance to a triangle (positive outside, negative inside), supports corner rounding via offset
function sdTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const e0x = bx - ax;
  const e0y = by - ay;
  const e1x = cx - bx;
  const e1y = cy - by;
  const e2x = ax - cx;
  const e2y = ay - cy;

  const v0x = px - ax;
  const v0y = py - ay;
  const v1x = px - bx;
  const v1y = py - by;
  const v2x = px - cx;
  const v2y = py - cy;

  const t0 = Math.max(0, Math.min(1, (v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y)));
  const t1 = Math.max(0, Math.min(1, (v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y)));
  const t2 = Math.max(0, Math.min(1, (v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y)));

  const pq0x = v0x - e0x * t0;
  const pq0y = v0y - e0y * t0;
  const pq1x = v1x - e1x * t1;
  const pq1y = v1y - e1y * t1;
  const pq2x = v2x - e2x * t2;
  const pq2y = v2y - e2y * t2;

  const s = Math.sign(e0x * e2y - e0y * e2x) || 1;
  const d0 = pq0x * pq0x + pq0y * pq0y;
  const d1 = pq1x * pq1x + pq1y * pq1y;
  const d2 = pq2x * pq2x + pq2y * pq2y;
  const c0 = s * (v0x * e0y - v0y * e0x);
  const c1 = s * (v1x * e1y - v1y * e1x);
  const c2 = s * (v2x * e2y - v2y * e2x);

  const minDistSq = Math.min(d0, d1, d2);
  const minSide = Math.min(c0, c1, c2);
  return -Math.sqrt(minDistSq) * (minSide >= 0 ? 1 : -1);
}

// Smooth union for blending bowl body + foot cleanly
function smin(a, b, k) {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

// Precompute densely sampled tapered quadratic Bezier capsules for the leaping skip arc
function buildTaperedArcSegments(p0, p1, p2, rStart, rEnd, steps = 64) {
  const segs = [];
  const evalPt = (t) => {
    const u = 1 - t;
    return {
      x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
      y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
      // Smooth nonlinear taper: sharp dynamic tail widening into bold skip shaft
      r: rStart + (rEnd - rStart) * Math.pow(t, 0.72),
    };
  };

  let prev = evalPt(0);
  for (let i = 1; i <= steps; i++) {
    const curr = evalPt(i / steps);
    const dx = curr.x - prev.x;
    const dy = curr.y - prev.y;
    const lenSq = dx * dx + dy * dy;
    segs.push({
      ax: prev.x,
      ay: prev.y,
      bx: curr.x,
      by: curr.y,
      dx,
      dy,
      lenSq,
      ra: prev.r,
      rb: curr.r,
    });
    prev = curr;
  }
  return segs;
}

function insideTaperedArc(px, py, segs) {
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const t = Math.max(0, Math.min(1, ((px - s.ax) * s.dx + (py - s.ay) * s.dy) / s.lenSq));
    const cx = s.ax + s.dx * t;
    const cy = s.ay + s.dy * t;
    const r = s.ra + (s.rb - s.ra) * t;
    const ex = px - cx;
    const ey = py - cy;
    if (ex * ex + ey * ey <= r * r) {
      return true;
    }
  }
  return false;
}

function getOpticalConfig(size) {
  const isSmall = size <= 24;
  return {
    // Squircle container
    margin: isSmall ? 0.02 : 0.04,
    cornerRadius: isSmall ? 0.22 : 0.225,
    // Rice bowl (centered slightly left of center for optical balance against right skip-bar)
    bowlCx: 0.495,
    // At 16px, snap riceBaseY (8/16=0.50) & rimTop (9/16=0.5625) to exact pixel rows for zero gray blur
    rimTop: isSmall ? 0.5625 : 0.562,
    rimCornerR: isSmall ? 0.012 : 0.016,
    bowlHalfW: isSmall ? 0.275 : 0.265,
    bowlBottomY: isSmall ? 0.80 : 0.79,
    footHalfW: isSmall ? 0.14 : 0.13,
    footBottomY: isSmall ? 0.84 : 0.828,
    // Crisp dark horizontal gap separating rice dome from bowl rim
    riceBaseY: isSmall ? 0.50 : 0.526,
    riceHalfW: isSmall ? 0.24 : 0.232,
    riceHeight: isSmall ? 0.155 : 0.150,
    // Vaulting amber-gold arc -> play triangle + skip bar (balanced ~0.125 left/right margins)
    arcP0: isSmall ? { x: 0.14, y: 0.555 } : { x: 0.165, y: 0.552 },
    arcP1: isSmall ? { x: 0.25, y: 0.20 } : { x: 0.275, y: 0.235 },
    arcP2: isSmall ? { x: 0.59, y: 0.26 } : { x: 0.642, y: 0.272 },
    arcStartR: isSmall ? 0.018 : 0.0085,
    arcEndR: isSmall ? 0.044 : 0.0345,
    // Play triangle (▶)
    triLeftX: isSmall ? 0.57 : 0.635,
    triRightX: isSmall ? 0.72 : 0.758,
    triCenterY: isSmall ? 0.26 : 0.272,
    triHalfH: isSmall ? 0.105 : 0.088,
    triCornerR: isSmall ? 0.01 : 0.014,
    // Vertical skip bar (|) — snapped cleanly to pixel column 13..14 at 16px with clear gap from ▶
    barCenterX: isSmall ? 0.84375 : 0.808,
    barHalfW: isSmall ? 0.033 : 0.025,
    barHalfH: isSmall ? 0.105 : 0.088,
    barCornerR: isSmall ? 0.007 : 0.009,
    samples: size <= 24 ? 8 : size <= 64 ? 6 : 4,
  };
}

function hitRiceBowlPart(px, py, cfg) {
  const dx = px - cfg.bowlCx;

  // 1. Rice dome (upper semi-ellipse above riceBaseY) -> pure white
  if (py <= cfg.riceBaseY && py >= cfg.riceBaseY - cfg.riceHeight - 0.01) {
    const ex = dx / cfg.riceHalfW;
    const ey = (cfg.riceBaseY - py) / cfg.riceHeight;
    if (ex * ex + ey * ey <= 1.0) {
      return "rice";
    }
  }

  // 2. Bowl body (semi-elliptical cup starting cleanly at rimTop with soft rounded rim corners) -> Bilibili Sakura Pink
  if (py >= cfg.rimTop && py <= cfg.footBottomY + 0.01) {
    const bowlRx = cfg.bowlHalfW;
    const bowlRy = cfg.bowlBottomY - cfg.rimTop;
    const ny = (py - cfg.rimTop) / bowlRy;
    const nx = dx / bowlRx;

    // Superellipse fullness (power 2.15) gives authentic porcelain bowl silhouette
    const bowlDist =
      Math.pow(Math.pow(Math.abs(nx), 2.15) + Math.pow(Math.max(0, ny), 2.15), 1 / 2.15) - 1.0;
    const euclidBowl = bowlDist * Math.min(bowlRx, bowlRy);

    // Softly round the top-left & top-right rim corners via smooth intersection with top half-plane
    const rLip = cfg.rimCornerR;
    const topClip = cfg.rimTop + rLip - py;
    const dBowl =
      Math.hypot(Math.max(euclidBowl + rLip, 0), Math.max(topClip, 0)) +
      Math.min(Math.max(euclidBowl + rLip, topClip), 0) -
      rLip;

    // Foot ring smoothly joined to the bottom of the bowl
    const footCy = (cfg.bowlBottomY - 0.028 + cfg.footBottomY) * 0.5;
    const footHy = (cfg.footBottomY - (cfg.bowlBottomY - 0.028)) * 0.5;
    const dFoot = sdRoundedBox(px, py, cfg.bowlCx, footCy, cfg.footHalfW, footHy, 0.014);

    if (smin(dBowl, dFoot, 0.022) <= 0) {
      return "bowl";
    }
  }

  return null;
}

function renderIcon(size) {
  const cfg = getOpticalConfig(size);
  const rgba = Buffer.alloc(size * size * 4);
  const samples = cfg.samples;

  const arcSegs = buildTaperedArcSegments(
    cfg.arcP0,
    cfg.arcP1,
    cfg.arcP2,
    cfg.arcStartR,
    cfg.arcEndR,
    64,
  );

  // Inset triangle vertices inward by triCornerR so adding corner rounding preserves exact outer bounds
  const triInset = cfg.triCornerR;
  const triAx = cfg.triLeftX + triInset;
  const triAy = cfg.triCenterY - cfg.triHalfH + triInset * 1.45;
  const triBx = cfg.triLeftX + triInset;
  const triBy = cfg.triCenterY + cfg.triHalfH - triInset * 1.45;
  const triCx = cfg.triRightX - triInset * 1.55;
  const triCy = cfg.triCenterY;

  const halfBox = 0.5 - cfg.margin;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const nx = (x + (sx + 0.5) / samples) / size;
          const ny = (y + (sy + 0.5) / samples) / size;

          const dBg = sdRoundedBox(nx, ny, 0.5, 0.5, halfBox, halfBox, cfg.cornerRadius);
          if (dBg > 0) {
            continue;
          }

          // Bilibili Sakura Pink background (#FF80A7 -> #FB7299 -> #E85683)
          const sheenDist = Math.hypot((nx - 0.18) * 1.05, (ny - 0.14) * 1.05);
          const sheen = Math.max(0, 1 - sheenDist * 1.05);
          const sheenCurve = sheen * sheen * 0.85;
          const diag = 0.45 * nx + 0.55 * ny;
          const smallDepth = size <= 24 ? 10 : 0;
          let r = Math.min(255, Math.round(254 - 18 * diag + 10 * sheenCurve));
          let g = Math.max(0, Math.round(124 - smallDepth - 30 * diag + 26 * sheenCurve));
          let b = Math.max(0, Math.round(162 - smallDepth - 24 * diag + 22 * sheenCurve));

          // Subtle top-left inner rim light on larger icons
          if (size >= 48 && dBg > -0.014) {
            const rimFactor = Math.max(0, 1 - (nx + ny) * 0.85) * 0.45;
            r = Math.min(255, Math.round(r + 40 * rimFactor));
            g = Math.min(255, Math.round(g + 95 * rimFactor));
            b = Math.min(255, Math.round(b + 80 * rimFactor));
          }

          // Layer 1: Pure crisp white rice dome + Bilibili Blue (#00AEEC) ceramic bowl body
          const bowlPart = hitRiceBowlPart(nx, ny, cfg);
          if (bowlPart === "rice") {
            r = 255;
            g = 255;
            b = 255;
          } else if (bowlPart === "bowl") {
            const tBowl = Math.max(
              0,
              Math.min(1, (ny - cfg.rimTop) / Math.max(0.01, cfg.footBottomY - cfg.rimTop)),
            );
            const smallBlueDepth = size <= 24 ? 14 : 0;
            // Vivid Bilibili Blue (#1BC0FA rim -> #00AEEC mid -> #0092D6 foot)
            r = Math.max(0, Math.round(26 * (1 - tBowl)));
            g = Math.max(0, Math.round(192 - smallBlueDepth - 44 * tBowl));
            b = Math.max(0, Math.round(250 - smallBlueDepth - 34 * tBowl));
          }

          // Layer 2: Bilibili Sakura Pink sweeping vault arc + video skip glyph (▶|)
          let inSkipGlyph = false;
          if (nx >= 0.12 && nx <= 0.79 && ny >= 0.14 && ny <= 0.60) {
            if (insideTaperedArc(nx, ny, arcSegs)) {
              inSkipGlyph = true;
            }
          }
          if (!inSkipGlyph && nx >= cfg.triLeftX - 0.02 && nx <= cfg.triRightX + 0.02) {
            if (
              sdTriangle(nx, ny, triAx, triAy, triBx, triBy, triCx, triCy) - cfg.triCornerR <=
              0
            ) {
              inSkipGlyph = true;
            }
          }
          if (!inSkipGlyph) {
            if (
              sdRoundedBox(
                nx,
                ny,
                cfg.barCenterX,
                cfg.triCenterY,
                cfg.barHalfW,
                cfg.barHalfH,
                cfg.barCornerR,
              ) <= 0
            ) {
              inSkipGlyph = true;
            }
          }

          if (inSkipGlyph) {
            // Vivid Bilibili Blue gradient (#1CC0FA -> #00AEEC -> #0095D9)
            const tBlue = Math.max(0, Math.min(1, (nx - 0.16) / 0.7));
            const smallBlueBoost = size <= 24 ? 16 : 0;
            r = Math.max(0, Math.round(24 * (1 - tBlue)));
            g = Math.max(0, Math.round(190 - smallBlueBoost - 30 * tBlue - 10 * Math.max(0, ny - 0.25)));
            b = Math.max(0, Math.round(250 - smallBlueBoost - 24 * tBlue));
          }

          rAcc += r;
          gAcc += g;
          bAcc += b;
          aAcc += 255;
        }
      }

      const totalSamples = samples * samples;
      const alpha = Math.round(aAcc / totalSamples);
      const offset = (y * size + x) * 4;
      if (alpha > 0) {
        const hitSamples = aAcc / 255;
        rgba[offset] = Math.round(rAcc / hitSamples);
        rgba[offset + 1] = Math.round(gAcc / hitSamples);
        rgba[offset + 2] = Math.round(bAcc / hitSamples);
        rgba[offset + 3] = alpha;
      }
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

const iconsDir = path.resolve(process.argv[2] || "icons");
fs.mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 48, 128]) {
  const outPath = path.join(iconsDir, `icon${size}.png`);
  fs.writeFileSync(outPath, renderIcon(size));
  console.log(`Generated ${outPath}`);
}
