import { Modal, Notice, Plugin, PluginSettingTab, Scope, Setting, TFile, setIcon, setTooltip } from 'obsidian';
import {
  buildPdfHighlightGeometry,
  geomArea,
  geomMatches,
  hexToRgb01,
  mergeLineRects,
  normalizeQuote,
  pageInnerBox,
  rectToPdfBox,
  rgb01ToCss,
  rgb01ToHex,
  toInnerRect,
} from './geometry.js';

const DEFAULT_SETTINGS = {
  colors: [
    { name: 'Yellow', hex: '#ffff00' },
    { name: 'Red', hex: '#ff0000' },
    { name: 'Orange', hex: '#ff8000' },
    { name: 'Green', hex: '#00ff00' },
    { name: 'Purple', hex: '#a22cff' },
  ],
  defaultColorName: 'Yellow',
  showSavingDot: true,
};

function makeId() {
  return `pdfnote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function getDefaultColor(settings) {
  return (
    settings.colors.find((c) => c.name === settings.defaultColorName) ||
    settings.colors[0] ||
    DEFAULT_SETTINGS.colors[0]
  );
}

function isPdfView(view) {
  return !!view && view.getViewType?.() === 'pdf' && !!view.file;
}

function getActivePdfView(app) {
  const leaf = app.workspace.getMostRecentLeaf?.();
  if (leaf && isPdfView(leaf.view)) return leaf.view;
  return getAllPdfViews(app)[0] || null;
}

function getAllPdfViews(app) {
  return app.workspace
    .getLeavesOfType('pdf')
    .map((l) => l.view)
    .filter((v) => isPdfView(v));
}

function getPdfViewerApp(view) {
  return view?.viewer?.child?.pdfViewer || null;
}

function getPageElement(view, pageIndex) {
  return view?.containerEl?.querySelector(`div.page[data-page-number="${pageIndex + 1}"]`) || null;
}

function findPageIndexForNode(view, node) {
  const el = node instanceof Element ? node : node?.parentElement;
  const pageEl = el?.closest?.('div.page[data-page-number]');
  if (!pageEl || !view.containerEl.contains(pageEl)) return null;
  const num = parseInt(pageEl.getAttribute('data-page-number') || '', 10);
  return Number.isFinite(num) && num >= 1 ? num - 1 : null;
}

function getPageViewport(view, pageIndex) {
  const pv = getPdfViewerApp(view)?.pdfViewer;
  const pageView = pv?._pages?.[pageIndex];
  return pageView?.viewport || null;
}

function getPdfJsDocument(view) {
  return getPdfViewerApp(view)?.pdfDocument || null;
}

function goToPdfPage(view, pageNumber) {
  const pv = getPdfViewerApp(view)?.pdfViewer;
  if (pv && typeof pv.scrollPageIntoView === 'function') {
    pv.scrollPageIntoView({ pageNumber });
    return;
  }
  if (pv) pv.currentPageNumber = pageNumber;
}

function clampPopupPosition(doc, el, point) {
  const win = doc.defaultView || window;
  el.style.left = `${point.x}px`;
  el.style.top = `${point.y}px`;
  const rect = el.getBoundingClientRect();
  let x = point.x;
  let y = point.y;
  if (x + rect.width > win.innerWidth - 8) x = Math.max(8, win.innerWidth - rect.width - 8);
  if (y + rect.height > win.innerHeight - 8) y = Math.max(8, point.y - rect.height - 12);
  if (x < 8) x = 8;
  if (y < 8) y = 8;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
}

function showPopup(doc, point, items, opts = {}) {
  const el = doc.body.createDiv({ cls: 'pdfnote-popup' });
  if (opts.note) {
    el.createDiv({ cls: 'pdfnote-popup-note', text: opts.note });
  }
  const row = el.createDiv({ cls: 'pdfnote-popup-row' });
  for (const item of items) {
    const btn = row.createDiv({ cls: 'clickable-icon' });
    if (item.type === 'color') {
      btn.setAttribute('aria-label', item.name);
      const dot = btn.createSpan({ cls: 'pdfnote-color-dot' });
      dot.style.backgroundColor = item.hex;
    } else if (item.type === 'icon') {
      btn.setAttribute('aria-label', item.label);
      setIcon(btn, item.icon);
    }
    btn.addEventListener('mousedown', (e) => {
      // Keep selection/focus intact until click fires
      e.preventDefault();
    });
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      item.onClick();
    });
  }
  clampPopupPosition(doc, el, point);
  return {
    el,
    kind: 'menu',
    hide() {
      el.remove();
    },
  };
}

function showNoteEditor(app, doc, point, { initial = '', onSave, onCancel }) {
  const el = doc.body.createDiv({ cls: 'pdfnote-popup' });
  const textarea = el.createEl('textarea', { cls: 'pdfnote-note-input' });
  textarea.value = initial;
  textarea.placeholder = 'Add a note... (Enter to save, Shift+Enter for newline)';

  const row = el.createDiv({ cls: 'pdfnote-popup-row' });
  row.style.justifyContent = 'flex-end';

  const cancelBtn = row.createEl('button', { text: 'Cancel' });
  cancelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onCancel();
  });

  const saveBtn = row.createEl('button', { cls: 'mod-cta', text: 'Save' });
  saveBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onSave(textarea.value);
  });

  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      onSave(textarea.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  });

  const scope = new Scope();
  scope.register([], 'ArrowLeft', () => true);
  scope.register([], 'ArrowRight', () => true);
  app.keymap.pushScope(scope);

  clampPopupPosition(doc, el, point);
  textarea.focus();
  return {
    el,
    kind: 'note',
    hide() {
      app.keymap.popScope(scope);
      el.remove();
    },
  };
}

/** Temporary snapshot overlay used ONLY when removing a pre-existing baked highlight. */
function createReloadCurtain(view) {
  const doc = view.containerEl.ownerDocument;
  const win = doc.defaultView || window;
  const canvases = Array.from(view.containerEl.querySelectorAll('div.page canvas'));
  const visible = [];
  for (const canvas of canvases) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.bottom < 0 || rect.top > win.innerHeight) continue;
    const pageEl = canvas.closest('div.page[data-page-number]');
    const pageNum = pageEl?.getAttribute('data-page-number');
    if (pageNum) visible.push({ pageNum, canvas, rect });
  }
  if (visible.length === 0) return null;

  const container = doc.body.createDiv({ cls: 'pdfnote-curtain' });
  const snapshots = [];
  for (const { pageNum, canvas, rect } of visible) {
    const snap = container.createEl('canvas');
    snap.width = canvas.width;
    snap.height = canvas.height;
    const ctx = snap.getContext('2d');
    if (!ctx) {
      snap.remove();
      continue;
    }
    ctx.drawImage(canvas, 0, 0);
    snap.style.left = `${rect.left}px`;
    snap.style.top = `${rect.top}px`;
    snap.style.width = `${rect.width}px`;
    snap.style.height = `${rect.height}px`;
    snapshots.push({ pageNum, oldCanvas: canvas, snap });
  }
  if (snapshots.length === 0) {
    container.remove();
    return null;
  }

  let done = false;
  let timer = 0;
  const start = Date.now();
  const finish = () => {
    if (done) return;
    done = true;
    win.clearTimeout(timer);
    container.addClass('is-fading');
    win.setTimeout(() => container.remove(), 140);
  };

  const poll = () => {
    if (done) return;
    if (Date.now() - start > 4000) return finish();
    const ready = snapshots.every(({ pageNum, oldCanvas }) => {
      const nextCanvas = view.containerEl.querySelector(
        `div.page[data-page-number="${pageNum}"] canvas`
      );
      return nextCanvas && nextCanvas !== oldCanvas && nextCanvas.width > 0;
    });
    if (ready) {
      win.setTimeout(finish, 180);
      return;
    }
    timer = win.setTimeout(poll, 60);
  };
  timer = win.setTimeout(poll, 80);
  return { cancel: finish };
}

class PdfWorkerClient {
  constructor() {
    this.worker = null;
    this.blobUrl = null;
    this.seq = 0;
    this.pending = new Map();
  }

  ensureWorker() {
    if (this.worker) return this.worker;
    const blob = new Blob([__PDFNOTE_WORKER_CODE__], { type: 'text/javascript' });
    this.blobUrl = URL.createObjectURL(blob);
    this.worker = new Worker(this.blobUrl);
    this.worker.onmessage = (evt) => {
      const { id, ok, error, ...rest } = evt.data;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (ok) entry.resolve(rest);
      else entry.reject(new Error(error || 'PDF worker error'));
    };
    this.worker.onerror = (err) => {
      const msg = err?.message || 'PDF worker crashed';
      for (const [, entry] of this.pending) {
        entry.reject(new Error(msg));
      }
      this.pending.clear();
      this.dispose();
    };
    return this.worker;
  }

  call(payload, transfer = []) {
    const worker = this.ensureWorker();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...payload }, transfer);
    });
  }

  dispose() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
    for (const [, entry] of this.pending) {
      entry.reject(new Error('Plugin unloaded'));
    }
    this.pending.clear();
  }
}

function getExportPath(file, suffix = '(highlights)') {
  const parent = file.parent?.path && file.parent.path !== '/' ? `${file.parent.path}/` : '';
  return `${parent}${file.basename} ${suffix}.md`;
}

function buildExportMarkdown(items, sourceLink) {
  const lines = [`# Highlights — ${sourceLink}`, ''];
  const sorted = [...items].sort((a, b) => a.pageNumber - b.pageNumber);
  let lastPage = -1;
  for (const item of sorted) {
    if (item.pageNumber !== lastPage) {
      lastPage = item.pageNumber;
      lines.push(`## Page ${item.pageNumber}`, '');
    }
    const hex = item.color ? rgb01ToHex(item.color) : '#ffff00';
    const quote = item.quote ? `> ${item.quote.replace(/\n/g, '\n> ')}` : '> *(highlight)*';
    lines.push(`${quote}`);
    lines.push(`> — ${item.link} \`${hex}\``);
    if (item.note) {
      lines.push('', `**Note:** ${item.note}`);
    }
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

class HighlightsModal extends Modal {
  constructor(app, plugin, view) {
    super(app);
    this.plugin = plugin;
    this.view = view;
    this.deletedDisk = false;
  }

  async onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle(`Highlights — ${this.view.file.basename}`);

    const toolbar = contentEl.createDiv({ cls: 'pdfnote-list-toolbar' });
    const exportBtn = toolbar.createEl('button', { cls: 'mod-cta', text: 'Export to note' });
    exportBtn.addEventListener('click', async () => {
      await this.plugin.exportHighlightsToNote(this.view);
    });

    const listEl = contentEl.createDiv({ cls: 'pdfnote-list' });
    listEl.createDiv({ cls: 'pdfnote-list-empty', text: 'Loading highlights…' });

    try {
      const items = await this.plugin.getMergedHighlightsForModal(this.view);
      listEl.empty();
      if (items.length === 0) {
        listEl.createDiv({ cls: 'pdfnote-list-empty', text: 'No highlights in this PDF yet.' });
        return;
      }
      for (const item of items) {
        const row = listEl.createDiv({ cls: 'pdfnote-list-row' });
        const dot = row.createSpan({ cls: 'pdfnote-color-dot' });
        dot.style.backgroundColor = item.color ? rgb01ToCss(item.color) : '#ffff00';

        const body = row.createDiv({ cls: 'pdfnote-list-body' });
        body.createDiv({
          cls: 'pdfnote-list-quote',
          text: item.quote || '(highlight)',
        });
        if (item.note) {
          body.createDiv({ cls: 'pdfnote-list-note', text: item.note });
        }

        row.createDiv({ cls: 'pdfnote-list-page', text: `p. ${item.pageNumber}` });

        const actions = row.createDiv({ cls: 'pdfnote-list-actions' });

        const copyBtn = actions.createDiv({ cls: 'clickable-icon pdfnote-list-copy' });
        setIcon(copyBtn, 'copy');
        setTooltip(copyBtn, 'Copy text');
        copyBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          navigator.clipboard?.writeText(item.quote || item.note || '');
          new Notice('Copied highlight text.');
        });

        const delBtn = actions.createDiv({ cls: 'clickable-icon pdfnote-list-delete' });
        setIcon(delBtn, 'trash-2');
        setTooltip(delBtn, 'Remove highlight');
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const pageIndex = item.pageNumber - 1;
          if (item.source === 'disk') this.deletedDisk = true;
          this.plugin.performRemove(
            this.view,
            { source: item.source, item: item.raw },
            pageIndex,
            item.raw?.box || null,
            { deferReload: true }
          );
          row.remove();
          if (listEl.querySelectorAll('.pdfnote-list-row').length === 0) {
            listEl.createDiv({ cls: 'pdfnote-list-empty', text: 'No highlights in this PDF yet.' });
          }
        });

        row.addEventListener('click', () => {
          goToPdfPage(this.view, item.pageNumber);
          this.close();
        });
      }
    } catch (err) {
      listEl.empty();
      listEl.createDiv({
        cls: 'pdfnote-list-empty',
        text: `Failed to load highlights: ${err.message}`,
      });
    }
  }

  onClose() {
    this.contentEl.empty();
    if (this.deletedDisk) {
      this.deletedDisk = false;
      this.plugin.scheduleViewRefreshWhenIdle(this.view);
    }
  }
}

class PdfNoteSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Show saving indicator dot')
      .setDesc('Show a tiny pulsing dot in the PDF toolbar while background Worker writes finish.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showSavingDot).onChange(async (val) => {
          this.plugin.settings.showSavingDot = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl).setName('Highlight colors').setHeading();

    const colors = this.plugin.settings.colors;
    for (let i = 0; i < colors.length; i++) {
      const color = colors[i];
      const isDefault = color.name === this.plugin.settings.defaultColorName;
      const setting = new Setting(containerEl).setName(color.name);

      setting.addColorPicker((picker) =>
        picker.setValue(color.hex).onChange(async (hex) => {
          color.hex = hex;
          await this.plugin.saveSettings();
        })
      );

      setting.addExtraButton((btn) => {
        btn
          .setIcon('star')
          .setTooltip(isDefault ? 'Default color' : 'Set as default')
          .onClick(async () => {
            this.plugin.settings.defaultColorName = color.name;
            await this.plugin.saveSettings();
            this.display();
          });
        if (isDefault) btn.extraSettingsEl.addClass('pdfnote-default-star');
      });

      if (colors.length > 1) {
        setting.addExtraButton((btn) =>
          btn
            .setIcon('trash')
            .setTooltip('Remove color')
            .onClick(async () => {
              colors.splice(i, 1);
              if (this.plugin.settings.defaultColorName === color.name) {
                this.plugin.settings.defaultColorName = colors[0].name;
              }
              await this.plugin.saveSettings();
              this.display();
            })
        );
      }
    }

    let newName = '';
    let newHex = '#ffd400';
    new Setting(containerEl)
      .setName('Add color')
      .addText((t) =>
        t.setPlaceholder('Color name').onChange((v) => {
          newName = v.trim();
        })
      )
      .addColorPicker((p) =>
        p.setValue(newHex).onChange((v) => {
          newHex = v;
        })
      )
      .addButton((b) =>
        b
          .setButtonText('Add')
          .setCta()
          .onClick(async () => {
            if (!newName) {
              new Notice('Enter a color name first.');
              return;
            }
            if (colors.some((c) => c.name === newName)) {
              new Notice('Color name already exists.');
              return;
            }
            colors.push({ name: newName, hex: newHex });
            await this.plugin.saveSettings();
            this.display();
          })
      );
  }
}

export default class PdfNotePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS);
    await this.loadSettings();

    this.worker = new PdfWorkerClient();
    this.activePopup = null;
    this.lastPdfClick = null;
    this.selectionTimer = 0;

    // Per-file runtime state
    this.sessionOverlays = new Map(); // path -> Array<{ id, pageIndex, box, quads, pctRects, color, quote, note }>
    this.removedIds = new Map(); // path -> Set<id>
    this.queues = new Map(); // path -> { ops: Array, inFlight: boolean }
    this.selfWriteTokens = new Map(); // path -> Array<{ size: number, until: number }>
    this.indexCache = new Map(); // path -> { key: string, pages: Map<number, Array> }
    this.observedContainers = new WeakSet();
    this.observers = [];

    // Patch state
    this.patchedProto = null;
    this.origOnModify = null;
    this.origOnLoadFile = null;

    this.addSettingTab(new PdfNoteSettingTab(this.app, this));

    const attach = () => {
      this.tryPatchPdfView();
      this.ensureToolbarButtons();
      this.observePdfContainers();
    };
    this.app.workspace.onLayoutReady(attach);
    this.registerEvent(this.app.workspace.on('layout-change', attach));
    this.registerEvent(this.app.workspace.on('active-leaf-change', attach));

    // DOM listeners
    this.registerDomEvent(document, 'mousedown', (e) => {
      if (this.isInsidePopup(e.target)) return;
      this.recordPdfPress(e);
    });
    this.registerDomEvent(document, 'mouseup', (e) => {
      if (this.isInsidePopup(e.target)) return;
      this.scheduleSelectionUpdate(0, 'mouseup');
    });
    this.registerDomEvent(document, 'selectionchange', () => {
      // Never let focus/caret changes inside the note editor dismiss it
      if (this.activePopup?.kind === 'note') return;
      this.scheduleSelectionUpdate(180, 'selectionchange');
    });
    this.registerDomEvent(
      document,
      'scroll',
      () => {
        if (this.activePopup && !this.isInsidePopup(document.activeElement)) {
          this.hidePopup();
        }
      },
      true
    );

    // Commands (matching Study PDF)
    this.addCommand({
      id: 'highlight-selection',
      name: 'Highlight selection',
      checkCallback: (checking) => {
        const view = getActivePdfView(this.app);
        if (!view) return false;
        if (!checking) {
          const def = getDefaultColor(this.settings);
          this.highlightCurrentSelection(view, hexToRgb01(def.hex));
        }
        return true;
      },
    });
    this.addCommand({
      id: 'list-highlights',
      name: 'Show all highlights and notes',
      checkCallback: (checking) => {
        const view = getActivePdfView(this.app);
        if (!view) return false;
        if (!checking) new HighlightsModal(this.app, this, view).open();
        return true;
      },
    });
    this.addCommand({
      id: 'export-highlights',
      name: 'Export highlights to note',
      checkCallback: (checking) => {
        const view = getActivePdfView(this.app);
        if (!view) return false;
        if (!checking) this.exportHighlightsToNote(view);
        return true;
      },
    });
    this.addCommand({
      id: 'sync-flashcards',
      name: 'Sync flashcards from notes',
      checkCallback: (checking) => {
        const view = getActivePdfView(this.app);
        if (!view) return false;
        if (!checking) this.syncFlashcards(view);
        return true;
      },
    });
    this.addCommand({
      id: 'remove-highlight-at-selection',
      name: 'Remove highlight at last click',
      checkCallback: (checking) => {
        const view = getActivePdfView(this.app);
        if (!view) return false;
        if (!checking) this.removeHighlightAtLastClick(view);
        return true;
      },
    });
  }

  onunload() {
    window.clearTimeout(this.selectionTimer);
    this.hidePopup();
    for (const obs of this.observers) obs.disconnect();
    this.observers = [];
    this.unpatchPdfView();
    this.worker?.dispose();
    // Clean up any overlay DOM nodes we added
    for (const view of getAllPdfViews(this.app)) {
      view.containerEl.querySelectorAll('.pdfnote-hl-layer').forEach((el) => el.remove());
      view.containerEl
        .querySelectorAll('.pdfnote-toolbar-button, .pdfnote-saving-dot')
        .forEach((el) => el.remove());
    }
  }

  async loadSettings() {
    const saved = await this.loadData();
    if (saved) {
      this.settings = {
        ...DEFAULT_SETTINGS,
        ...saved,
        colors:
          Array.isArray(saved.colors) && saved.colors.length > 0
            ? saved.colors.map((c) => ({ ...c }))
            : DEFAULT_SETTINGS.colors.map((c) => ({ ...c })),
      };
    } else {
      this.settings = {
        ...DEFAULT_SETTINGS,
        colors: DEFAULT_SETTINGS.colors.map((c) => ({ ...c })),
      };
    }
    if (!this.settings.colors.some((c) => c.name === this.settings.defaultColorName)) {
      this.settings.defaultColorName = this.settings.colors[0].name;
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // ---- Safe PDFView patch for zero-reload self-writes ----
  tryPatchPdfView() {
    const views = getAllPdfViews(this.app);
    if (views.length === 0) return;

    if (!this.patchedProto) {
      const proto = Object.getPrototypeOf(views[0]);
      if (!proto || typeof proto.onModify !== 'function') return;

      this.patchedProto = proto;
      this.origOnModify = proto.onModify;
      this.origOnLoadFile = proto.onLoadFile;
      const plugin = this;

      proto.onModify = function (file) {
        if (file && plugin.consumeSelfWriteToken(file)) {
          return; // Our own background Worker write — skip full PDF reload!
        }
        return plugin.origOnModify.call(this, file);
      };

      if (typeof proto.onLoadFile === 'function') {
        proto.onLoadFile = function (file) {
          const res = plugin.origOnLoadFile.call(this, file);
          Promise.resolve(res).then(() => {
            plugin.onViewReloaded(this, file);
          });
          return res;
        };
      }
    }

    // Rebind any already-open PDF views whose vault 'modify' listener captured origOnModify
    const modListeners = this.app.vault?._?.modify;
    if (Array.isArray(modListeners) && this.origOnModify && this.patchedProto) {
      for (const entry of modListeners) {
        if (entry?.fn === this.origOnModify) {
          entry.fn = this.patchedProto.onModify;
        }
      }
    }
  }

  unpatchPdfView() {
    if (!this.patchedProto) return;
    const modListeners = this.app.vault?._?.modify;
    if (Array.isArray(modListeners) && this.origOnModify) {
      for (const entry of modListeners) {
        if (entry?.fn === this.patchedProto.onModify) {
          entry.fn = this.origOnModify;
        }
      }
    }
    if (this.origOnModify) this.patchedProto.onModify = this.origOnModify;
    if (this.origOnLoadFile) this.patchedProto.onLoadFile = this.origOnLoadFile;
    this.patchedProto = null;
    this.origOnModify = null;
    this.origOnLoadFile = null;
  }

  recordSelfWriteToken(path, size) {
    const now = Date.now();
    const list = (this.selfWriteTokens.get(path) || []).filter((t) => t.until > now);
    list.push({ size, until: now + 6000 });
    this.selfWriteTokens.set(path, list);
  }

  consumeSelfWriteToken(file) {
    const path = file.path;
    const list = this.selfWriteTokens.get(path);
    if (!list || list.length === 0) return false;
    const now = Date.now();
    const alive = list.filter((t) => t.until > now);
    const idx = alive.findIndex((t) => t.size === file.stat?.size);
    if (idx !== -1) {
      // Keep the token for a tiny grace window if multiple split panes show the same PDF
      this.selfWriteTokens.set(path, alive);
      return true;
    }
    this.selfWriteTokens.set(path, alive);
    return false;
  }

  onViewReloaded(view, file) {
    if (!file) return;
    const q = this.queues.get(file.path);
    // Only clear session overlays when no writes are pending or in flight
    if (!q || (!q.inFlight && q.ops.length === 0)) {
      this.sessionOverlays.delete(file.path);
      this.removedIds.delete(file.path);
    }
    this.ensureToolbarButtons();
    this.observePdfContainers();
    this.renderAllVisibleOverlays(view);
  }

  // ---- Toolbar UI ----
  ensureToolbarButtons() {
    for (const view of getAllPdfViews(this.app)) {
      const right = view.containerEl.querySelector('.pdf-toolbar-right');
      if (!right) continue;
      if (!right.querySelector(':scope > .pdfnote-saving-dot')) {
        const dot = right.createSpan({ cls: 'pdfnote-saving-dot' });
        dot.setAttribute('aria-label', 'Saving highlight…');
        const q = this.queues.get(view.file.path);
        if (this.settings.showSavingDot && q?.inFlight) dot.addClass('is-saving');
      }
      if (!right.querySelector(':scope > .pdfnote-toolbar-button')) {
        const btn = right.createDiv({ cls: 'clickable-icon pdfnote-toolbar-button' });
        setIcon(btn, 'list-checks');
        setTooltip(btn, 'Show all highlights and notes');
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          new HighlightsModal(this.app, this, view).open();
        });
      }
    }
  }

  updateSavingDots(filePath, isSaving) {
    for (const view of getAllPdfViews(this.app)) {
      if (view.file?.path !== filePath) continue;
      const dot = view.containerEl.querySelector('.pdfnote-saving-dot');
      if (!dot) continue;
      dot.toggleClass('is-saving', this.settings.showSavingDot && isSaving);
    }
  }

  // ---- Overlay DOM management (survives scroll virtualization & zoom) ----
  observePdfContainers() {
    for (const view of getAllPdfViews(this.app)) {
      const container = view.containerEl.querySelector('.pdfViewer');
      if (!container || this.observedContainers.has(container)) continue;
      this.observedContainers.add(container);
      const obs = new MutationObserver((mutations) => {
        if (this._renderingOverlay) return;
        const list = this.sessionOverlays.get(view.file?.path);
        if (!list || list.length === 0) return;
        const pagesToRender = new Set();
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (!(node instanceof Element)) continue;
            // Ignore our own overlay nodes to prevent infinite observer loops!
            if (
              node.classList.contains('pdfnote-hl-layer') ||
              node.classList.contains('pdfnote-hl-rect') ||
              node.closest?.('.pdfnote-hl-layer')
            ) {
              continue;
            }
            const pageEl = node.matches?.('div.page[data-page-number]')
              ? node
              : node.closest?.('div.page[data-page-number]');
            if (pageEl && !pageEl.querySelector(':scope > .pdfnote-hl-layer')) {
              const idx = parseInt(pageEl.getAttribute('data-page-number') || '', 10) - 1;
              if (idx >= 0) pagesToRender.add(idx);
            }
          }
        }
        for (const idx of pagesToRender) {
          this.renderPageOverlays(view, idx);
        }
      });
      obs.observe(container, { childList: true, subtree: true });
      this.observers.push(obs);
    }
  }

  renderAllVisibleOverlays(view) {
    const filePath = view.file?.path;
    if (!filePath) return;
    const list = this.sessionOverlays.get(filePath) || [];
    const pages = new Set(list.map((h) => h.pageIndex));
    // Also clean up any empty layers
    view.containerEl.querySelectorAll('.pdfnote-hl-layer').forEach((layer) => {
      const pageEl = layer.closest('div.page[data-page-number]');
      const idx = parseInt(pageEl?.getAttribute('data-page-number') || '', 10) - 1;
      if (!pages.has(idx)) layer.remove();
    });
    for (const pageIndex of pages) {
      this.renderPageOverlays(view, pageIndex);
    }
  }

  renderPageOverlays(view, pageIndex) {
    const filePath = view.file?.path;
    if (!filePath) return;
    const pageEl = getPageElement(view, pageIndex);
    if (!pageEl) return;
    const items = (this.sessionOverlays.get(filePath) || []).filter(
      (h) => h.pageIndex === pageIndex
    );
    let layer = pageEl.querySelector(':scope > .pdfnote-hl-layer');
    if (items.length === 0) {
      layer?.remove();
      return;
    }
    if (!layer) {
      layer = pageEl.createDiv({ cls: 'pdfnote-hl-layer' });
    } else {
      layer.empty();
    }
    this._renderingOverlay = true;
    try {
      for (const item of items) {
        const bg = rgb01ToCss(item.color);
        for (const r of item.pctRects) {
          const rectEl = layer.createDiv({ cls: 'pdfnote-hl-rect' });
          rectEl.dataset.hlId = item.id;
          rectEl.style.left = `${r.left}%`;
          rectEl.style.top = `${r.top}%`;
          rectEl.style.width = `${r.width}%`;
          rectEl.style.height = `${r.height}%`;
          rectEl.style.backgroundColor = bg;
        }
      }
    } finally {
      this._renderingOverlay = false;
    }
  }

  syncOverlaysAcrossViews(filePath, pageIndex) {
    for (const view of getAllPdfViews(this.app)) {
      if (view.file?.path === filePath) {
        this.renderPageOverlays(view, pageIndex);
      }
    }
  }

  // ---- Selection & Click handling ----
  isInsidePopup(target) {
    return target instanceof Node && !!this.activePopup && this.activePopup.el.contains(target);
  }

  hidePopup() {
    window.clearTimeout(this.selectionTimer);
    this.activePopup?.hide();
    this.activePopup = null;
  }

  recordPdfPress(e) {
    const view = getActivePdfView(this.app);
    if (!view || !(e.target instanceof Node)) {
      this.lastPdfClick = null;
      return;
    }
    const pageIndex = findPageIndexForNode(view, e.target);
    if (pageIndex === null) {
      this.lastPdfClick = null;
      return;
    }
    this.lastPdfClick = { pageIndex, clientX: e.clientX, clientY: e.clientY, path: view.file.path };
  }

  scheduleSelectionUpdate(delay, reason = 'selectionchange') {
    if (reason === 'selectionchange' && this.activePopup?.kind === 'note') return;
    window.clearTimeout(this.selectionTimer);
    this.selectionTimer = window.setTimeout(() => {
      if (reason === 'selectionchange' && this.activePopup?.kind === 'note') return;
      this.updatePopupFromSelection();
    }, delay);
  }

  tryGetSelectionContext() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    const view =
      getAllPdfViews(this.app).find((v) => v.containerEl.contains(range.commonAncestorContainer)) ||
      getActivePdfView(this.app);
    if (!view) return null;
    const pageIndex = findPageIndexForNode(view, range.commonAncestorContainer);
    if (pageIndex === null) return null;
    const pageEl = getPageElement(view, pageIndex);
    const viewport = getPageViewport(view, pageIndex);
    if (!pageEl || !viewport) return null;
    const rawRects = Array.from(range.getClientRects());
    if (rawRects.length === 0) return null;
    const innerBox = pageInnerBox(pageEl);
    const localRects = mergeLineRects(rawRects.map((r) => toInnerRect(r, innerBox)));
    if (localRects.length === 0) return null;
    const domRect = range.getBoundingClientRect();
    return {
      view,
      pageIndex,
      innerBox,
      localRects,
      viewport,
      text: normalizeQuote(sel.toString()),
      anchorPoint: { x: domRect.left, y: domRect.bottom + 6 },
    };
  }

  async updatePopupFromSelection() {
    const ctx = this.tryGetSelectionContext();
    if (ctx) {
      const doc = ctx.view.containerEl.ownerDocument;
      const defName = this.settings.defaultColorName;
      const ordered = [...this.settings.colors].sort(
        (a, b) => +(b.name === defName) - +(a.name === defName)
      );
      this.hidePopup();
      this.activePopup = showPopup(
        doc,
        ctx.anchorPoint,
        ordered.map((c) => ({
          type: 'color',
          name: c.name,
          hex: c.hex,
          onClick: () => {
            this.performHighlight(ctx, hexToRgb01(c.hex));
          },
        }))
      );
      return;
    }

    this.hidePopup();
    await this.maybeShowExistingHighlightPopup();
  }

  resolveClickPointBox(view, click) {
    const pageEl = getPageElement(view, click.pageIndex);
    const viewport = getPageViewport(view, click.pageIndex);
    if (!pageEl || !viewport) return null;
    const innerBox = pageInnerBox(pageEl);
    const local = toInnerRect(
      { left: click.clientX, top: click.clientY, right: click.clientX, bottom: click.clientY },
      innerBox
    );
    return rectToPdfBox(local, innerBox, viewport);
  }

  findBestHighlightAt(filePath, pageIndex, pointBox, diskIndex) {
    const removed = this.removedIds.get(filePath);
    const candidates = [];

    // 1. In-memory session overlays (always freshest!)
    for (const h of this.sessionOverlays.get(filePath) || []) {
      if (h.pageIndex !== pageIndex) continue;
      if (geomMatches(h, pointBox)) {
        candidates.push({ source: 'session', item: h, area: geomArea(h) });
      }
    }

    // 2. On-disk highlights (loaded by Web Worker)
    const diskPage = diskIndex?.get(pageIndex) || [];
    for (const d of diskPage) {
      if (d.id && removed?.has(d.id)) continue;
      if (geomMatches(d, pointBox)) {
        candidates.push({ source: 'disk', item: d, area: geomArea(d) });
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.area - b.area);
    return candidates[0];
  }

  async maybeShowExistingHighlightPopup() {
    const view = getActivePdfView(this.app);
    const click = this.lastPdfClick;
    if (!view || !click || click.path !== view.file.path) return;
    const pointBox = this.resolveClickPointBox(view, click);
    if (!pointBox) return;

    // Fast path: check session overlays first without touching disk!
    const sessionHit = this.findBestHighlightAt(view.file.path, click.pageIndex, pointBox, null);
    let hit = sessionHit;
    if (!hit) {
      try {
        const diskIndex = await this.getDiskIndex(view.file);
        if (this.lastPdfClick !== click) return;
        hit = this.findBestHighlightAt(view.file.path, click.pageIndex, pointBox, diskIndex);
      } catch {
        return;
      }
    }
    if (!hit || this.lastPdfClick !== click) return;

    const doc = view.containerEl.ownerDocument;
    const pos = { x: click.clientX, y: click.clientY + 6 };
    const noteText = hit.item.note || '';

    this.hidePopup();
    this.activePopup = showPopup(
      doc,
      pos,
      [
        {
          type: 'icon',
          icon: 'sticky-note',
          label: noteText ? 'Edit note' : 'Add note',
          onClick: () => {
            this.hidePopup();
            this.activePopup = showNoteEditor(this.app, doc, pos, {
              initial: noteText,
              onSave: (val) => {
                this.hidePopup();
                this.performSetNote(view, hit, click.pageIndex, pointBox, val);
              },
              onCancel: () => this.hidePopup(),
            });
          },
        },
        {
          type: 'icon',
          icon: 'trash-2',
          label: 'Remove highlight',
          onClick: () => {
            this.hidePopup();
            this.performRemove(view, hit, click.pageIndex, pointBox);
          },
        },
      ],
      { note: noteText || undefined }
    );
  }

  // ---- Core actions (0ms UI + background Web Worker incremental write) ----
  highlightCurrentSelection(view, color) {
    const ctx = this.tryGetSelectionContext();
    if (!ctx) {
      new Notice('pdfNote: select some text in the PDF first.');
      return;
    }
    this.performHighlight(ctx, color);
  }

  performHighlight(ctx, color) {
    const { view, pageIndex, innerBox, localRects, viewport, text } = ctx;
    const file = view.file;
    const { quadPoints, quads, box, pctRects } = buildPdfHighlightGeometry(
      localRects,
      innerBox,
      viewport
    );
    const id = makeId();

    window.getSelection()?.removeAllRanges();
    this.hidePopup();

    // 1. Instant 0ms visual overlay
    const overlayItem = {
      id,
      pageIndex,
      box,
      quads,
      pctRects,
      color,
      quote: text,
      note: '',
    };
    const list = this.sessionOverlays.get(file.path) || [];
    list.push(overlayItem);
    this.sessionOverlays.set(file.path, list);
    this.syncOverlaysAcrossViews(file.path, pageIndex);

    // 2. Enqueue silent background Worker write (no reload, no manual save!)
    this.enqueueOp(file, {
      type: 'add',
      id,
      pageIndex,
      quadPoints,
      box,
      color,
      quote: text,
      opacity: 1,
    });
  }

  performSetNote(view, hit, pageIndex, pointBox, note) {
    const file = view.file;
    const trimmed = (note || '').trim();
    const id = hit.item.id || null;
    if (hit.source === 'session') {
      hit.item.note = trimmed;
    } else if (hit.item) {
      hit.item.note = trimmed;
    }
    this.enqueueOp(file, {
      type: 'note',
      id,
      pageIndex,
      box: hit.item.box || pointBox,
      note: trimmed,
    });
  }

  performRemove(view, hit, pageIndex, pointBox, opts = {}) {
    const file = view.file;
    const id = hit.item.id || null;
    const deferReload = !!opts.deferReload;

    if (hit.source === 'session') {
      // Remove instantly at 0ms — zero reload!
      const list = (this.sessionOverlays.get(file.path) || []).filter((h) => h.id !== id);
      this.sessionOverlays.set(file.path, list);
      this.syncOverlaysAcrossViews(file.path, pageIndex);

      // If the matching 'add' is still waiting in queue, cancel it right away!
      const q = this.queues.get(file.path);
      if (q) {
        const pendingAddIdx = q.ops.findIndex((o) => o.type === 'add' && o.id === id);
        if (pendingAddIdx !== -1) {
          q.ops = q.ops.filter((o) => o.id !== id);
          return;
        }
      }
      this.enqueueOp(file, {
        type: 'remove',
        id,
        pageIndex,
        box: hit.item.box || pointBox,
        needsReload: false,
      });
      return;
    }

    // Pre-existing highlight baked into the PDF canvas:
    // If deleting inside the Highlights modal (deferReload), keep writing silently
    // in the Worker with zero reload/curtain until the modal closes!
    if (id) {
      const rem = this.removedIds.get(file.path) || new Set();
      rem.add(id);
      this.removedIds.set(file.path, rem);
    }
    this.enqueueOp(
      file,
      {
        type: 'remove',
        id,
        pageIndex,
        box: hit.item.box || pointBox,
        needsReload: !deferReload,
      },
      deferReload ? null : view
    );
  }

  refreshViewSmoothly(view) {
    if (!view || !view.file) return;
    createReloadCurtain(view);
    if (typeof view.onLoadFile === 'function') {
      view.onLoadFile(view.file);
    }
  }

  scheduleViewRefreshWhenIdle(view) {
    if (!view || !view.file) return;
    const q = this.queues.get(view.file.path);
    if (q && (q.inFlight || q.ops.length > 0)) {
      q.reloadViewWhenIdle = view;
      return;
    }
    this.refreshViewSmoothly(view);
  }

  async removeHighlightAtLastClick(view) {
    const click = this.lastPdfClick;
    if (!click || click.path !== view.file.path) {
      new Notice('pdfNote: click on a highlight first.');
      return;
    }
    const pointBox = this.resolveClickPointBox(view, click);
    if (!pointBox) return;
    const diskIndex = await this.getDiskIndex(view.file);
    const hit = this.findBestHighlightAt(view.file.path, click.pageIndex, pointBox, diskIndex);
    if (!hit) {
      new Notice('pdfNote: no highlight found where you clicked.');
      return;
    }
    this.performRemove(view, hit, click.pageIndex, pointBox);
  }

  // ---- Serialized per-file Web Worker write queue ----
  enqueueOp(file, op, viewForReload = null) {
    let q = this.queues.get(file.path);
    if (!q) {
      q = { ops: [], inFlight: false, reloadView: null };
      this.queues.set(file.path, q);
    }
    q.ops.push(op);
    if (op.needsReload && viewForReload) {
      q.reloadView = viewForReload;
    }
    if (!q.inFlight) {
      this.flushQueue(file);
    }
  }

  async flushQueue(file) {
    const q = this.queues.get(file.path);
    if (!q || q.inFlight || q.ops.length === 0) return;

    q.inFlight = true;
    this.updateSavingDots(file.path, true);

    while (q.ops.length > 0) {
      const batch = q.ops.splice(0);
      const needsReload = batch.some((o) => o.needsReload);
      const reloadView = q.reloadView;
      if (needsReload) q.reloadView = null;

      try {
        const raw = await this.app.vault.readBinary(file);
        const res = await this.worker.call(
          { action: 'applyOps', bytes: raw, ops: batch },
          [raw]
        );
        if (res.changed && res.buffer) {
          if (needsReload && reloadView) {
            const curtain = createReloadCurtain(reloadView);
            this.indexCache.delete(file.path);
            await this.app.vault.modifyBinary(file, res.buffer);
            // Let Obsidian's native onModify trigger one smooth refresh behind curtain
            if (!curtain) {
              // No visible canvas curtain needed
            }
          } else {
            this.recordSelfWriteToken(file.path, res.buffer.byteLength);
            this.indexCache.delete(file.path);
            await this.app.vault.modifyBinary(file, res.buffer);
          }
        }
      } catch (err) {
        console.error('pdfNote: failed to save highlight', err);
        new Notice(`pdfNote: failed to save highlight — ${err.message}`, 0);
      }
    }

    q.inFlight = false;
    this.updateSavingDots(file.path, false);

    if (q.reloadViewWhenIdle) {
      const v = q.reloadViewWhenIdle;
      q.reloadViewWhenIdle = null;
      this.refreshViewSmoothly(v);
    }
  }

  async getDiskIndex(file) {
    const key = `${file.path}:${file.stat.mtime}:${file.stat.size}`;
    const cached = this.indexCache.get(file.path);
    if (cached && cached.key === key) return cached.pages;

    const raw = await this.app.vault.readBinary(file);
    const res = await this.worker.call({ action: 'index', bytes: raw }, [raw]);
    const pages = new Map(res.pages || []);
    this.indexCache.set(file.path, { key, pages });
    return pages;
  }

  async getMergedHighlightsForModal(view) {
    const file = view.file;
    // Wait briefly if a write is currently in flight so index matches disk
    const q = this.queues.get(file.path);
    if (q?.inFlight) {
      await new Promise((r) => setTimeout(r, 120));
    }
    const diskMap = await this.getDiskIndex(file);
    const removed = this.removedIds.get(file.path) || new Set();
    const seenIds = new Set();
    const items = [];

    const pushItem = (h, pageIndex, source) => {
      if (h.id && removed.has(h.id)) return;
      if (h.id && seenIds.has(h.id)) return;
      if (h.id) seenIds.add(h.id);
      const pageNumber = pageIndex + 1;
      items.push({
        id: h.id || '',
        pageNumber,
        quote: h.quote || '',
        note: h.note || '',
        color: h.color || null,
        source,
        raw: h,
      });
    };

    for (const h of this.sessionOverlays.get(file.path) || []) {
      pushItem(h, h.pageIndex, 'session');
    }
    for (const [pageIndex, arr] of diskMap.entries()) {
      for (const h of arr) pushItem(h, pageIndex, 'disk');
    }

    items.sort((a, b) => a.pageNumber - b.pageNumber);
    return items;
  }

  // ---- Export & Flashcards ----
  async exportHighlightsToNote(view) {
    try {
      const items = await this.getMergedHighlightsForModal(view);
      const file = view.file;
      const outPath = getExportPath(file, '(highlights)');
      if (items.length === 0) {
        new Notice('pdfNote: no highlights in this PDF yet.');
        return;
      }
      const existing = this.app.vault.getAbstractFileByPath(outPath);
      if (existing && !(existing instanceof TFile)) {
        new Notice(`pdfNote: "${outPath}" is a folder, not a note.`);
        return;
      }
      const withLinks = items.map((it) => ({
        ...it,
        link: this.app.fileManager.generateMarkdownLink(
          file,
          outPath,
          `#page=${it.pageNumber}`,
          `p. ${it.pageNumber}`
        ),
      }));
      const sourceLink = this.app.fileManager.generateMarkdownLink(file, outPath);
      const md = buildExportMarkdown(withLinks, sourceLink);
      if (existing) {
        await this.app.vault.modify(existing, md);
      } else {
        const created = await this.app.vault.create(outPath, md);
        await this.app.workspace.getLeaf('tab').openFile(created);
      }
      new Notice(`Exported ${items.length} highlight${items.length === 1 ? '' : 's'} to ${outPath}.`);
    } catch (err) {
      new Notice(`pdfNote: export failed — ${err.message}`);
    }
  }

  async syncFlashcards(view) {
    try {
      const items = (await this.getMergedHighlightsForModal(view)).filter(
        (it) => (it.note || '').trim().length > 0
      );
      if (items.length === 0) {
        new Notice('pdfNote: add a note to a highlight first — the note becomes the question.');
        return;
      }
      const file = view.file;
      const outPath = getExportPath(file, '(flashcards)');
      const existing = this.app.vault.getAbstractFileByPath(outPath);
      if (existing && !(existing instanceof TFile)) {
        new Notice(`pdfNote: "${outPath}" is a folder, not a note.`);
        return;
      }
      const cards = items.map((it) => {
        const link = this.app.fileManager.generateMarkdownLink(
          file,
          outPath,
          `#page=${it.pageNumber}`,
          `p. ${it.pageNumber}`
        );
        return `${it.note.trim()}\n?\n${it.quote || '(highlight)'} (${link})`;
      });
      const md = `# Flashcards — ${file.basename}\n\n${cards.join('\n\n---\n\n')}\n`;
      if (existing) {
        await this.app.vault.modify(existing, md);
      } else {
        const created = await this.app.vault.create(outPath, md);
        await this.app.workspace.getLeaf('tab').openFile(created);
      }
      new Notice(`Synced ${items.length} flashcard${items.length === 1 ? '' : 's'} to ${outPath}.`);
    } catch (err) {
      new Notice(`pdfNote: flashcard sync failed — ${err.message}`);
    }
  }
}
