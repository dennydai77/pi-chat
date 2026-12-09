// <pi-chat>: a chat panel for the pi-chat backend. One file, no framework, no dependencies.
//
//   <script type="module" src="pi-chat.js"></script>
//   <pi-chat endpoint="http://127.0.0.1:8770"></pi-chat>
//   <script type="module">
//     const chat = document.querySelector('pi-chat');
//     chat.token = PiChat.takeTokenFromHash();   // from ...#chat=<token>, then removed from the address bar
//     chat.connect();
//   </script>
//
// Rules this file keeps:
//   * The token only ever travels in the Authorization header. It is never put in a URL.
//   * Nothing received is ever parsed as HTML. Every piece of text reaches the page through
//     textContent / createTextNode; markdown is turned into a small fixed set of elements.
//   * The tool list shown is the one Pi itself reported through the backend.
//   * A conversation the backend has ended is never silently replaced by a new one.

const RETRIES = 5;
const RETRY_BASE_MS = 600;

// ---- markdown: text -> a small tree -> DOM, never through innerHTML -------------------------

// Block types: p, h (level 1-3), ul, ol, pre, table. Inline types: text, code, strong, em.
// Anything this does not recognise stays what it is: text.
export function parseInline(text) {
  const out = [];
  const pattern = /(`+)([\s\S]*?)\1|\*\*([^*\n]+)\*\*|(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g;
  let last = 0, m;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) out.push({ type: 'text', text: text.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ type: 'code', text: m[2] });
    else if (m[3] !== undefined) out.push({ type: 'strong', text: m[3] });
    else out.push({ type: 'em', text: m[4] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ type: 'text', text: text.slice(last) });
  return out;
}

const isTableRow = (line) => /^\s{0,3}\|.*\|\s*$/.test(line);
const isTableRule = (line) => /^\s{0,3}\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line) || /^\s{0,3}\|(\s*:?-{2,}:?\s*\|)+\s*$/.test(line);
/** "| a | b \\| c |" -> ["a", "b | c"]: cells are text, split on bars that are not escaped. */
function splitRow(line) {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
}

export function parseMarkdown(source) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  // Where a numbered list would pick up again. Models often write "1." then some indented
  // lines, then "2.": that is one list in the reader's eyes, though each run of items is its
  // own <ol>. The count survives indented lines and blank ones, and is dropped by anything else.
  let nextNumber = 0;
  while (i < lines.length) {
    const line = lines[i];
    const indented = /^(\s{2,}|\t)\S/.test(line);
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s{0,3}${fence[1][0]}{${fence[1].length},}\\s*$`).test(lines[i])) body.push(lines[i++]);
      i++;                                           // the closing fence, or the end while still streaming
      blocks.push({ type: 'pre', lang: fence[2], text: body.join('\n') });
      if (!indented) nextNumber = 0;
      continue;
    }
    if (!line.trim()) { i++; continue; }
    // a table: a row of cells, then a row of dashes, then more rows
    if (isTableRow(line) && i + 1 < lines.length && isTableRule(lines[i + 1])) {
      const header = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : /^:-+/.test(c) ? 'left' : ''));
      const rows = [];
      i += 2;
      while (i < lines.length && isTableRow(lines[i]) && rows.length < 500) rows.push(splitRow(lines[i++]));
      blocks.push({ type: 'table', align, header: header.map(parseInline), rows: rows.map((r) => r.slice(0, header.length).map(parseInline)) });
      if (!indented) nextNumber = 0;
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) { blocks.push({ type: 'h', level: heading[1].length, children: parseInline(heading[2]) }); i++; nextNumber = 0; continue; }
    const bullet = /^\s{0,6}[-*+]\s+(.*)$/, numbered = /^\s{0,6}(\d{1,3})[.)]\s+(.*)$/;
    if (numbered.test(line)) {
      const first = Number(line.match(numbered)[1]);
      // "1." after an interrupted list means "the next one"; any other number means what it says
      const start = first === 1 && nextNumber > 1 && /^\d/.test(line) ? nextNumber : first;
      const items = [];
      while (i < lines.length && numbered.test(lines[i])) items.push(parseInline(lines[i++].match(numbered)[2]));
      blocks.push({ type: 'ol', start, items });
      nextNumber = start + items.length;
      continue;
    }
    if (bullet.test(line)) {
      const items = [];
      while (i < lines.length && bullet.test(lines[i])) items.push(parseInline(lines[i++].match(bullet)[1]));
      blocks.push({ type: 'ul', items });
      if (!indented) nextNumber = 0;                 // a nested bullet list belongs to the item above it
      continue;
    }
    // Always take this line: nothing above wanted it. The conditions below are looser than the ones
    // above (a fence followed by more text, a heading with U+2028 in it), so they may refuse it
    // too, and a line that nobody takes would be looked at forever.
    const para = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !/^\s{0,3}(`{3,}|~{3,})/.test(lines[i]) && !/^#{1,3}\s/.test(lines[i])
      && !bullet.test(lines[i]) && !numbered.test(lines[i])
      && !(isTableRow(lines[i]) && i + 1 < lines.length && isTableRule(lines[i + 1]))) para.push(lines[i++]);
    blocks.push({ type: 'p', children: parseInline(para.join('\n')) });
    if (!indented) nextNumber = 0;
  }
  return blocks;
}

const INLINE_TAG = { code: 'code', strong: 'strong', em: 'em' };

function inlineNodes(doc, children) {
  return children.map((c) => {
    if (c.type === 'text') return doc.createTextNode(c.text);
    const el = doc.createElement(INLINE_TAG[c.type]);
    el.textContent = c.text;
    return el;
  });
}

/** Build DOM for markdown. Only p, h4-h6, ul, ol, li, pre, code, strong, em, table, thead, tbody, tr, th, td and text nodes are ever created. */
export function renderMarkdown(doc, source) {
  const root = doc.createDocumentFragment();
  for (const block of parseMarkdown(source)) {
    if (block.type === 'pre') {
      const pre = doc.createElement('pre'), code = doc.createElement('code');
      code.textContent = block.text;
      pre.append(code);
      root.append(pre);
    } else if (block.type === 'table') {
      const table = doc.createElement('table'), head = doc.createElement('thead'), body = doc.createElement('tbody');
      const row = (cells, tag) => {
        const tr = doc.createElement('tr');
        cells.forEach((cell, k) => {
          const td = doc.createElement(tag);
          if (block.align[k]) td.style.textAlign = block.align[k];      // one of three fixed words, set as a property
          td.append(...inlineNodes(doc, cell));
          tr.append(td);
        });
        return tr;
      };
      head.append(row(block.header, 'th'));
      for (const cells of block.rows) body.append(row(cells, 'td'));
      table.append(head, body);
      root.append(table);
    } else if (block.type === 'ul' || block.type === 'ol') {
      const list = doc.createElement(block.type);
      if (block.type === 'ol' && block.start !== 1) list.start = block.start;   // a number, set as a property
      for (const item of block.items) {
        const li = doc.createElement('li');
        li.append(...inlineNodes(doc, item));
        list.append(li);
      }
      root.append(list);
    } else {
      const el = doc.createElement(block.type === 'h' ? `h${block.level + 3}` : 'p');
      el.append(...inlineNodes(doc, block.children));
      root.append(el);
    }
  }
  return root;
}

/**
 * Does this answer state data: a number, or rows of a list or table? Used, in strict mode, to
 * flag answers that present such things in a turn where nothing was queried.
 */
export function looksLikeData(text) {
  const t = String(text ?? '').replace(/`[^`]*`/g, ' ');
  if (/\d/.test(t)) return true;
  const rows = t.split('\n').filter((l) => /^\s*([-*+]|\|)\s*\S/.test(l));
  return rows.length >= 2;
}

// ---- the event stream: frames separated by a blank line -------------------------------------

/** Feed it text chunks; it calls onEvent(event, id) for every complete "data:" frame. */
export function createFrameParser(onEvent) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      let id = null, data = null;
      for (const line of frame.split('\n')) {
        if (line.startsWith('id: ')) id = Number(line.slice(4));
        else if (line.startsWith('data: ')) data = line.slice(6);
      }
      if (data === null) continue;                   // a comment, such as the keep-alive
      let event;
      try { event = JSON.parse(data); } catch { continue; }
      if (event && typeof event === 'object') onEvent(event, id);
    }
  };
}

// ---- the element -----------------------------------------------------------------------------

// ---- attachments ----

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const TEXT_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'html', 'htm', 'css',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'swift', 'php', 'sh', 'bash', 'zsh', 'ps1',
  'bat', 'sql', 'log', 'env', 'gitignore', 'dockerfile', 'makefile', 'srt', 'vtt', 'tex', 'rst', 'org', 'properties', 'gradle', 'lua', 'r', 'pl', 'vue', 'svelte']);
const MAX_IMAGE_SIDE = 2048;     // larger images are scaled down before sending: models do not see more than this anyway

/** What a file can be sent as: 'image' (to the model), 'text' (quoted into the message), 'pdf' or 'other' (not sent). */
export function attachmentKind(name, type) {
  const mime = String(type || '').toLowerCase();
  if (IMAGE_TYPES.includes(mime)) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  const base = String(name || '').toLowerCase().split('/').pop();
  const ext = base.includes('.') ? base.split('.').pop() : base;
  if (ext === 'pdf') return 'pdf';
  if (mime.startsWith('text/') || /^application\/(json|xml|x-yaml|yaml|x-sh|javascript|x-ndjson|sql)$/.test(mime) || TEXT_EXTENSIONS.has(ext)) return 'text';
  return 'other';
}

// Chunk types an image may have. Anything else in a PNG or WebP is refused: it is a place to hide data.
const PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI', 'tEXt', 'zTXt',
  'iTXt', 'bKGD', 'hIST', 'pHYs', 'sPLT', 'eXIf', 'tIME', 'acTL', 'fcTL', 'fdAT', 'oFFs', 'pCAL', 'sCAL', 'sTER', 'gIFg',
  'caBX',      // C2PA content credentials (images from AI generators, some cameras)
  'iDOT']);    // written by macOS into screenshots
const WEBP_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP', 'EXIF', 'XMP ']);

/** The image type the bytes really are (a JPEG named .png is a JPEG), or '' when none of the four. */
export function sniffImageType(b) {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length > 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP') return 'image/webp';
  return '';
}

/**
 * Check that an image file is only an image: its structure can be walked from start to end
 * marker, it has no chunk of an unknown type, and nothing follows its end. Returns null when it
 * is fine, or the reason it is refused. Metadata in its usual places (EXIF, XMP, comments) is
 * allowed here; the component removes it by drawing the image again before sending.
 */
export function inspectImage(b, mimeType) {
  const n = b.length;
  const ascii = (at, len) => String.fromCharCode(...b.subarray(at, at + len));
  const u32be = (at) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
  const u32le = (at) => b[at] + (b[at + 1] << 8) + (b[at + 2] << 16) + ((b[at + 3] << 24) >>> 0);
  // after the end marker only zero padding (left by some encoders) is allowed: zeros carry nothing
  const after = (end) => (end > n ? '檔案不完整' : b.subarray(end).every((x) => x === 0) ? null : `圖片結尾後面還夾帶了 ${n - end} bytes 的資料`);
  if (mimeType === 'image/png') {
    if (n < 8 || u32be(0) !== 0x89504e47 || u32be(4) !== 0x0d0a1a0a) return '不是 PNG 檔';
    let i = 8;
    for (let first = true; ; first = false) {
      if (i + 12 > n) return '檔案不完整';
      const type = ascii(i + 4, 4);
      if (first && type !== 'IHDR') return '不是 PNG 檔';
      if (!PNG_CHUNKS.has(type)) return `含有不明的資料區塊（${/^[A-Za-z]{4}$/.test(type) ? type : '無法辨識'}）`;
      i += 12 + u32be(i);
      if (type === 'IEND') return after(i);
    }
  }
  if (mimeType === 'image/jpeg') {
    if (n < 4 || b[0] !== 0xff || b[1] !== 0xd8) return '不是 JPEG 檔';
    let i = 2;
    while (i + 1 < n) {
      if (b[i] !== 0xff) return '檔案結構不正確';
      const m = b[i + 1];
      if (m === 0xff) { i += 1; continue; }                          // fill byte
      if (m === 0xd9) return after(i + 2);                           // end of image
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      if (i + 3 >= n) return '檔案不完整';
      i += 2 + ((b[i + 2] << 8) | b[i + 3]);
      if (m === 0xda) {                                              // start of scan: compressed data up to the next marker
        while (i + 1 < n && !(b[i] === 0xff && b[i + 1] !== 0x00 && !(b[i + 1] >= 0xd0 && b[i + 1] <= 0xd7) && b[i + 1] !== 0xff)) i += 1;
      }
    }
    return '檔案不完整';
  }
  if (mimeType === 'image/gif') {
    if (n < 13 || !/^GIF8[79]a$/.test(ascii(0, 6))) return '不是 GIF 檔';
    let i = 13 + (b[10] & 0x80 ? 3 * 2 ** ((b[10] & 7) + 1) : 0);
    const blocks = () => { while (i < n && b[i] !== 0) i += 1 + b[i]; i += 1; };
    while (i < n) {
      if (b[i] === 0x3b) return after(i + 1);                        // trailer
      if (b[i] === 0x21) { i += 2; blocks(); continue; }             // extension
      if (b[i] === 0x2c) {                                           // image
        if (i + 10 > n) return '檔案不完整';
        const flags = b[i + 9];
        i += 10 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0) + 1;
        blocks();
        continue;
      }
      return '檔案結構不正確';
    }
    return '檔案不完整';
  }
  if (mimeType === 'image/webp') {
    if (n < 20 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP') return '不是 WebP 檔';
    const end = 8 + u32le(4);
    if (end > n) return '檔案不完整';
    let i = 12;
    while (i < end) {
      if (i + 8 > end) return '檔案結構不正確';
      const type = ascii(i, 4);
      if (!WEBP_CHUNKS.has(type)) return `含有不明的資料區塊（${/^[A-Za-z0-9 ]{4}$/.test(type) ? type.trim() : '無法辨識'}）`;
      const size = u32le(i + 4);
      i += 8 + size + (size & 1);
    }
    if (i !== end) return '檔案結構不正確';
    return after(end);
  }
  return '不支援的圖片格式';
}

/** A size people can read: 812 B, 14.2 KB, 3.1 MB. */
export function formatBytes(n) {
  if (!(n >= 0)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const toBase64 = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

/**
 * An image file as { mimeType, data }, always decoded and drawn again: what is sent is only the
 * pixels, without EXIF (such as a phone's GPS position), text chunks or bytes appended to the file.
 * Larger images are scaled down. A file with data hidden in it (inspectImage) is refused first,
 * and a file the browser cannot decode as an image is not sent.
 */
async function prepareImage(file, limit) {
  const data = new Uint8Array(await file.arrayBuffer());
  const type = sniffImageType(data);                             // by its bytes: the name or the browser's guess can be wrong
  if (!type) throw new Error('拒收：不是 PNG、JPEG、GIF 或 WebP 圖片');
  const refused = inspectImage(data, type);
  if (refused) throw new Error(`拒收：${refused}`);
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error('無法讀取這張圖片'); }
  let scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
  for (let attempt = 0; attempt < 5; attempt++, scale *= 0.7) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const keepPng = type !== 'image/jpeg' && attempt === 0;     // screenshots and drawings stay sharp as PNG when that fits
    const blob = await new Promise((done) => canvas.toBlob(done, keepPng ? 'image/png' : 'image/jpeg', 0.88));
    if (blob && blob.size <= limit) { bitmap.close?.(); return { mimeType: blob.type, data: await toBase64(blob), bytes: blob.size }; }
  }
  bitmap.close?.();
  throw new Error('圖片縮小後仍然太大');
}

const STYLE = `
  :host { display: flex; flex-direction: column; min-height: 0; font: 13px/1.5 ui-sans-serif, system-ui, sans-serif;
    color: var(--pi-chat-fg, #d7deea); background: var(--pi-chat-bg, #0b0f17); --dim: var(--pi-chat-dim, #7c8798);
    --line: var(--pi-chat-line, rgba(140,160,200,.2)); --accent: var(--pi-chat-accent, #8fd3ff); --warn: var(--pi-chat-warn, #ffb86b); --bad: #ff7b7b; }
  * { box-sizing: border-box; }
  header { padding: 8px 10px; border-bottom: 1px solid var(--line); font-size: 12px; }
  header .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  header .user { color: var(--fg, inherit); margin-bottom: 4px; }
  header .user b { font-weight: 600; }
  header .ctx { display: flex; align-items: center; gap: 8px; margin-top: 4px; color: var(--dim); font-family: ui-monospace, Menlo, monospace; }
  header .ctx[hidden] { display: none; }
  header .ctx .bar { flex: 0 0 90px; height: 5px; border-radius: 3px; background: rgba(140,160,200,.18); overflow: hidden; }
  header .ctx .bar i { display: block; height: 100%; background: var(--accent); }
  header .ctx.near { color: var(--warn); } header .ctx.near .bar i { background: var(--warn); }
  header .ctx.full { color: var(--bad); font-weight: 700; } header .ctx.full .bar i { background: var(--bad); }
  header .cwd { color: var(--dim); font-family: ui-monospace, Menlo, monospace; overflow-wrap: anywhere; margin-top: 4px; }
  .tool { border: 1px solid var(--line); border-radius: 3px; padding: 0 5px; font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: var(--dim); }
  .tool.write { color: var(--warn); border-color: var(--warn); }
  .exec { background: var(--warn); color: #1a1205; font-weight: 700; border-radius: 3px; padding: 1px 7px; }
  .readonly { color: #7be0a4; }
  #state { padding: 4px 10px; font-size: 12px; color: var(--dim); border-bottom: 1px solid var(--line); min-height: 26px; display: flex; gap: 8px; align-items: center; }
  #state.warn { color: var(--warn); } #state.bad { color: var(--bad); }
  #state button { margin-left: auto; }
  #log { flex: 1; min-height: 0; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 10px; }
  .msg { max-width: 100%; overflow-wrap: anywhere; }
  .msg.user { align-self: flex-end; background: rgba(143,211,255,.14); border-radius: 8px; padding: 6px 10px; white-space: pre-wrap; }
  .msg.assistant p, .msg.assistant ul, .msg.assistant ol, .msg.assistant pre, .msg.assistant h4, .msg.assistant h5, .msg.assistant h6 { margin: 0 0 8px; }
  .msg.assistant ul, .msg.assistant ol { padding-left: 20px; }
  .msg.assistant p { white-space: pre-wrap; }
  code { font-family: ui-monospace, Menlo, monospace; font-size: 12px; background: rgba(140,160,200,.14); border-radius: 3px; padding: 0 3px; }
  pre { background: rgba(0,0,0,.35); border: 1px solid var(--line); border-radius: 6px; padding: 8px; overflow-x: auto; }
  pre code { background: none; padding: 0; white-space: pre; }
  details.call { border: 1px solid var(--line); border-radius: 6px; font-size: 12px; }
  details.call summary { cursor: pointer; padding: 4px 8px; display: flex; gap: 8px; align-items: center; list-style: none; }
  details.call summary::before { content: '▸'; color: var(--dim); } details.call[open] summary::before { content: '▾'; }
  details.call .name { font-family: ui-monospace, Menlo, monospace; color: var(--accent); }
  details.call .brief { color: var(--dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; font-family: ui-monospace, Menlo, monospace; }
  details.call .status { color: var(--dim); white-space: nowrap; } details.call.error .status { color: var(--bad); }
  details.call pre { margin: 0; border: 0; border-top: 1px solid var(--line); border-radius: 0; max-height: 260px; overflow: auto; white-space: pre-wrap; }
  details.call .label { padding: 4px 8px 0; color: var(--dim); }
  .queried { font-size: 11px; margin-top: 2px; color: var(--dim); }
  .queried.yes::before { content: '● '; color: #7be0a4; } .queried.no::before { content: '○ '; }
  .unverified { margin-top: 4px; font-size: 12px; color: #1a1205; background: var(--warn); border-radius: 4px; padding: 4px 8px; }
  table { border-collapse: collapse; margin: 0 0 8px; font-size: 12px; display: block; overflow-x: auto; max-width: 100%; }
  th, td { border: 1px solid var(--line); padding: 3px 8px; text-align: left; vertical-align: top; }
  th { background: rgba(140,160,200,.12); font-weight: 600; white-space: nowrap; }
  .note button { margin-left: 6px; padding: 1px 8px; }
  .note { font-size: 12px; color: var(--dim); border-left: 2px solid var(--line); padding-left: 8px; white-space: pre-wrap; }
  .note.warning { color: var(--warn); border-color: var(--warn); } .note.error { color: var(--bad); border-color: var(--bad); }
  form { display: flex; gap: 6px; padding: 8px 10px; border-top: 1px solid var(--line); }
  :host(.dropping) form { outline: 2px dashed var(--accent); outline-offset: -4px; }
  button.attach { font-size: 18px; line-height: 1; padding: 0 10px; }
  #tray { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 10px 0; }
  #tray:empty { display: none; }
  .chip { display: inline-flex; align-items: center; gap: 6px; max-width: 240px; font-size: 12px; border: 1px solid var(--line); border-radius: 8px; padding: 3px 4px 3px 3px; background: rgba(0,0,0,.25); }
  .chip img { width: 36px; height: 36px; object-fit: cover; border-radius: 5px; display: block; }
  .chip .icon { width: 36px; height: 36px; display: grid; place-items: center; font-size: 16px; border-radius: 5px; background: rgba(140,160,200,.14); }
  .chip .label { display: flex; flex-direction: column; min-width: 0; }
  .chip .label b { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chip .label small { color: var(--dim); }
  .chip button { padding: 0 6px; border: 0; background: none; color: var(--dim); font-size: 14px; }
  .chip.wait { opacity: .6; }
  .msg.user .files { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; white-space: normal; }
  .msg.user .files img { max-width: 220px; max-height: 160px; border-radius: 6px; display: block; }
  .msg.user .files .chip { background: rgba(0,0,0,.2); }
  textarea { flex: 1; min-width: 0; resize: none; height: 54px; background: rgba(0,0,0,.3); color: inherit; border: 1px solid var(--line); border-radius: 6px; padding: 6px 8px; font: inherit; }
  textarea:focus { outline: 1px solid var(--accent); }
  button { font: inherit; color: inherit; background: rgba(140,160,200,.14); border: 1px solid var(--line); border-radius: 6px; padding: 4px 10px; cursor: pointer; }
  button:disabled { opacity: .45; cursor: default; }
  button.stop { border-color: var(--bad); color: var(--bad); }
  .spin { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); animation: pulse 1s infinite ease-in-out; }
  @keyframes pulse { 0%, 100% { opacity: .25; } 50% { opacity: 1; } }
`;

const Base = globalThis.HTMLElement ?? class {};

export class PiChat extends Base {
  /**
   * Read the token from "#<name>=<token>" in the address bar, remove it from there, and keep it
   * for this tab only. The part after "#" is never sent to any server.
   */
  static takeTokenFromHash(name = 'chat') {
    const key = `pi-chat-token:${name}`;
    let token = null;
    try {
      const params = new URLSearchParams(location.hash.slice(1));
      token = params.get(name);
      if (token) {
        params.delete(name);
        const rest = params.toString();
        history.replaceState(null, '', location.pathname + location.search + (rest ? `#${rest}` : ''));
        try { sessionStorage.setItem(key, token); } catch { /* still usable for this page load */ }
      } else {
        try { token = sessionStorage.getItem(key); } catch { /* none */ }
      }
    } catch { /* no location: not in a page */ }
    return token || null;
  }

  constructor() {
    super();
    this.token = null;
    this._conversation = null;     // id while one is alive
    this._lastSeq = 0;
    this._abort = null;            // AbortController of the open stream
    this._busy = false;
    this._ended = false;
    this._assistant = null;        // { el, text } of the message being streamed
    this._lastAssistant = null;    // the finished message of the current turn
    this._options = { flagUnqueriedData: false };
    this._limits = null;           // what may be attached, as the backend said; null: nothing (an older backend)
    this._pending = [];            // attachments waiting to be sent: { kind, name, bytes, url?, ready: Promise }
    this._sentPreviews = [];       // preview URLs of the last message sent, shown when the backend echoes it
    this.malformedCount = 0;
    this._calls = new Map();
    this._paint = 0;
    const root = this.attachShadow({ mode: 'open' });
    const el = (tag, props = {}, ...children) => {
      const node = document.createElement(tag);
      Object.assign(node, props);
      node.append(...children);
      return node;
    };
    this._el = el;
    this._tools = el('div', { className: 'row' });
    this._cwd = el('div', { className: 'cwd' });
    this._user = el('div', { className: 'user', hidden: true });
    this._usageEl = el('div', { className: 'cwd' });
    this._ctxFill = el('i');
    this._ctxText = el('span');
    this._ctx = el('div', { className: 'ctx', hidden: true }, el('span', { className: 'bar' }, this._ctxFill), this._ctxText);
    this._context = null;
    this._smallWarned = false;
    this._ctxWarned = '';
    this._usage = { input: 0, output: 0, cacheRead: 0, cost: 0, turns: 0 };
    this._state = el('div', { id: 'state' });
    this._log = el('div', { id: 'log' });
    this._input = el('textarea', { placeholder: '輸入訊息，Enter 送出，Shift+Enter 換行；也可以下 /指令', disabled: true });
    this._send = el('button', { type: 'submit', textContent: '送出', disabled: true });
    this._stop = el('button', { type: 'button', className: 'stop', textContent: '中止', hidden: true });
    this._attach = el('button', { type: 'button', className: 'attach', textContent: '＋', title: '附加圖片或文字檔（也可以貼上或拖進來）', disabled: true, hidden: true });
    this._picker = el('input', { type: 'file', multiple: true, hidden: true });
    this._tray = el('div', { id: 'tray' });
    const form = el('form', {}, this._attach, this._picker, this._input, this._send, this._stop);
    root.append(el('style', { textContent: STYLE }), el('header', {}, this._user, this._tools, this._cwd, this._usageEl, this._ctx), this._state, this._log, this._tray, form);

    this._attach.addEventListener('click', () => this._picker.click());
    this._picker.addEventListener('change', () => { this.attach(this._picker.files); this._picker.value = ''; });
    this._input.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length && this._takesFiles()) { e.preventDefault(); this.attach(files); }
    });
    let depth = 0;
    const dragging = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files') && this._takesFiles();
    this.addEventListener?.('dragenter', (e) => { if (dragging(e)) { e.preventDefault(); depth += 1; this.classList.add('dropping'); } });
    this.addEventListener?.('dragover', (e) => { if (dragging(e)) e.preventDefault(); });
    this.addEventListener?.('dragleave', () => { if (depth && --depth === 0) this.classList.remove('dropping'); });
    this.addEventListener?.('drop', (e) => {
      depth = 0;
      this.classList.remove('dropping');
      if (!dragging(e)) return;
      e.preventDefault();
      this.attach(e.dataTransfer.files);
    });

    form.addEventListener('submit', (e) => { e.preventDefault(); this.send(this._input.value); });
    this._input.addEventListener('keydown', (e) => {
      e.stopPropagation();                               // typing must not trigger the host page's shortcuts
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.send(this._input.value); }
    });
    this._input.addEventListener('keyup', (e) => e.stopPropagation());
    this._stop.addEventListener('click', () => this.abort());
    this._setState('尚未連線');
    this._showTools(null);
  }

  get endpoint() { return (this.getAttribute('endpoint') || '').replace(/\/+$/, ''); }
  get conversation() { return this._conversation; }
  get busy() { return this._busy; }

  disconnectedCallback() { this._abort?.abort(); }

  // ---- talking to the backend ----

  async _call(method, path, body) {
    const res = await fetch(`${this.endpoint}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: 'omit',
    });
    let data = {};
    try { data = await res.json(); } catch { /* an empty body */ }
    return { status: res.status, data };
  }

  /** Start a conversation. Called by the page once, and afterwards only from the "new conversation" button. */
  async connect() {
    if (this._conversation) return true;
    if (!this.endpoint) return this._fatal('沒有設定後端位址（endpoint）') ?? false;
    if (!this.token) return this._fatal('沒有 token。請用後端啟動時印出的網址開啟這一頁') ?? false;
    this._ended = false;
    this._setState('正在啟動 Pi…', '', true);
    let made;
    try {
      made = await this._call('POST', '/conversations');
    } catch {
      return this._fatal('連不到聊天後端。它啟動了嗎？', () => this.connect()) ?? false;
    }
    if (made.status === 401) return this._fatal('token 不正確，或後端已經重新啟動。請用後端印出的新網址重新開啟這一頁') ?? false;
    if (made.status === 429) return this._fatal(`同時進行的對話已達上限：${made.data.error ?? ''}`, () => this.connect()) ?? false;
    if (made.status !== 201) return this._fatal(`無法開始對話：${made.data.error ?? made.status}`, () => this.connect()) ?? false;
    this._conversation = made.data.id;
    this._lastSeq = 0;
    this._usage = { input: 0, output: 0, cacheRead: 0, cost: 0, turns: 0 };
    this._usageEl.textContent = '';
    this._context = null;
    this._ctxWarned = '';
    this._smallWarned = false;
    this._ctx.hidden = true;
    if (made.data.options && typeof made.data.options === 'object') this._options = { ...this._options, ...made.data.options };
    this._showUser(made.data.user);
    this._showTools(made.data.tools, made.data.cwd);
    this._setLimits(made.data.attachments);
    this._input.disabled = this._send.disabled = false;
    this._attach.disabled = !this._canAttach();
    this._setState('已連線');
    this._listen(0);
    return true;
  }

  /** Read the event stream with fetch, so the token can go in a header. Retries a broken stream a few times. */
  async _listen(attempt) {
    const id = this._conversation;
    if (!id) return;
    this._abort?.abort();
    const controller = this._abort = new AbortController();
    let res;
    try {
      res = await fetch(`${this.endpoint}/conversations/${id}/events`, {
        headers: { Authorization: `Bearer ${this.token}`, ...(this._lastSeq ? { 'Last-Event-ID': String(this._lastSeq) } : {}) },
        signal: controller.signal, cache: 'no-store', credentials: 'omit',
      });
    } catch {
      return controller.signal.aborted ? undefined : this._retry(id, attempt);
    }
    // the backend no longer knows this conversation: it ended while we were away
    if (res.status === 404) return this._end('對話已被後端結束（閒置逾時、後端重啟，或連線中斷太久）');
    if (res.status === 401) return this._end('token 已失效：後端重新啟動過。請用它印出的新網址重新開啟這一頁', false);
    if (!res.ok || !res.body) return this._retry(id, attempt);

    if (attempt > 0) this._setState('已重新連線');
    const parse = createFrameParser((event, seq) => {
      if (seq) this._lastSeq = seq;
      this.receive(event);
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parse(decoder.decode(value, { stream: true }));
        attempt = 0;                                      // data is flowing: a later break starts counting again
      }
    } catch {
      if (controller.signal.aborted) return;
    }
    if (this._conversation === id && !this._ended) this._retry(id, attempt);
  }

  _retry(id, attempt) {
    if (this._conversation !== id || this._ended) return;
    if (attempt >= RETRIES) return this._end(`連線中斷，重試 ${RETRIES} 次都沒有成功`);
    const next = attempt + 1;
    this._setState(`連線中斷，重試中（${next}/${RETRIES}）…`, 'warn', true);
    setTimeout(() => this._listen(next), RETRY_BASE_MS * 2 ** attempt);
  }

  async send(text) {
    const message = String(text ?? '').trim();
    const pending = this._pending;
    if ((!message && !pending.length) || !this._conversation || this._ended || this._sending) return false;
    this._sending = true;
    this._input.value = '';
    const restore = () => { this._input.value = message; this._sending = false; this._sentPreviews = []; };
    let body;
    try {
      const prepared = await Promise.all(pending.map((a) => a.ready));
      body = { message };
      const images = prepared.filter((a) => a.kind === 'image').map((a) => ({ name: a.name, mimeType: a.mimeType, data: a.data }));
      const files = prepared.filter((a) => a.kind === 'text').map((a) => ({ name: a.name, text: a.text }));
      if (images.length) body.images = images;
      if (files.length) body.files = files;
    } catch {
      restore();
      return false;               // the attachment that failed has said why and taken itself off
    }
    // the backend echoes the message without the image data, often before this request returns: the previews wait for it
    this._sentPreviews = pending.filter((a) => a.kind === 'image').map((a) => a.url);
    let sent;
    try {
      sent = await this._call('POST', `/conversations/${this._conversation}/prompt`, body);
    } catch {
      this._note('訊息沒有送出：連不到後端', 'error');
      restore();
      return false;
    }
    if (sent.status === 404) { restore(); this._end('對話已被後端結束，這則訊息沒有送出'); return false; }
    if (sent.status !== 200) { this._note(`訊息沒有送出：${this._why(sent)}`, 'error'); restore(); return false; }
    this._sending = false;
    this._pending = [];
    this._tray.replaceChildren();
    return true;
  }

  _why(sent) {
    const code = sent.data?.code;
    if (code === 'images_unsupported') return '目前的模型不支援圖片';
    if (code === 'attachments_blocked') return '這個對話有可寫入或執行指令的工具，附件已停用';
    if (code === 'image_too_large') return '圖片太大';
    if (code === 'image_type') return '圖片格式不支援（可用 PNG、JPEG、GIF、WebP）';
    if (code === 'image_hidden_data') return `圖片被拒收：${sent.data?.error ?? ''}`;
    if (code === 'text_too_large' || sent.status === 413) return '訊息和附加的文字檔太長';
    if (code === 'too_many_images' || code === 'too_many_files') return '附件太多';
    return sent.data?.error ?? sent.status;
  }

  // ---- attachments ----

  _setLimits(value) {
    this._limits = value && typeof value === 'object' ? value : null;
    const blocked = this._blockedBy();
    this._attach.hidden = !this._limits || (!blocked && !this._limits.images && !this._limits.files);
    if (blocked) { this._attach.title = `這個對話有可寫入或執行指令的工具（${blocked}），附件已停用`; return; }
    const what = [this._limits?.images ? '圖片' : '', this._limits?.files ? '文字檔' : ''].filter(Boolean).join('或');
    if (what) this._attach.title = `附加${what}（也可以貼上或拖進來）`;
    if (this._limits && this._limits.images === 0 && this._limits.imagesKnown) this._attach.title += '；目前的模型不支援圖片';
  }

  /** The tools that turn attachments off, as one string, or '' when attachments are on. */
  _blockedBy() {
    const list = this._limits?.blockedBy;
    return Array.isArray(list) && list.length ? list.map(String).join('、') : '';
  }

  /** Pasted or dropped files are taken (and refused with a reason when attachments are off). */
  _takesFiles() { return !!this._limits && !this._attach.hidden && !!this._conversation && !this._ended; }

  _canAttach() { return !!this._limits && !this._attach.hidden && !this._blockedBy() && !!this._conversation && !this._ended; }

  _clearPending() {
    for (const a of this._pending) if (a.url) URL.revokeObjectURL(a.url);
    this._pending = [];
    this._tray.replaceChildren();
  }

  /** Attach files (a FileList or an array of File) to the next message. Images go to the model; text files are quoted into the message. */
  attach(files) {
    const blocked = this._blockedBy();
    if (blocked && this._takesFiles() && files?.length) { this._note(`附件已停用：這個對話有可寫入或執行指令的工具（${blocked}）。圖片或檔案裡的指令可能讓模型用這些工具做事。`, 'warning'); return 0; }
    if (!this._canAttach()) return 0;
    const limits = this._limits;
    let added = 0;
    for (const file of [...(files ?? [])]) {
      const kind = attachmentKind(file.name, file.type);
      const name = file.name || (kind === 'image' ? '貼上的圖片' : '檔案');
      const count = (k) => this._pending.filter((a) => a.kind === k).length;
      if (kind === 'pdf') { this._note(`${name}：PDF 目前不能附加，Pi 只接受圖片與文字。可以把頁面截圖貼上，或複製文字。`, 'warning'); continue; }
      if (kind === 'other') { this._note(`${name}：只能附加圖片（PNG、JPEG、GIF、WebP）或文字檔`, 'warning'); continue; }
      if (kind === 'image' && !limits.images) { this._note(limits.imagesKnown ? `${name}：目前的模型不支援圖片` : `${name}：這裡不接受圖片`, 'warning'); continue; }
      if (kind === 'image' && count('image') >= limits.images) { this._note(`一則訊息最多 ${limits.images} 張圖片`, 'warning'); continue; }
      if (kind === 'text' && count('text') >= limits.files) { this._note(limits.files ? `一則訊息最多 ${limits.files} 個文字檔` : `${name}：這裡不接受文字檔`, 'warning'); continue; }
      if (kind === 'text' && file.size > limits.textBytes) { this._note(`${name}：文字檔太大（${formatBytes(file.size)}，上限約 ${formatBytes(limits.textBytes)}）`, 'warning'); continue; }
      const item = { kind, name, bytes: file.size, url: kind === 'image' ? URL.createObjectURL(file) : null };
      item.chip = this._chip(item, () => this._remove(item));
      item.chip.classList.add('wait');
      item.ready = (kind === 'image'
        ? prepareImage(file, limits.imageBytes).then((img) => ({ kind, name, ...img }))
        : file.arrayBuffer().then((buffer) => ({ kind, name, text: new TextDecoder('utf-8', { fatal: true }).decode(buffer) })).catch(() => { throw new Error('不是 UTF-8 文字檔'); })
      ).then((ready) => { item.chip.classList.remove('wait'); if (ready.bytes) item.chip.querySelector('small').textContent = formatBytes(ready.bytes); return ready; },
        (error) => { this._note(`${name}：${error.message}`, 'warning'); this._remove(item); throw error; });
      item.ready.catch(() => {});
      this._pending.push(item);
      this._tray.append(item.chip);
      added += 1;
    }
    if (added) this._input.focus?.();
    return added;
  }

  _remove(item) {
    const at = this._pending.indexOf(item);
    if (at >= 0) this._pending.splice(at, 1);
    item.chip.remove();
    if (item.url) URL.revokeObjectURL(item.url);
  }

  /** A small card for an attachment: preview or icon, name, size, and a remove button when `onRemove` is given. */
  _chip(item, onRemove) {
    const el = this._el;
    const face = item.url ? el('img', { src: item.url, alt: '' }) : el('span', { className: 'icon', textContent: item.kind === 'image' ? '🖼' : '📄' });
    const chip = el('span', { className: 'chip', title: item.name }, face, el('span', { className: 'label' }, el('b', { textContent: item.name }), el('small', { textContent: formatBytes(item.bytes) })));
    if (onRemove) {
      const x = el('button', { type: 'button', textContent: '×', title: '移除' });
      x.addEventListener('click', onRemove);
      chip.append(x);
    }
    return chip;
  }

  /** The person's message as the backend echoed it, with its attachments. */
  _userMessage(event) {
    const box = this._el('div', { className: 'msg user', textContent: String(event.text ?? '') });
    const list = Array.isArray(event.attachments) ? event.attachments : [];
    if (list.length) {
      const previews = this._sentPreviews;
      this._sentPreviews = [];
      let image = 0;
      const files = this._el('div', { className: 'files' });
      for (const a of list) {
        const url = a?.kind === 'image' ? previews[image++] : null;
        files.append(url ? this._el('img', { src: url, alt: String(a.name ?? ''), title: String(a.name ?? '') })
          : this._chip({ kind: a?.kind === 'image' ? 'image' : 'file', name: String(a?.name ?? ''), bytes: Number(a?.bytes) }));
      }
      box.append(files);
    }
    return box;
  }

  async abort() {
    if (!this._conversation || this._ended) return;
    this._stop.disabled = true;
    try { await this._call('POST', `/conversations/${this._conversation}/abort`); } catch { this._note('中止的請求沒有送到後端', 'error'); }
    this._stop.disabled = false;
  }

  /** End the conversation on the backend too (its Pi process stops). */
  async close() {
    const id = this._conversation;
    this._abort?.abort();
    if (id && !this._ended) { try { await this._call('DELETE', `/conversations/${id}`); } catch { /* it will time out there */ } }
    this._end('對話已結束');
  }

  // ---- events from the backend ----

  /** Handle one backend event. Public so a host page (or a test) can feed events directly. */
  receive(event) {
    switch (event?.type) {
      case 'ready':
        if (event.options && typeof event.options === 'object') this._options = { ...this._options, ...event.options };
        if (event.attachments) { this._setLimits(event.attachments); this._attach.disabled = !this._canAttach(); }
        return this._showTools(event.tools, event.cwd);
      case 'user': this._finishAssistant(); this._lastAssistant = null; return this._append(this._userMessage(event));
      case 'status': return this._onStatus(event.state);
      case 'text': return this._onText(String(event.delta ?? ''));
      case 'text_end': return this._finishAssistant();
      case 'tool_start': return this._onToolStart(event);
      case 'tool_end': return this._onToolEnd(event);
      case 'notice': return this._note(String(event.text ?? ''), event.level === 'error' ? 'error' : event.level === 'warning' ? 'warning' : '');
      case 'error': this._finishAssistant(); return this._note(`錯誤：${String(event.text ?? '')}`, 'error');
      case 'aborted': this._finishAssistant(); return this._note('已中止');
      case 'turn': return this._onTurn(event);
      case 'malformed_tool_call': return this._onMalformed(event);
      case 'usage': return this._onUsage(event);
      case 'context': return this._onContext(event);
      case 'context_full': return this._note(`上下文已用 ${event.percent}%，超過安全上限。請開新對話再繼續。`, 'error');
      case 'compaction': return this._onCompaction(event);
      case 'handled': return undefined;
      case 'closed': return this._end(`對話已被後端結束：${String(event.reason ?? '')}`);
      default: return undefined;
    }
  }

  /**
   * The end of one turn: say how many queries stood behind the answer. An answer with no query
   * in its turn came from earlier results or from the model itself, and the reader should know.
   */
  _onTurn(event) {
    this._finishAssistant();
    const calls = Number(event.toolCalls) || 0;
    const answer = this._lastAssistant;
    this._lastAssistant = null;
    if (event.malformed || !answer) return;
    const badge = this._el('div', { className: `queried ${calls ? 'yes' : 'no'}`, textContent: calls ? `本輪已查詢 ${calls} 次` : '本輪未查詢' });
    answer.el.append(badge);
    if (!calls && this._options.flagUnqueriedData && looksLikeData(answer.text)) {
      answer.el.append(this._el('div', { className: 'unverified',
        textContent: '⚠ 這個回答含有數字或資料，但本輪沒有查詢。內容來自先前的結果或模型自己的推測，可能不是最新的，也可能不正確。需要確定的話請要求它重新查詢。' }));
    }
  }

  /** The model wrote a tool call out as text instead of making it. Replace that text with a clear message and a way to retry. */
  _onMalformed(event) {
    this._finishAssistant();
    const answer = this._lastAssistant;
    this._lastAssistant = null;
    const el = this._el;
    const box = el('div', { className: 'note error' }, '模型的工具呼叫格式錯誤：它把呼叫寫成了文字，沒有真的查詢。這段內容不是回答。 ');
    const retry = typeof event.retry === 'string' && event.retry ? event.retry : '';
    if (retry) {
      const button = el('button', { type: 'button', textContent: '重試' });
      button.addEventListener('click', () => { button.disabled = true; this.send(retry); });
      box.append(button);
    }
    const raw = el('details', { className: 'call' }, el('summary', {}, el('span', { className: 'brief', textContent: '模型實際輸出的內容' })), el('pre', { textContent: String(event.text ?? '') }));
    if (answer) answer.el.replaceWith(box, raw); else { this._append(box); this._append(raw); }
    this.malformedCount += 1;
  }

  /** Running totals for this conversation, as the provider reported them. */
  _onUsage(event) {
    for (const key of ['input', 'output', 'cacheRead', 'cost']) this._usage[key] += Number(event[key]) || 0;
    this._usage.turns++;
    if (typeof event.model === 'string' && event.model) this._usage.model = event.model;
    const u = this._usage;
    this._usageEl.textContent = `${u.model ? `${u.model} · ` : ''}本對話 ${u.turns} 輪 · 輸入 ${u.input.toLocaleString()} · 快取 ${u.cacheRead.toLocaleString()} · 輸出 ${u.output.toLocaleString()}${u.cost ? ` · $${u.cost.toFixed(3)}` : ''}`;
  }

  get usage() { return { ...this._usage }; }

  /**
   * How full the model's context window is. Past the window the runtime silently drops the
   * oldest part of the conversation, so this is shown all the time and gets louder near the end.
   */
  _onContext(event) {
    const window = Number(event.window) || 0;
    if (!window) return;
    const tokens = typeof event.tokens === 'number' ? event.tokens : null;
    const limit = Number(event.limitAt) > 0 ? Number(event.limitAt) / window : 0;   // where the backend stops accepting messages
    const ratio = tokens === null ? null : tokens / window;
    this._context = { tokens, window, ratio, limit };
    if (event.small && !this._smallWarned) {
      // said once per conversation: with a small window the defaults do not protect a long conversation
      this._smallWarned = true;
      this._note(`小視窗模型（${window >= 1000 ? `${(window / 1000).toFixed(1)}K` : window} token）：請確認已為它設定壓縮，否則長對話會在到達上限時被要求重開。`, 'warning');
    }
    const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
    const level = ratio === null ? '' : (limit && ratio >= limit) || ratio >= 0.9 ? 'full' : ratio >= (limit ? limit * 0.8 : 0.7) ? 'near' : '';
    this._ctx.className = `ctx ${level}`.trim();
    this._ctxFill.style.width = `${Math.min(100, Math.round((ratio ?? 0) * 100))}%`;
    this._ctxText.textContent = tokens === null ? `上下文 剛壓縮過 / ${k(window)}`
      : `上下文 ${k(tokens)} / ${k(window)}（${Math.round(ratio * 100)}%）${level === 'full' ? ' · 已到上限，請開新對話' : level === 'near' ? ' · 接近上限，建議開新對話' : ''}`;
    this._ctx.hidden = false;
    if (level && level !== this._ctxWarned) {
      this._ctxWarned = level;
      this._note(level === 'full' ? '上下文幾乎用完了。再繼續下去，模型會開始遺漏先前的內容。請開新對話。'
        : `上下文已用 ${Math.round(ratio * 100)}%。接近上限時模型會開始遺漏先前的內容，建議把重點帶到新對話。`, level === 'full' ? 'error' : 'warning');
    }
  }

  get context() { return this._context ? { ...this._context } : null; }

  _onCompaction(event) {
    if (event.phase === 'start') return this._note('上下文快滿了，Pi 正在把較早的對話濃縮成摘要…');
    if (event.error) return this._note(`濃縮失敗：${String(event.error)}`, 'error');
    if (event.aborted) return this._note('濃縮被中止');
    const k = (n) => (typeof n === 'number' ? (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n)) : '?');
    this._ctxWarned = '';
    return this._note(`較早的對話已濃縮成摘要（${k(event.tokensBefore)} → 約 ${k(event.tokensAfter)} token）。摘要可能遺漏細節；重要的事請再說一次。`, 'warning');
  }

  _onStatus(state) {
    this._busy = state === 'running' || state === 'thinking';
    this._stop.hidden = !this._busy;
    this._send.textContent = this._busy ? '插話' : '送出';
    if (state === 'idle') { this._finishAssistant(); this._setState('已連線'); }
    else this._setState(state === 'thinking' ? '思考中…' : '進行中…', '', true);
    this.dispatchEvent?.(new CustomEvent('pi-chat-state', { detail: { busy: this._busy, state } }));
  }

  _onText(delta) {
    if (!this._assistant) {
      this._assistant = { el: this._el('div', { className: 'msg assistant' }), text: '' };
      this._append(this._assistant.el);
    }
    this._assistant.text += delta;
    if (!this._paint) this._paint = requestAnimationFrame(() => { this._paint = 0; this._renderAssistant(); });
  }

  _renderAssistant() {
    if (!this._assistant) return;
    const stick = this._atBottom();
    this._assistant.el.replaceChildren(renderMarkdown(document, this._assistant.text));
    if (stick) this._log.scrollTop = this._log.scrollHeight;
  }

  _finishAssistant() {
    if (this._paint) { cancelAnimationFrame(this._paint); this._paint = 0; }
    this._renderAssistant();
    if (this._assistant) this._lastAssistant = this._assistant;      // the turn summary is attached to it
    this._assistant = null;
  }

  _onToolStart(event) {
    this._finishAssistant();
    const el = this._el;
    const args = String(event.args ?? '');
    const status = el('span', { className: 'status' }, el('span', { className: 'spin' }));
    const brief = el('span', { className: 'brief', textContent: args.replace(/\s+/g, ' ').slice(0, 160) });
    const body = el('div', {}, el('div', { className: 'label', textContent: '參數' }), el('pre', { textContent: args }));
    const details = el('details', { className: 'call' },
      el('summary', {}, el('span', { className: 'name', textContent: String(event.name ?? '?') }), brief, status), body);
    this._calls.set(String(event.id), { details, status, body });
    this._append(details);
  }

  _onToolEnd(event) {
    const call = this._calls.get(String(event.id));
    if (!call) return;
    this._calls.delete(String(event.id));
    const el = this._el;
    call.status.textContent = `${event.isError ? '失敗' : '完成'}${typeof event.ms === 'number' ? ` · ${event.ms < 1000 ? `${event.ms} ms` : `${(event.ms / 1000).toFixed(1)} s`}` : ''}`;
    if (event.isError) call.details.classList.add('error');
    call.body.append(el('div', { className: 'label', textContent: '結果' }), el('pre', { textContent: String(event.text ?? '') || '（沒有輸出）' }));
  }

  // ---- small pieces of UI ----

  /** Who the backend says we are. Shown only when it gave a name; the page knows nothing else about identity. */
  _showUser(user) {
    const name = typeof user?.name === 'string' ? user.name.trim() : '';
    this._user.hidden = !name;
    this._user.replaceChildren();
    if (!name) return;
    const role = typeof user.role === 'string' && user.role ? `（${user.role}）` : '';
    this._user.append('使用者 ', this._el('b', { textContent: name }), role);
  }

  /** The tools Pi reported for this conversation. `null` before there is a conversation. */
  _showTools(tools, cwd) {
    const el = this._el;
    this._tools.replaceChildren();
    if (!Array.isArray(tools)) {
      this._tools.append(el('span', { className: 'tool', textContent: '工具：尚未取得' }));
      this._cwd.textContent = '';
      return;
    }
    const names = tools.map((t) => String(t?.name ?? ''));
    if (names.includes('bash') || names.includes('powershell')) {
      this._tools.append(el('span', { className: 'exec', textContent: '⚠ 此對話可執行指令', title: 'bash 已啟用：Pi 可以在這台機器上執行任何指令，包括寫入與刪除檔案' }));
    } else if (tools.every((t) => t?.readOnly)) {
      this._tools.append(el('span', { className: 'readonly', textContent: '唯讀' }));
    }
    for (const t of tools) {
      this._tools.append(el('span', { className: `tool${t?.readOnly ? '' : ' write'}`, textContent: String(t?.name ?? ''), title: t?.readOnly ? '唯讀工具' : '可以改變這台機器上的東西' }));
    }
    this._cwd.textContent = cwd ? `工作目錄 ${cwd}` : '';
  }

  _setState(text, cls = '', spinning = false, action = null) {
    const el = this._el;
    this._state.className = cls;
    this._state.replaceChildren(...(spinning ? [el('span', { className: 'spin' })] : []), el('span', { textContent: text }));
    if (action) {
      const button = el('button', { type: 'button', textContent: action.label });
      button.addEventListener('click', action.run);
      this._state.append(button);
    }
  }

  _note(text, level = '') {
    this._append(this._el('div', { className: `note ${level}`.trim(), textContent: text }));
  }

  _append(node) {
    const stick = this._atBottom();
    this._log.append(node);
    if (stick) this._log.scrollTop = this._log.scrollHeight;
  }

  _atBottom() { return this._log.scrollHeight - this._log.scrollTop - this._log.clientHeight < 40; }

  /** Before any conversation exists: say why, and offer to try again where that can help. */
  _fatal(text, retry) {
    this._setState(text, 'bad', false, retry ? { label: '重試', run: retry } : null);
    return undefined;
  }

  /** The conversation is over. Say so and wait for the person to ask for a new one. */
  _end(reason, offerNew = true) {
    if (this._ended) return;
    this._ended = true;
    this._abort?.abort();
    this._finishAssistant();
    for (const call of this._calls.values()) call.status.textContent = '中斷';
    this._calls.clear();
    this._conversation = null;
    this._busy = false;
    this._stop.hidden = true;
    this._input.disabled = this._send.disabled = this._attach.disabled = true;
    this._clearPending();
    this._note(reason, 'warning');
    this._setState(reason, 'bad', false, offerNew ? { label: '開新對話', run: () => this.connect() } : null);
    this.dispatchEvent?.(new CustomEvent('pi-chat-state', { detail: { busy: false, state: 'ended' } }));
  }
}

if (globalThis.customElements && !globalThis.customElements.get('pi-chat')) globalThis.customElements.define('pi-chat', PiChat);
if (typeof globalThis.window !== 'undefined') globalThis.PiChat = PiChat;
