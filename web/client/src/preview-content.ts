import { previewKind } from '../../preview.mjs';

export function localResource(value: string, url: (name: string) => string, css = false) {
  let name;
  try { name = decodeURIComponent(value.split(/[?#]/)[0]).replace(/^\.\//, ''); } catch { return ''; }
  if (!name || /[\\/:]/.test(name) || /^\.web-/i.test(name)) return '';
  return (css ? /\.css$/i.test(name) : previewKind(name) === 'image') ? url(name) : '';
}

export function decodeText(bytes: Uint8Array, encoding: string, more: boolean) {
  const decode = (label: string, fatal = false) => new TextDecoder(label, { fatal }).decode(bytes, { stream: more });
  if (encoding !== 'auto') return decode(encoding);
  if (bytes[0] === 255 && bytes[1] === 254) return decode('utf-16le');
  if (bytes[0] === 254 && bytes[1] === 255) return decode('utf-16be');
  try { return decode('utf-8', true); } catch { return decode('gb18030'); }
}

// Parse inside an inert template. Only static elements are copied into the sandbox.
export async function staticPage(text: string, url: (name: string) => string, signal: AbortSignal) {
  const template = document.createElement('template');
  template.innerHTML = text;
  const allowed = new Set(('div span p h1 h2 h3 h4 h5 h6 b strong i em u del s small sub sup hr br pre code blockquote ' +
    'main header footer nav article aside section figure figcaption ul ol li dl dt dd table caption thead tbody tfoot tr th td ' +
    'a img style link details summary time mark label button input textarea select option progress meter').split(' '));
  const assets = new Map<string, Promise<string>>();
  async function asset(path: string, css = false) {
    const src = localResource(path, url, css);
    if (!src || (!assets.has(src) && assets.size >= 24)) return '';
    if (!assets.has(src)) assets.set(src, (async () => {
      const response = await fetch(src, {signal, headers:{Range:'bytes=0-2097151'}});
      if (!response.ok || Number(response.headers.get('content-length')) > 2097152 ||
          Number(response.headers.get('content-range')?.split('/')[1]) > 2097152) {
        await response.body?.cancel();
        return '';
      }
      if (css) return response.text();
      const blob = await response.blob();
      return new Promise<string>(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(blob);
      });
    })().catch(() => ''));
    return assets.get(src)!;
  }
  const jobs: Promise<void>[] = [];
  for (const el of template.content.querySelectorAll('*')) {
    if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !allowed.has(el.localName)) {
      el.remove(); continue;
    }
    const source = el.getAttribute('src') || '';
    const href = el.getAttribute('href') || '';
    for (const attr of Array.from(el.attributes)) {
      if (!/^(class|id|style|alt|title|width|height|colspan|rowspan|open|dir|lang|value|type|checked|disabled)$/.test(attr.name)) el.removeAttribute(attr.name);
    }
    if (el.localName === 'img') jobs.push(asset(source).then(data => { if (data) el.setAttribute('src', data); }));
    if (el.localName === 'link') {
      const style = document.createElement('style');
      el.replaceWith(style);
      jobs.push(asset(href, true).then(css => { style.textContent = css.replaceAll('<', '\\3c '); }));
    }
  }
  await Promise.all(jobs);
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer"><style>img{max-width:100%}</style>` + template.innerHTML;
}

export function tableRows(text: string, separator: string) {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i <= text.length && rows.length < 501; i++) {
    const c = text[i];
    if (c === '"' && (quoted || !cell)) {
      if (quoted && text[i+1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (c === undefined || (!quoted && (c === separator || c === '\n' || c === '\r'))) {
      if (row.length < 100) row.push(cell);
      cell = '';
      if (c !== separator) {
        if (c !== undefined || row.length > 1 || row[0]) rows.push(row);
        row = [];
        if (c === '\r' && text[i+1] === '\n') i++;
      }
    } else cell += c;
  }
  return rows;
}
