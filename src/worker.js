import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFString,
  PDFHexString,
  ParseSpeeds,
  EncryptedPDFError,
} from '@cantoo/pdf-lib';

const QUOTE_KEY = 'StudyPDFQuote';
const PAD_TOP_FRAC = 0.08;
const PAD_BOT_FRAC = 0.06;

const BASE_LOAD_OPTS = {
  parseSpeed: ParseSpeeds.Medium,
  updateMetadata: false,
};

async function loadPdf(bytes, forIncremental = false) {
  try {
    return await PDFDocument.load(
      bytes,
      forIncremental ? { ...BASE_LOAD_OPTS, forIncrementalUpdate: true } : BASE_LOAD_OPTS
    );
  } catch (err) {
    if (!(err instanceof EncryptedPDFError)) throw err;
    let doc;
    try {
      doc = await PDFDocument.load(bytes, { ...BASE_LOAD_OPTS, password: '' });
    } catch {
      throw new Error('This PDF requires a password to open.');
    }
    for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj && obj.constructor && obj.constructor.name === 'PDFDict') {
        const type = obj.get?.(PDFName.of('Type'))?.toString?.();
        // Keep page/catalog dicts intact; only strip Encrypt object if matched below
        void type;
      }
      if (ref === doc.context.trailerInfo.Encrypt) {
        doc.context.delete(ref);
      }
    }
    delete doc.context.trailerInfo.Encrypt;
    return doc;
  }
}

function buildAppearanceStreamContent(quadPoints, box, color) {
  const lines = ['/GS0 gs', `${color.r} ${color.g} ${color.b} rg`];
  for (let i = 0; i + 8 <= quadPoints.length; i += 8) {
    const xs = [quadPoints[i], quadPoints[i + 2], quadPoints[i + 4], quadPoints[i + 6]];
    const ys = [quadPoints[i + 1], quadPoints[i + 3], quadPoints[i + 5], quadPoints[i + 7]];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    lines.push(`${minX - box.left} ${minY - box.bottom} ${maxX - minX} ${maxY - minY} re`);
  }
  lines.push('f');
  return lines.join('\n');
}

function numArray(pdfArr) {
  return pdfArr.asArray().map((v) => v.asNumber());
}

function decodePdfText(dict, keyName) {
  const raw = dict.get(PDFName.of(keyName));
  if (!raw) return null;
  if (typeof raw.decodeText === 'function') {
    const txt = raw.decodeText();
    return txt || null;
  }
  return null;
}

function rectIntersects(a, b, tol = 2) {
  return (
    a.left <= b.right + tol &&
    a.right + tol >= b.left &&
    a.bottom <= b.top + tol &&
    a.top + tol >= b.bottom
  );
}

function quadArea(geom) {
  const list = geom.quads.length > 0 ? geom.quads : [geom.box];
  return list.reduce(
    (sum, r) => sum + Math.max(0, r.right - r.left) * Math.max(0, r.top - r.bottom),
    0
  );
}

function readAnnotGeom(context, ref) {
  const dict = context.lookup(ref, PDFDict);
  if (!dict || dict.get(PDFName.of('Subtype'))?.toString() !== '/Highlight') return null;
  const rectArr = context.lookupMaybe(dict.get(PDFName.of('Rect')), PDFArray);
  if (!rectArr) return null;
  const [left, bottom, right, top] = numArray(rectArr);
  const box = { left, bottom, right, top };
  const qpArr = context.lookupMaybe(dict.get(PDFName.of('QuadPoints')), PDFArray);
  const qp = qpArr ? numArray(qpArr) : [];
  const quads = [];
  for (let i = 0; i + 8 <= qp.length; i += 8) {
    const xs = [qp[i], qp[i + 2], qp[i + 4], qp[i + 6]];
    const ys = [qp[i + 1], qp[i + 3], qp[i + 5], qp[i + 7]];
    quads.push({
      left: Math.min(...xs),
      right: Math.max(...xs),
      top: Math.max(...ys),
      bottom: Math.min(...ys),
    });
  }
  const colorArr = context.lookupMaybe(dict.get(PDFName.of('C')), PDFArray);
  let color = null;
  if (colorArr && colorArr.size() >= 3) {
    const vals = numArray(colorArr);
    color = { r: vals[0], g: vals[1], b: vals[2] };
  }
  const id = decodePdfText(dict, 'NM');
  const note = decodePdfText(dict, 'Contents');
  const quote = decodePdfText(dict, QUOTE_KEY);
  return { box, quads, color, id, note, quote };
}

function geomMatches(geom, pointBox) {
  if (!geom) return false;
  if (geom.quads.length === 0) return rectIntersects(geom.box, pointBox);
  return geom.quads.some((q) => rectIntersects(q, pointBox));
}

function findMatchingAnnot(context, annots, target) {
  // 1. Exact /NM ID match first
  if (target.id) {
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      const dict = context.lookup(ref, PDFDict);
      if (!dict) continue;
      if (dict.get(PDFName.of('Subtype'))?.toString() !== '/Highlight') continue;
      if (decodePdfText(dict, 'NM') === target.id) {
        return { index: i, ref, dict };
      }
    }
  }
  // 2. Geometric fallback (smallest enclosing highlight)
  if (!target.box) return null;
  let best = null;
  let bestArea = Infinity;
  for (let i = 0; i < annots.size(); i++) {
    const ref = annots.get(i);
    const geom = readAnnotGeom(context, ref);
    if (!geomMatches(geom, target.box)) continue;
    const area = quadArea(geom);
    if (area < bestArea) {
      bestArea = area;
      best = { index: i, ref, dict: context.lookup(ref, PDFDict) };
    }
  }
  return best;
}

function extractHighlights(doc) {
  const ctx = doc.context;
  const pages = [];
  const count = doc.getPageCount();
  for (let pageIndex = 0; pageIndex < count; pageIndex++) {
    const page = doc.getPage(pageIndex);
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots || annots.size() === 0) continue;
    const items = [];
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      const geom = readAnnotGeom(ctx, ref);
      if (geom) items.push(geom);
    }
    if (items.length > 0) pages.push([pageIndex, items]);
  }
  return pages;
}

async function applyOps(bytes, ops) {
  const doc = await loadPdf(bytes, true);
  const ctx = doc.context;
  const snap = ctx.snapshot;
  let changed = false;

  for (const op of ops) {
    if (op.type === 'add') {
      const page = doc.getPage(op.pageIndex);
      const { quadPoints, box, color, quote, id, opacity = 1 } = op;
      if (!quadPoints || quadPoints.length === 0 || quadPoints.length % 8 !== 0) continue;
      const w = box.right - box.left;
      const h = box.top - box.bottom;
      const content = buildAppearanceStreamContent(quadPoints, box, color);
      const apStream = ctx.stream(content, {
        Type: 'XObject',
        Subtype: 'Form',
        FormType: 1,
        BBox: [0, 0, w, h],
        Matrix: [1, 0, 0, 1, box.left, box.bottom],
        Resources: {
          ExtGState: {
            GS0: {
              Type: 'ExtGState',
              ca: opacity,
              BM: 'Multiply',
            },
          },
        },
      });
      const apRef = ctx.register(apStream);
      const annotObj = {
        Type: 'Annot',
        Subtype: 'Highlight',
        Rect: [box.left, box.bottom, box.right, box.top],
        QuadPoints: quadPoints,
        C: [color.r, color.g, color.b],
        CA: opacity,
        F: 4,
        AP: { N: apRef },
        NM: PDFString.of(id),
        ...(quote && quote.trim() ? { [QUOTE_KEY]: PDFHexString.fromText(quote.trim()) } : {}),
        ...(op.note && op.note.trim() ? { Contents: PDFHexString.fromText(op.note.trim()) } : {}),
      };
      const annotRef = ctx.register(ctx.obj(annotObj));
      const existing = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
      const annots = existing ?? ctx.obj([]);
      annots.push(annotRef);
      page.node.set(PDFName.of('Annots'), annots);
      if (snap) {
        snap.markObjForSave(page.node);
        if (existing) snap.markObjForSave(annots);
      }
      changed = true;
    } else if (op.type === 'note') {
      const page = doc.getPage(op.pageIndex);
      const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
      if (!annots || annots.size() === 0) continue;
      const match = findMatchingAnnot(ctx, annots, op);
      if (!match) continue;
      const trimmed = (op.note || '').trim();
      if (trimmed) {
        match.dict.set(PDFName.of('Contents'), PDFHexString.fromText(trimmed));
      } else {
        match.dict.delete(PDFName.of('Contents'));
      }
      if (snap) {
        if (match.ref?.objectNumber != null) snap.markRefForSave(match.ref);
        else snap.markObjForSave(page.node);
      }
      changed = true;
    } else if (op.type === 'remove') {
      const page = doc.getPage(op.pageIndex);
      const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
      if (!annots || annots.size() === 0) continue;
      const kept = [];
      let removed = 0;
      for (let i = 0; i < annots.size(); i++) {
        const ref = annots.get(i);
        const dict = ctx.lookup(ref, PDFDict);
        const nm = dict ? decodePdfText(dict, 'NM') : null;
        if (op.id && nm && nm === op.id) {
          removed++;
          continue;
        }
        if (!op.id && op.box && geomMatches(readAnnotGeom(ctx, ref), op.box)) {
          removed++;
          continue;
        }
        kept.push(ref);
      }
      if (removed === 0 && op.id && op.box) {
        // Fallback geometric match if ID wasn't found (e.g., pre-existing annot)
        kept.length = 0;
        for (let i = 0; i < annots.size(); i++) {
          const ref = annots.get(i);
          if (geomMatches(readAnnotGeom(ctx, ref), op.box)) {
            removed++;
            continue;
          }
          kept.push(ref);
        }
      }
      if (removed > 0) {
        const nextArr = PDFArray.withContext(ctx);
        for (const r of kept) nextArr.push(r);
        page.node.set(PDFName.of('Annots'), nextArr);
        if (snap) snap.markObjForSave(page.node);
        changed = true;
      }
    }
  }

  if (!changed) {
    return { changed: false, buffer: null };
  }

  const out = await doc.save({ useObjectStreams: false, objectsPerTick: 200 });
  const buffer =
    out.byteOffset === 0 && out.byteLength === out.buffer.byteLength
      ? out.buffer
      : out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  return { changed: true, buffer };
}

self.onmessage = async (evt) => {
  const { id, action, bytes, ops } = evt.data;
  try {
    const u8 = new Uint8Array(bytes);
    if (action === 'applyOps') {
      const res = await applyOps(u8, ops);
      if (res.buffer) {
        self.postMessage({ id, ok: true, changed: res.changed, buffer: res.buffer }, [res.buffer]);
      } else {
        self.postMessage({ id, ok: true, changed: false, buffer: null });
      }
    } else if (action === 'index') {
      const doc = await loadPdf(u8, false);
      const pages = extractHighlights(doc);
      self.postMessage({ id, ok: true, pages });
    } else {
      throw new Error(`Unknown worker action: ${action}`);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
