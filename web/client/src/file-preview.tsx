import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Download, Maximize2, Minimize2, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/common';
import { previewKind } from '../../preview.mjs';
import { FileIcon } from './file-icon';
import { ImageViewer } from './image-viewer';
import { decodeText, localResource, staticPage, tableRows } from './preview-content';
import './highlight-theme.css';
import './markdown.css';
import './file-preview.css';

type Props = {
  projectId: string; folder: string; name: string; files: {name: string; size: number | null}[];
  select: (name: string) => void; formatBytes: (bytes: number | null) => string;
};

export default function FilePreview({projectId, folder, name, files, select, formatBytes}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [full, setFull] = useState(false);
  const [attempt, retry] = useState(0);
  const index = files.findIndex(file => file.name === name);
  const url = useMemo(() => (file: string) =>
    `/api/projects/${projectId}/preview?path=${encodeURIComponent([folder,file].filter(Boolean).join('/'))}`, [folder, projectId]);
  const src = url(name);
  const download = src.replace('/preview?', '/download?');
  const close = () => select('');
  function move(offset: number) {
    if (index >= 0 && files[index + offset]) select(files[index + offset].name);
  }
  useEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement as HTMLElement | null;
    element.showModal();
    return () => { element.close(); previous?.focus({preventScroll:true}); };
  }, []);
  return createPortal(<dialog className={'file-preview' + (full ? ' expanded' : '')} ref={dialog} aria-label="文件预览"
    onCancel={e => { e.preventDefault(); close(); }}
    onKeyDown={e => {
      if (e.key === 'Escape') { e.stopPropagation(); return; }
      if ((e.target as Element).closest('select,video,audio,input') || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault(); move(e.key === 'ArrowLeft' ? -1 : 1);
      }
    }}>
    <header><FileIcon name={name}/><strong title={name}>{name}</strong>
      <small>{formatBytes(files[index]?.size ?? null)}</small>
      <a aria-label="下载文件" title="下载文件" href={download} download={name}><Download/></a>
      <button className="expand-preview" title={full ? '还原' : '全屏'} onClick={() => setFull(!full)}>{full ? <Minimize2/> : <Maximize2/>}</button>
      <button autoFocus title="关闭预览" onClick={close}><X/></button>
    </header>
    <section key={src + ':' + attempt} className="preview-body">
      <PreviewBody name={name} url={url} retry={() => retry(n => n + 1)} close={close}/>
    </section>
    <footer>
      <button disabled={index <= 0} onClick={() => move(-1)}><ChevronLeft/>上一个</button>
      <span aria-live="polite">{index < 0 ? '文件已移出列表' : `${index + 1} / ${files.length}`}</span>
      <button disabled={index < 0 || index + 1 >= files.length} onClick={() => move(1)}>下一个<ChevronRight/></button>
    </footer>
  </dialog>, document.body);
}

type BodyProps = {name: string; url: (name: string) => string; retry: () => void; close: () => void};
function PreviewBody({name, url, retry, close}: BodyProps) {
  const kind = previewKind(name), src = url(name);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pdfReady, setPdfReady] = useState(false);
  useEffect(() => {
    if (kind !== 'pdf' || navigator.pdfViewerEnabled === false) return;
    const request = new AbortController();
    fetch(src, {method:'HEAD', signal:request.signal}).then(response => {
      if (response.ok) setPdfReady(true); else setFailed(true);
    }).catch(() => { if (!request.signal.aborted) setFailed(true); });
    return () => request.abort();
  }, [kind, src]);
  if (kind === 'unknown' || (kind === 'pdf' && navigator.pdfViewerEnabled === false))
    return <p className="preview-status">当前浏览器暂不支持此格式的预览，请使用右上角的下载按钮。</p>;
  if (failed) return <Failure retry={retry}/>;
  if (kind === 'image') return <ImageViewer embedded src={src} alt={name} onClose={close} retry={retry}/>;
  if (kind === 'audio' || kind === 'video' || kind === 'pdf') {
    const Media = kind === 'audio' ? 'audio' : 'video';
    return <div className="preview-media">
      {loading && <span role="status">正在加载…</span>}
      {kind === 'pdf' ? pdfReady && <iframe title="PDF 预览" src={src} onLoad={() => setLoading(false)}/> :
        <Media controls playsInline preload="metadata" src={src} onLoadedMetadata={() => setLoading(false)} onError={() => setFailed(true)}/>}
    </div>;
  }
  return <TextPreview name={name} url={url} retry={retry}/>;
}

function Failure({retry}: {retry: () => void}) {
  return <p className="preview-status" role="alert">无法预览，请检查文件或浏览器格式支持。<button onClick={retry}>重试</button></p>;
}

const chunk = 256 * 1024, limit = 4 * 1024 * 1024;
function TextPreview({name, url, retry}: Omit<BodyProps, 'close'>) {
  const kind = previewKind(name), src = url(name);
  const [encoding, setEncoding] = useState('auto');
  const [source, setSource] = useState(false), [wrap, setWrap] = useState(kind === 'text');
  const [copy, setCopy] = useState('复制');
  const [bytes, setBytes] = useState(new Uint8Array(0));
  const [more, setMore] = useState(false), [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState('');
  const [offset, setOffset] = useState(0);
  const version = useRef('');
  const rendered = ['html','markdown','table'].includes(kind) && !source;
  const text = useMemo(() => decodeText(bytes, encoding, more), [bytes, encoding, more]);
  useEffect(() => {
    const request = new AbortController();
    async function read() {
      const headers = new Headers({ Range: `bytes=${offset}-${offset+chunk-1}` });
      if (offset && version.current) headers.set('If-Range', version.current);
      const response = await fetch(src, {headers, signal:request.signal});
      const range = response.headers.get('Content-Range');
      if (response.status === 416 && range === 'bytes */0') return;
      if (!response.ok || (offset && response.status !== 206) || Number(response.headers.get('Content-Length')) > limit) {
        await response.body?.cancel();
        throw new Error();
      }
      version.current = response.headers.get('ETag') || '';
      const part = new Uint8Array(await response.arrayBuffer());
      if (request.signal.aborted) return;
      setBytes(previous => {
        if (!offset) return part;
        const next = new Uint8Array(offset + part.length);
        next.set(previous); next.set(part, offset);
        return next;
      });
      setMore(Boolean(range && offset + part.length < Number(range.split('/')[1])));
    }
    setLoading(true);
    read().catch(() => { if (!request.signal.aborted) setFailed(true); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [src, offset]);
  useEffect(() => {
    if (kind !== 'html' || !rendered || !text) return;
    const request = new AbortController();
    setPage('');
    staticPage(text, url, request.signal).then(value => { if (!request.signal.aborted) setPage(value); })
      .catch(() => { if (!request.signal.aborted) setFailed(true); });
    return () => request.abort();
  }, [text, url, rendered, kind]);

  async function copyText() {
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(text);
      else {
        const area = document.createElement('textarea');
        area.value = text;
        document.querySelector('.preview-body')!.append(area);
        try { area.select(); if (!document.execCommand('copy')) throw new Error(); } finally { area.remove(); }
      }
      setCopy('已复制');
    } catch { setCopy('复制失败'); }
    setTimeout(() => setCopy('复制'), 1600);
  }
  if (failed) return <Failure retry={retry}/>;
  if (loading && !bytes.length) return <p className="preview-status" role="status">正在读取…</p>;
  if (!bytes.length) return <p className="preview-status">文件为空</p>;
  return <>
    <div className="preview-tools">
      {['html','markdown','table'].includes(kind) && <button onClick={() => setSource(!source)}>{source?'预览':'源代码'}</button>}
      {!rendered && <button aria-pressed={wrap} onClick={() => setWrap(!wrap)}>自动换行</button>}
      <select aria-label="文本编码" value={encoding} onChange={e => setEncoding(e.target.value)}>
        <option value="auto">自动编码</option><option>UTF-8</option><option>GB18030</option><option>Big5</option><option>UTF-16LE</option>
      </select>
      <button onClick={copyText} title="复制已加载的原文">{copy}</button>
      {kind === 'html' && rendered && <small>静态预览 · 脚本已禁用</small>}
      {kind === 'table' && rendered && <small>最多显示 501 行、100 列</small>}
    </div>
    {!rendered ? <Source name={name} text={text} wrap={wrap}/> :
      kind === 'html' ? (page ? <iframe title="静态网页预览" sandbox="" srcDoc={page}/> : <p role="status">正在加载网页…</p>) :
      kind === 'markdown' ? <article className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml
        urlTransform={(value,key) => key === 'src' ? localResource(value,url) : ''}
        components={{a:({children}) => <span>{children}</span>, img:({src,alt}) => src ? <img src={src} alt={alt}/> : <span>{alt}</span>}}>
        {text}</ReactMarkdown></article> :
      <div className="preview-grid markdown"><table><tbody>{tableRows(text, name.toLowerCase().endsWith('.tsv')?'\t':',').map((row,i) =>
        <tr key={i}>{row.map((cell,j) => i ? <td key={j}>{cell}</td> : <th key={j}>{cell}</th>)}</tr>)}</tbody></table></div>}
    {more && <div className="preview-more">{bytes.length >= limit ? '仅预览前 4 MB，请下载查看全文' :
      <button disabled={loading} onClick={() => setOffset(bytes.length)}>{loading ? '读取中…' : '已显示部分内容，继续加载'}</button>}</div>}
  </>;
}

function Source({name,text,wrap}: {name:string; text:string; wrap:boolean}) {
  const highlighted = useMemo(() => {
    const ext = name.split('.').pop()!.toLowerCase();
    const alias: Record<string,string> = {htm:'xml',html:'xml',vue:'xml',tsx:'typescript',mjs:'js',cjs:'js',toml:'ini'};
    const language = Object.hasOwn(alias, ext) ? alias[ext] : ext;
    let code = text;
    if (ext === 'json' && text.length <= chunk) {
      try { code = JSON.stringify(JSON.parse(text), null, 2); } catch { /* Preserve partial JSON. */ }
    }
    if (code.length > chunk || !hljs.getLanguage(language)) return null;
    return hljs.highlight(code,{language,ignoreIllegals:true}).value;
  }, [name,text]);
  return <pre className={'preview-source' + (wrap?' wrap':'')}>
    {!wrap && text.length <= chunk && <span aria-hidden="true" className="preview-numbers">{Array.from({length: (highlighted ?? text).split('\n').length}, (_,i) => i + 1).join('\n')}</span>}
    {highlighted === null ? <code>{text}</code> : <code className="hljs" dangerouslySetInnerHTML={{__html:highlighted}}/>}
  </pre>;
}
