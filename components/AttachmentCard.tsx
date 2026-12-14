'use client';
import { useState } from 'react';
import { Download, ExternalLink, FileText } from 'lucide-react';
import { attachmentDownload, attachmentKind, type ViewableAttachment } from '@/lib/attachment-viewer';
import { AttachmentViewer } from './AttachmentViewer';
import styles from './AttachmentViewer.module.css';
export function AttachmentCard({file}:{file:ViewableAttachment}) {
 const [open,setOpen]=useState(false),[failed,setFailed]=useState(false);
 const kind=attachmentKind(file),source=file.url || file.data || '';
 return <div className={styles.card}>
  {kind==='video'&&!failed&&<video controls playsInline preload="metadata" src={source+'#t=0.001'} aria-label={file.name} className={styles.video} onError={()=>setFailed(true)}/>}
  <div className={styles.fileRow}><FileText size={20} aria-hidden/><div className={styles.fileInfo}><span title={file.name}>{file.name}</span>{file.size!=null&&<small>{file.size<1048576?`${Math.ceil(file.size/1024)} KB`:`${(file.size/1048576).toFixed(1)} MB`}</small>}</div></div>
  {(failed||(kind==='download'&&file.type.startsWith('video/')))&&<p className={styles.notice}>This video cannot play here. Download it to watch in your player.</p>}
  <div className={styles.actions}>
   {['pdf','markdown','code','text'].includes(kind)&&<button onClick={()=>setOpen(true)} aria-label={`Open ${file.name}`}><ExternalLink size={15}/> Open</button>}
   <a href={attachmentDownload(file)} download={file.name} aria-label={`Download ${file.name}`}><Download size={15}/> Download</a>
  </div>
  {open&&<AttachmentViewer file={file} onClose={()=>setOpen(false)}/>}
 </div>;
}
