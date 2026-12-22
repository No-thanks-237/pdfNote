# pdfNote

Lightweight PDF highlighting and note-taking right inside Obsidian's **native PDF viewer** — with **zero lag**, **zero full-view reloads**, and **no manual saving**.

Highlights are written as standard PDF `/Highlight` annotations (with `/AP` multiply appearance streams, `QuadPoints`, `/Contents`, and `/StudyPDFQuote`) directly into the `.pdf` file via incremental updates, so they remain visible in Adobe Acrobat, Apple Preview, Zotero, and any standard PDF reader.

## Features

- **Native reader experience**: Keeps Obsidian's built-in PDF viewer untouched (toolbar, outline, thumbnails, search, zoom, split panes, `#page=N` links, and custom themes all work as usual).
- **Instant visual feedback**: Selecting text pops up a compact color bar; highlights appear immediately (`mix-blend-mode: multiply`, percentage-positioned inside each page so scrolling and zooming stay aligned).
- **Background Web Worker incremental writes**: All PDF parsing, editing, and incremental saving run off the main thread using `@cantoo/pdf-lib` inside an inline Web Worker with transferable `ArrayBuffer`s. Rapid edits are automatically queued and batched per file.
- **No reload flash on highlight or note edit**: Self-triggered file modification events are suppressed so adding highlights or editing notes never reloads the PDF or jumps back to page 1. External edits still reload normally.
- **Highlights & notes manager**: Click the `list-checks` icon in the PDF toolbar to browse all highlights, jump to any page, copy quotes, delete items (deletions inside the modal are batched silently in the background and refresh at most once when closing the modal), or export to `<PDF name> (highlights).md`.
- **Flashcard export**: Sync highlights that have attached notes into `<PDF name> (flashcards).md`.
- **Customizable colors**: Configure your highlight palette and default color in plugin settings.

## Commands

- **Highlight selection**: Highlight the current PDF selection using the default color.
- **Show all highlights and notes**: Open the highlights manager modal for the active PDF.
- **Export highlights to note**: Export all highlights and notes to a companion Markdown file.
- **Sync flashcards from notes**: Sync note-backed highlights to a companion flashcards file.
- **Remove highlight at last click**: Remove the highlight under your last click.

## Installation

### Via BRAT (recommended before Community Plugins approval)

1. Install and enable **BRAT** from Obsidian Community Plugins.
2. Add the repository `No-thanks-237/pdfNote`.
3. Enable **pdfNote** in **Settings → Community plugins**.

### Manual installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them into `<YourVault>/.obsidian/plugins/pdfnote/`.
3. Reload Obsidian and enable **pdfNote**.

## Building from source

```bash
npm install
npm run build
```

Output files are written to `dist/`.

## Notes & Compatibility

- **Desktop only**: Uses an inline Blob Web Worker and desktop PDF viewer hooks.
- **Internal hooks**: To prevent Obsidian's native PDF viewer from tearing down and reloading the entire document on every background self-write, `pdfNote` wraps `PDFView.prototype.onModify` / `onLoadFile` and rebinds existing PDF `vault.on('modify')` listeners, restoring everything cleanly when unloaded.
- **Incremental updates**: Unencrypted PDFs are updated incrementally (appending only changed objects and xref), which slightly increases file size by a few hundred bytes to tens of KB per edit — standard PDF behavior matching Acrobat and Preview. Encrypted PDFs with an empty password fall back to a full rewrite.
- **Study PDF compatibility**: Reads and writes the standard `/Highlight`, `/Contents`, and `/StudyPDFQuote` fields so existing Study PDF annotations remain readable.

## 中文简介

**pdfNote** 是一个轻量级 Obsidian PDF 高亮与批注插件，完整保留 Obsidian **原生 PDF 阅读器**的简洁外观与操作手感，同时通过 **Web Worker 后台增量写入 + 自身写入防重载** 实现：

- 划词即高亮（0 ms 立即渲染，正片叠底不遮挡文字，缩放与滚动始终贴合）
- 无需手动保存，后台队列自动批量增量写回 `.pdf` 原文件，兼容外部 PDF 阅读器
- 添加高亮、编辑笔记、删除本会话高光全程不重载、不闪白、不跳页
- 工具栏列表弹窗支持跳页、复制、批量删除（关闭弹窗时最多统一刷新 1 次）、导出 Markdown 笔记与闪卡

## License

MIT © [No-thanks-237](https://github.com/No-thanks-237)
