'use client';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Download, ExternalLink, FileText, X } from 'lucide-react';
import { attachmentDownload, attachmentKind, browserReadsPdf, pdfHandOver, safeAttachmentPreview, readAttachmentText, type ViewableAttachment } from '@/lib/attachment-viewer';
import styles from './AttachmentViewer.module.css';

const safeMarkdownComponents: Components = {
 a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
 img: ({ alt }) => <span>[Image: {alt || 'embedded image'}]</span>,
};

const readerComponents: Components = {
 p: ({ node, children }) => {
  const child = node?.children.length === 1 ? node.children[0] : null;
  const image = child?.type === 'element' && (child.tagName === 'img'
   || (child.tagName === 'a' && child.children.length === 1
    && child.children[0].type === 'element' && child.children[0].tagName === 'img'));
  return <p className={image ? styles.figureRow : undefined}>{children}</p>;
 },
 table: ({ children }) => <div className={styles.tableScroll} role="region" aria-label="Table" tabIndex={0}><table>{children}</table></div>,
};

export function MarkdownDocument({ text, reader = false, embeddedImages = false }: {
 text: string; reader?: boolean; embeddedImages?: boolean;
}) {
 const components = embeddedImages ? readerComponents : reader ? { ...safeMarkdownComponents, ...readerComponents } : safeMarkdownComponents;
 return <article className={`${styles.markdown}${reader ? ` ${styles.reader}` : ''}`}>
  <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components}>{text}</ReactMarkdown>
 </article>;
}

export function AttachmentContent({file, reader=false, onFailed}: {file:ViewableAttachment; reader?:boolean; /** There is a message to read instead of the file. */ onFailed?:()=>void}) {
 const kind=attachmentKind(file), source=safeAttachmentPreview(file);
 const [pdfReady,setPdfReady]=useState(false);
 const [text,setText]=useState<string|null>(null),[error,setError]=useState('');
 useEffect(()=>{
  setText(null);setError('');setPdfReady(false);
  if (kind==='pdf' && source) {
   const controller=new AbortController();
   fetch(source,{signal:controller.signal}).then(async response=>{
    const supported=response.ok && response.headers.get('content-type')?.split(';')[0].trim()==='application/pdf';
    await response.body?.cancel();
    if(!controller.signal.aborted){if(supported)setPdfReady(true);else setError('PDF preview is unavailable for this file. Download it to open in your PDF reader.');}
   }).catch(()=>{if(!controller.signal.aborted)setError('PDF preview could not load. You can still download the file.');});
   return()=>controller.abort();
  }
  if (!source || !['markdown','code','text'].includes(kind)) return;
  const controller=new AbortController();
  fetch(source,{signal:controller.signal}).then(readAttachmentText).then(setText).catch(e=>{if(!controller.signal.aborted)setError(e.message || 'Preview unavailable.');});
  return()=>controller.abort();
 },[source,kind]);
 const failed=useRef(onFailed);failed.current=onFailed;
 useEffect(()=>{if(error||!source)failed.current?.();},[error,source]);
 if(!source)return <p role="alert" className={styles.notice}>This attachment cannot be previewed here. Use Download to open it.</p>;
 if(error)return <p role="alert" className={styles.notice}>{error}</p>;
 if(kind==='pdf'&&!pdfReady)return <p role="status" className={styles.notice}>Loading PDF preview…</p>;
 if(kind==='pdf'&&!browserReadsPdf())return <div className={styles.noReader}><FileText size={36} strokeWidth={1.4} aria-hidden/><p>This browser can&apos;t show a PDF inside DevFlow.</p><a {...pdfHandOver(source,file.name)}><ExternalLink size={16} aria-hidden/> Open the PDF</a></div>;
 if(kind==='pdf')return <iframe className={styles.pdf} src={source} title={`PDF: ${file.name}`} />;
 if(kind==='video')return <video className={styles.video} controls playsInline preload="metadata" src={source} />;
 if(text===null)return <p role="status" className={styles.notice}>Loading preview…</p>;
 if(kind==='markdown')return <MarkdownDocument text={text} reader={reader} />;
 return <pre className={styles.code}><code>{text}</code></pre>;
}
export function AttachmentViewer({file,onClose}:{file:ViewableAttachment;onClose:()=>void}) {
 const dialog=useRef<HTMLDivElement>(null),close=useRef(onClose);close.current=onClose;
 useEffect(()=>{
  const previous=document.activeElement as HTMLElement|null;dialog.current?.focus();
  const key=(e:KeyboardEvent)=>{
   if(e.key==='Escape'){e.stopPropagation();e.preventDefault();close.current();}
   if(e.key==='Tab'){
    const items=dialog.current?.querySelectorAll<HTMLElement>('button,a[href],iframe');if(!items?.length)return;
    const first=items[0],last=items[items.length-1];
    if(e.shiftKey&&(document.activeElement===first||document.activeElement===dialog.current)){e.preventDefault();last.focus();}
    else if(!e.shiftKey&&(document.activeElement===last||document.activeElement===dialog.current)){e.preventDefault();first.focus();}
   }
  };
  document.addEventListener('keydown',key,true);return()=>{document.removeEventListener('keydown',key,true);previous?.focus();};
 },[]);
 return createPortal(<div className={styles.overlay} onClick={onClose}><div ref={dialog} role="dialog" aria-modal="true" aria-label={`Preview: ${file.name}`} tabIndex={-1} className={styles.panel} onClick={e=>e.stopPropagation()}>
  <header className={styles.header}><h2 title={file.name}>{file.name}</h2><a href={attachmentDownload(file)} download={file.name}><Download size={16}/> Download</a><button onClick={onClose} aria-label="Close file preview"><X size={20}/></button></header>
  <div className={styles.content}><AttachmentContent file={file}/></div>
 </div></div>, document.body);
}
