/*!
 * Typora header-link picker
 *
 * Indexes every Markdown header under the project folder (the folder open in
 * Typora's sidebar, or the current file's folder). Ctrl+Alt+K opens a
 * searchable list of those headers grouped by file; Enter turns the selected
 * text into [selected text](<relative-file>#header-slug).
 *
 * Loaded from window.html; needs the Electron builds of Typora (Windows/Linux).
 */
(function () {
  'use strict';

  var CONFIG = {
    extensions: ['md', 'markdown', 'mmd', 'mkd', 'mdwn', 'mdown', 'mdx'],
    ignoreDirs: ['node_modules'], // directories starting with "." are always skipped
    maxFiles: 20000,
    maxFileBytes: 5 * 1024 * 1024,
    maxRendered: 400
  };

  /* ------------------------------------------------------------------ *
   * Pure helpers (no DOM, no Typora) - also exported for tests in Node  *
   * ------------------------------------------------------------------ */

  /** Inline Markdown -> the text a renderer would show. */
  function plainText(md) {
    var code = [];
    var s = md.replace(/(`+)(.+?)\1(?!`)/g, function (m, ticks, body) {
      code.push(body.trim());
      return '\x00' + (code.length - 1) + '\x00';
    });
    s = s
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
      .replace(/<\/?[a-zA-Z][^>]*>/g, '')
      .replace(/(\*{1,3})(?=\S)(.+?)(?<=\S)\1/g, '$2')
      .replace(/(^|[^\p{L}\p{N}_])(_{1,3})(?=\S)(.+?)(?<=\S)\2(?![\p{L}\p{N}_])/gu, '$1$3')
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1')
      .replace(/\\([\\`*_{}\[\]()#+\-.!|<>~])/g, '$1');
    s = s.replace(/\x00(\d+)\x00/g, function (m, i) { return code[+i]; });
    return s.replace(/\s+/g, ' ').trim();
  }

  /** "Header Name" -> "header-name" (lower case, kebab case; GitHub-compatible). */
  function slugify(text) {
    return text.trim().toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, '')
      .replace(/\s/g, '-');
  }

  /** Markdown source -> [{level, text, slug, line}] */
  function parseHeaders(source) {
    var lines = source.replace(/^\u{FEFF}/u, '').split(/\r?\n/);
    var out = [], seen = Object.create(null);
    var i = 0, fence = null;

    function add(level, raw, line) {
      var text = plainText(raw);
      var base = slugify(text);
      if (!text || !base) return;
      var slug = base;
      while (slug in seen) { seen[base]++; slug = base + '-' + seen[base]; }
      seen[slug] = 0;
      out.push({ level: level, text: text, slug: slug, line: line });
    }

    if (/^---\s*$/.test(lines[0] || '')) { // YAML front matter
      for (var j = 1; j < lines.length; j++) {
        if (/^(---|\.\.\.)\s*$/.test(lines[j])) { i = j + 1; break; }
      }
    }
    var first = i;

    for (; i < lines.length; i++) {
      var line = lines[i], m;
      if (fence) {
        m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
        continue;
      }
      if ((m = /^ {0,3}(`{3,}|~{3,})/.exec(line))) { fence = m[1]; continue; }

      if ((m = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line))) {
        add(m[1].length, m[2].replace(/(^|[ \t])#+$/, ''), i);
        continue;
      }
      // Setext: one line of text underlined with === or ---
      if ((m = /^ {0,3}(=+|-+)[ \t]*$/.exec(line)) && i > first) {
        var prev = lines[i - 1];
        var before = i - 2 >= first ? lines[i - 2] : '';
        if (/\S/.test(prev) && !/\S/.test(before) &&
            !/^( {4}|\t| {0,3}(#{1,6}[ \t]|>|[-*+][ \t]|\d+[.)][ \t]|\||=+[ \t]*$|-+[ \t]*$|<))/.test(prev)) {
          add(m[1][0] === '=' ? 1 : 2, prev, i - 1);
        }
      }
    }
    return out;
  }

  /** Link target for toFile as seen from fromDir, e.g. "../admin/Some%20File.md". */
  function relLink(fromDir, toFile, P) {
    var rel = P.relative(fromDir, toFile).split(P.sep).join('/');
    return rel.replace(/[ ()<>\[\]#?%"]/g, function (c) {
      return '%' + c.charCodeAt(0).toString(16).toUpperCase();
    });
  }

  /** Wraps the selection in a link; surrounding whitespace stays outside the brackets. */
  function buildLink(selected, header, target) {
    var sel = (selected || '').replace(/\u{200b}/gu, '').replace(/\xa0/g, ' ').replace(/\s*[\r\n]+\s*/g, ' ');
    var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(sel);
    var label = m[2] || header.text;
    return m[1] + '[' + label.replace(/([\[\]])/g, '\\$1') + '](' + target + '#' + header.slug + ')' + m[3];
  }

  /** Every whitespace-separated term must appear in the header text or the file path. */
  function filter(files, query, limit) {
    var tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    var groups = [], total = 0, shown = 0;
    files.forEach(function (f) {
      var rel = f.rel.toLowerCase(), items = [];
      f.headers.forEach(function (h) {
        var text = h.text.toLowerCase();
        for (var t = 0; t < tokens.length; t++) {
          if (text.indexOf(tokens[t]) < 0 && rel.indexOf(tokens[t]) < 0) return;
        }
        total++;
        if (shown < limit) { items.push(h); shown++; }
      });
      if (items.length) groups.push({ file: f, items: items });
    });
    return { groups: groups, total: total, shown: shown, tokens: tokens };
  }

  var core = {
    CONFIG: CONFIG, plainText: plainText, slugify: slugify, parseHeaders: parseHeaders,
    relLink: relLink, buildLink: buildLink, filter: filter
  };

  if (typeof window === 'undefined') { // loaded by Node (tests)
    if (typeof module !== 'undefined') module.exports = core;
    return;
  }
  if (window.__tyHeaderLink) return;
  window.__tyHeaderLink = core;

  var req = window.reqnode || window.require;
  if (typeof req !== 'function') {
    console.warn('[header-link] Node integration is not available in this Typora build; plugin disabled.');
    return;
  }
  var fsp = req('fs').promises, P = req('path');

  /* ------------------------------------------------------------------ *
   * Index                                                               *
   * ------------------------------------------------------------------ */

  var EXT = new RegExp('\\.(' + CONFIG.extensions.join('|') + ')$', 'i');
  var index = { root: '', files: new Map(), sorted: [], running: null, ready: false };

  function currentFile() {
    var F = window.File || {};
    return F.filePath || (F.bundle && F.bundle.filePath) || '';
  }

  function projectRoot() {
    var root = '';
    try { root = (window.File.getMountFolder && window.File.getMountFolder()) || ''; } catch (e) {}
    if (!root && currentFile()) root = P.dirname(currentFile());
    return root;
  }

  function samePath(a, b) {
    if (!a || !b) return false;
    a = P.normalize(a); b = P.normalize(b);
    return P.sep === '\\' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  function pool(items, size, worker) {
    var next = 0;
    function run() {
      if (next >= items.length) return Promise.resolve();
      return worker(items[next++]).then(run);
    }
    var runners = [];
    for (var i = 0; i < size; i++) runners.push(run());
    return Promise.all(runners);
  }

  async function build() {
    var root = projectRoot();
    if (root !== index.root) {
      index.root = root; index.files = new Map(); index.sorted = []; index.ready = false;
    }
    if (!root) return;

    var found = [], dirs = [root];
    while (dirs.length && found.length < CONFIG.maxFiles) {
      var dir = dirs.pop(), entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { continue; }
      for (var k = 0; k < entries.length; k++) {
        var ent = entries[k], name = ent.name;
        if (ent.isDirectory()) {
          if (name[0] !== '.' && CONFIG.ignoreDirs.indexOf(name) < 0) dirs.push(P.join(dir, name));
        } else if (ent.isFile() && EXT.test(name)) {
          found.push(P.join(dir, name));
        }
      }
    }

    var files = new Map(), previous = index.files;
    await pool(found, 16, async function (abs) {
      try {
        var st = await fsp.stat(abs), old = previous.get(abs);
        if (old && old.mtimeMs === st.mtimeMs && old.size === st.size) { files.set(abs, old); return; }
        if (st.size > CONFIG.maxFileBytes) return;
        var text = await fsp.readFile(abs, 'utf8');
        files.set(abs, {
          abs: abs,
          rel: P.relative(root, abs).split(P.sep).join('/'),
          mtimeMs: st.mtimeMs,
          size: st.size,
          headers: parseHeaders(text)
        });
      } catch (e) { /* unreadable file: leave it out */ }
    });

    if (index.root !== root) return; // project switched while scanning
    index.files = files;
    index.sorted = Array.from(files.values()).sort(function (a, b) {
      return a.rel.localeCompare(b.rel, undefined, { numeric: true, sensitivity: 'base' });
    });
    index.ready = true;
  }

  function refresh() {
    if (!index.running) {
      index.running = build()
        .catch(function (e) { console.error('[header-link] indexing failed', e); })
        .then(function () { index.running = null; });
    }
    return index.running;
  }

  /* ------------------------------------------------------------------ *
   * Picker                                                              *
   * ------------------------------------------------------------------ */

  var CSS = [
    '#ty-hl-overlay{position:fixed;inset:0;z-index:99999;display:none}',
    '#ty-hl-panel{position:fixed;top:12vh;left:50%;transform:translateX(-50%);width:640px;max-width:90vw;max-height:70vh;',
    'display:flex;flex-direction:column;background:var(--bg-color,#fff);color:var(--text-color,#333);',
    'border:1px solid var(--window-border,rgba(128,128,128,.4));border-radius:6px;box-shadow:0 8px 32px rgba(0,0,0,.3);',
    'font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:1.4;overflow:hidden}',
    '#ty-hl-input{flex:none;box-sizing:border-box;width:100%;margin:0;padding:10px 12px;border:0;border-bottom:1px solid var(--window-border,rgba(128,128,128,.4));',
    'border-radius:0;outline:0;box-shadow:none;background:transparent;color:inherit;font:inherit;font-size:15px}',
    '#ty-hl-list{flex:1 1 auto;overflow-y:auto;min-height:0}',
    '.ty-hl-file{position:sticky;top:0;padding:4px 12px;font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
    'background:var(--side-bar-bg-color,#f3f3f3);color:var(--control-text-color,#666)}',
    '.ty-hl-item{padding:4px 12px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ty-hl-item.active{background:var(--active-file-bg-color,#dbe7fb);color:var(--active-file-text-color,inherit)}',
    '.ty-hl-lv{display:inline-block;margin-right:8px;font-family:var(--monospace,monospace);font-size:12px;opacity:.45}',
    '.ty-hl-item mark{padding:0;border-radius:2px;background:var(--search-select-bg-color,#ffe58f);color:var(--search-select-text-color,inherit)}',
    '#ty-hl-status{flex:none;padding:4px 12px;font-size:11px;opacity:.65;border-top:1px solid var(--window-border,rgba(128,128,128,.4))}'
  ].join('');

  var ui = null;
  var picker = { open: false, ctx: null, items: [], active: -1, query: null };

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    for (var k in attrs) node.setAttribute(k, attrs[k]);
    if (text != null) node.textContent = text;
    return node;
  }

  function ensureUi() {
    if (ui) return ui;
    document.head.appendChild(el('style', { id: 'ty-hl-style' }, CSS));
    var overlay = el('div', { id: 'ty-hl-overlay' });
    var panel = el('div', { id: 'ty-hl-panel', role: 'dialog', 'aria-label': 'Link to header' });
    var input = el('input', {
      id: 'ty-hl-input', type: 'text', placeholder: 'Link to header…',
      autocomplete: 'off', spellcheck: 'false'
    });
    var list = el('div', { id: 'ty-hl-list' });
    var status = el('div', { id: 'ty-hl-status' });
    panel.appendChild(input); panel.appendChild(list); panel.appendChild(status);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) { e.preventDefault(); closePicker(true); }
    });
    // Keep every key typed in the picker away from Typora's own handlers.
    panel.addEventListener('keydown', function (e) { onKey(e); e.stopPropagation(); });
    panel.addEventListener('keyup', function (e) { e.stopPropagation(); });
    panel.addEventListener('keypress', function (e) { e.stopPropagation(); });
    input.addEventListener('input', function () { render(); });
    list.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep focus in the input
    list.addEventListener('mousemove', function (e) {
      var row = e.target.closest && e.target.closest('.ty-hl-item');
      if (row) setActive(+row.getAttribute('data-i'), false);
    });
    list.addEventListener('click', function (e) {
      var row = e.target.closest && e.target.closest('.ty-hl-item');
      if (row) choose(+row.getAttribute('data-i'));
    });
    ui = { overlay: overlay, input: input, list: list, status: status };
    return ui;
  }

  /** Where the caret/selection is right now, or null if it is not in the document. */
  function capture(ed) {
    var cm = null;
    if (ed.sourceView && ed.sourceView.inSourceMode && ed.sourceView.cm) {
      cm = ed.sourceView.cm;
    } else {
      var active = document.activeElement;
      var cmEl = active && active.closest && active.closest('.CodeMirror');
      cm = (cmEl && cmEl.CodeMirror) || null;
    }
    if (cm) return { cm: cm, text: cm.getSelection() };

    var area = ed.writingArea || document.querySelector('#write');
    var sel = window.getSelection();
    if (!area || !sel.rangeCount || !area.contains(sel.anchorNode)) return null;
    var ctx = { text: sel.toString(), range: sel.getRangeAt(0).cloneRange(), cursor: null, area: area };
    try { ctx.cursor = ed.selection.buildUndo(); } catch (e) {}
    return ctx;
  }

  /** Puts the caret/selection back where capture() found it. */
  function restore(ctx) {
    if (ctx.cm) { ctx.cm.focus(); return; }
    var ed = window.File.editor;
    if (ctx.cursor && typeof ed.restoreLastCursor === 'function') {
      ed.lastCursor = ctx.cursor;
      ed.restoreLastCursor();
      return;
    }
    ctx.area.focus();
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(ctx.range);
  }

  function insert(ctx, markdown) {
    if (ctx.cm) { ctx.cm.replaceSelection(markdown); ctx.cm.focus(); return; }
    restore(ctx);
    var ed = window.File.editor;
    if (typeof ed.insertText === 'function') ed.insertText(markdown); // replaces the selection, re-parses the block
    else document.execCommand('insertText', false, markdown);
  }

  function viewFiles() {
    var ctx = picker.ctx;
    return index.sorted.map(function (f) {
      return ctx.live && samePath(f.abs, ctx.file) ? Object.assign({}, f, { headers: ctx.live }) : f;
    }).filter(function (f) { return f.headers.length; });
  }

  function highlight(node, text, tokens) {
    var lower = text.toLowerCase(), hit = new Array(text.length), any = false;
    tokens.forEach(function (t) {
      for (var at = lower.indexOf(t); at >= 0; at = lower.indexOf(t, at + t.length)) {
        for (var c = at; c < at + t.length; c++) hit[c] = true;
        any = true;
      }
    });
    if (!any || lower.length !== text.length) { node.appendChild(document.createTextNode(text)); return; }
    for (var i = 0; i < text.length;) {
      var j = i;
      while (j < text.length && !!hit[j] === !!hit[i]) j++;
      node.appendChild(hit[i] ? el('mark', {}, text.slice(i, j)) : document.createTextNode(text.slice(i, j)));
      i = j;
    }
  }

  function render() {
    if (!picker.open) return;
    var query = ui.input.value;
    var keep = query === picker.query && picker.items[picker.active];
    var result = filter(viewFiles(), query, CONFIG.maxRendered);
    var frag = document.createDocumentFragment();
    var items = [], active = 0;

    result.groups.forEach(function (g) {
      frag.appendChild(el('div', { 'class': 'ty-hl-file', title: g.file.abs }, g.file.rel));
      g.items.forEach(function (h) {
        var row = el('div', { 'class': 'ty-hl-item', 'data-i': items.length, title: g.file.rel + '#' + h.slug });
        row.style.paddingLeft = (12 + (h.level - 1) * 14) + 'px';
        row.appendChild(el('span', { 'class': 'ty-hl-lv' }, '#'.repeat(h.level)));
        highlight(row, h.text, result.tokens);
        frag.appendChild(row);
        if (keep && keep.file.abs === g.file.abs && keep.header.slug === h.slug) active = items.length;
        items.push({ file: g.file, header: h, row: row });
      });
    });

    ui.list.textContent = '';
    ui.list.appendChild(frag);
    picker.items = items;
    picker.query = query;
    picker.active = -1;
    if (!keep) ui.list.scrollTop = 0;
    setActive(active, true);

    var status;
    if (!index.root) status = 'Open a folder or save this file to index its headers.';
    else if (!index.ready) status = 'Indexing ' + index.root + '…';
    else if (!result.total) status = query ? 'No matching headers' : 'No headers found in ' + index.root;
    else {
      status = (result.shown < result.total ? result.shown + ' of ' + result.total : result.total) +
        ' header' + (result.total === 1 ? '' : 's') + ' in ' + result.groups.length +
        ' file' + (result.groups.length === 1 ? '' : 's') +
        (result.shown < result.total ? ' — type to narrow' : '') +
        (index.running ? ' · refreshing…' : '');
    }
    ui.status.textContent = status;
  }

  function setActive(i, scroll) {
    var items = picker.items;
    if (!items.length) { picker.active = -1; return; }
    i = Math.max(0, Math.min(items.length - 1, i));
    if (i === picker.active) return;
    if (items[picker.active]) items[picker.active].row.classList.remove('active');
    items[i].row.classList.add('active');
    picker.active = i;
    if (scroll) {
      if (i === 0) ui.list.scrollTop = 0; // also reveals the sticky file name
      else items[i].row.scrollIntoView({ block: 'nearest' });
    }
  }

  function onKey(e) {
    if (e.isComposing || e.keyCode === 229) return;
    var page = Math.max(1, Math.floor(ui.list.clientHeight / 28) - 1);
    switch (e.key) {
      case 'ArrowDown': setActive(picker.active + 1, true); break;
      case 'ArrowUp': setActive(picker.active - 1, true); break;
      case 'PageDown': setActive(picker.active + page, true); break;
      case 'PageUp': setActive(picker.active - page, true); break;
      case 'Enter': choose(picker.active); break;
      case 'Escape': closePicker(true); break;
      case 'Tab': break;
      default: return;
    }
    e.preventDefault();
  }

  function openPicker() {
    var F = window.File, ed = F && F.editor;
    if (!ed || F.isLocked) return;
    var ctx = capture(ed);
    if (!ctx) return;
    ctx.file = currentFile();
    try { if (ctx.file) ctx.live = parseHeaders(ed.getMarkdown()); } catch (e) {} // unsaved edits of this file
    picker.ctx = ctx;
    picker.query = null;
    picker.items = [];
    ensureUi();
    ui.input.value = '';
    ui.overlay.style.display = 'block';
    picker.open = true;
    render();
    ui.input.focus();
    refresh().then(render);
  }

  function closePicker(restoreCaret) {
    if (!picker.open) return;
    picker.open = false;
    ui.overlay.style.display = 'none';
    ui.list.textContent = '';
    picker.items = [];
    if (restoreCaret && picker.ctx) {
      try { restore(picker.ctx); } catch (e) { console.error('[header-link]', e); }
    }
  }

  function choose(i) {
    var item = picker.items[i], ctx = picker.ctx;
    if (!item || !ctx) return;
    closePicker(false);
    var fromDir = ctx.file ? P.dirname(ctx.file) : index.root;
    var markdown = buildLink(ctx.text, item.header, relLink(fromDir, item.file.abs, P));
    try { insert(ctx, markdown); } catch (e) { console.error('[header-link] could not insert link', e); }
  }

  /* ------------------------------------------------------------------ *
   * Wiring                                                              *
   * ------------------------------------------------------------------ */

  window.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey && e.altKey && !e.shiftKey && !e.metaKey)) return;
    if (e.code !== 'KeyK' && String(e.key).toLowerCase() !== 'k') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    if (picker.open) closePicker(true); else openPicker();
  }, true);

  var lastFocusScan = 0;
  window.addEventListener('focus', function () { // pick up files changed outside Typora
    if (Date.now() - lastFocusScan < 5000) return;
    lastFocusScan = Date.now();
    refresh();
  });

  (function whenReady(tries) {
    if (window.File && window.File.editor) { refresh(); return; }
    if (tries < 300) setTimeout(function () { whenReady(tries + 1); }, 200);
  })(0);

  core.refresh = refresh;
  core.index = index;
})();
