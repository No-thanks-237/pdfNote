export const PAD_TOP_FRAC = 0.08;
export const PAD_BOT_FRAC = 0.06;

export function hexToRgb01(hex) {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean;
  const num = parseInt(full, 16);
  return {
    r: ((num >> 16) & 255) / 255,
    g: ((num >> 8) & 255) / 255,
    b: (num & 255) / 255,
  };
}

export function rgb01ToCss(c) {
  return `rgb(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)})`;
}

export function rgb01ToHex(c) {
  const h = (n) => Math.round(Math.max(0, Math.min(1, n)) * 255).toString(16).padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

export function normalizeQuote(str) {
  return (str || '').replace(/\s+/g, ' ').trim();
}

export function toInnerRect(clientRect, innerBox) {
  return {
    left: clientRect.left - innerBox.left,
    top: clientRect.top - innerBox.top,
    right: clientRect.right - innerBox.left,
    bottom: clientRect.bottom - innerBox.top,
  };
}

/** Merge fragmented client rects belonging to the same line into clean strips. */
export function mergeLineRects(rects) {
  const valid = rects.filter((r) => r.right - r.left >= 0.5 && r.bottom - r.top >= 0.5);
  const merged = [];
  for (const r of valid) {
    const rH = r.bottom - r.top;
    const hit = merged.find((m) => {
      const mH = m.bottom - m.top;
      const overlapY = Math.min(m.bottom, r.bottom) - Math.max(m.top, r.top);
      const sameLine = overlapY > 0 && overlapY >= Math.min(mH, rH) * 0.5;
      const touchesX = r.left <= m.right + 2 && m.left <= r.right + 2;
      return sameLine && touchesX;
    });
    if (!hit) {
      merged.push({ ...r });
    } else {
      hit.left = Math.min(hit.left, r.left);
      hit.top = Math.min(hit.top, r.top);
      hit.right = Math.max(hit.right, r.right);
      hit.bottom = Math.max(hit.bottom, r.bottom);
    }
  }
  return merged;
}

export function pageInnerBox(pageEl) {
  const rect = pageEl.getBoundingClientRect();
  return {
    left: rect.left + pageEl.clientLeft,
    top: rect.top + pageEl.clientTop,
    width: pageEl.clientWidth || rect.width,
    height: pageEl.clientHeight || rect.height,
  };
}

export function rectToPdfBox(localRect, innerBox, viewport) {
  const sx = viewport.width / innerBox.width;
  const sy = viewport.height / innerBox.height;
  const [x1, y1] = viewport.convertToPdfPoint(localRect.left * sx, localRect.top * sy);
  const [x2, y2] = viewport.convertToPdfPoint(localRect.right * sx, localRect.bottom * sy);
  return {
    left: Math.min(x1, x2),
    bottom: Math.min(y1, y2),
    right: Math.max(x1, x2),
    top: Math.max(y1, y2),
  };
}

export function buildPdfHighlightGeometry(localRects, innerBox, viewport) {
  const quads = localRects.map((r) => {
    const h = r.bottom - r.top;
    const padded = {
      left: r.left,
      top: r.top - h * PAD_TOP_FRAC,
      right: r.right,
      bottom: r.bottom + h * PAD_BOT_FRAC,
    };
    return rectToPdfBox(padded, innerBox, viewport);
  });

  const quadPoints = [];
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;

  for (const q of quads) {
    // PDF.js / Acrobat QuadPoints order: TL, TR, BL, BR
    quadPoints.push(q.left, q.top, q.right, q.top, q.left, q.bottom, q.right, q.bottom);
    if (q.left < minX) minX = q.left;
    if (q.bottom < minY) minY = q.bottom;
    if (q.right > maxX) maxX = q.right;
    if (q.top > maxY) maxY = q.top;
  }

  // Percentage rects relative to the page's padding box (survives zoom & resize!)
  const pctRects = localRects.map((r) => {
    const h = r.bottom - r.top;
    const top = r.top - h * PAD_TOP_FRAC;
    const bot = r.bottom + h * PAD_BOT_FRAC;
    return {
      left: (r.left / innerBox.width) * 100,
      top: (top / innerBox.height) * 100,
      width: ((r.right - r.left) / innerBox.width) * 100,
      height: ((bot - top) / innerBox.height) * 100,
    };
  });

  return {
    quadPoints,
    quads,
    box: { left: minX, bottom: minY, right: maxX, top: maxY },
    pctRects,
  };
}

export function rectIntersects(a, b, tol = 2) {
  return (
    a.left <= b.right + tol &&
    a.right + tol >= b.left &&
    a.bottom <= b.top + tol &&
    a.top + tol >= b.bottom
  );
}

export function geomMatches(geom, pointBox) {
  if (!geom) return false;
  if (!geom.quads || geom.quads.length === 0) return rectIntersects(geom.box, pointBox);
  return geom.quads.some((q) => rectIntersects(q, pointBox));
}

export function geomArea(geom) {
  const list = geom.quads && geom.quads.length > 0 ? geom.quads : [geom.box];
  return list.reduce(
    (s, r) => s + Math.max(0, r.right - r.left) * Math.max(0, r.top - r.bottom),
    0
  );
}
