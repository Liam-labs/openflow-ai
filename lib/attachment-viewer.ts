export interface ViewableAttachment { name: string; type: string; url?: string; data?: string; size?: number }
export type AttachmentKind = 'video' | 'pdf' | 'markdown' | 'code' | 'text' | 'download';
export function attachmentKind(file: ViewableAttachment): AttachmentKind {
 const ext = file.name.split('.').pop()?.toLowerCase();
 if (ext === 'mov') return 'download';
 if (['mp4','webm'].includes(ext || '') && ['video/mp4','video/webm'].includes(file.type)) return 'video';
 if (ext === 'pdf' && file.type === 'application/pdf') return 'pdf';
 if (['md','markdown','mdown'].includes(ext || '')) return 'markdown';
 if (['js','jsx','ts','tsx','py','rb','go','rs','java','c','h','cpp','cs','css','scss','html','htm','svg','xml','json','yaml','yml','sh','sql','toml','ini'].includes(ext || '')) return 'code';
 if (file.type.startsWith('text/') || ['txt','log','csv'].includes(ext || '')) return 'text';
 return 'download';
}
export function attachmentDownload(file: ViewableAttachment): string {
 const source=file.url || file.data || '';
 if (!file.url) return source;
 return `${source}${source.includes('?') ? '&' : '?'}download=1&name=${encodeURIComponent(file.name)}`;
}
export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
export async function readAttachmentText(response: Response): Promise<string> {
 if (!response.ok) throw new Error('This file could not be loaded. You can still download it.');
 if (Number(response.headers.get('content-length')) > MAX_PREVIEW_BYTES) throw new Error('This file is too large to preview. Download it to read the full file.');
 const reader=response.body?.getReader();
 if (!reader) throw new Error('Preview is unavailable. Download the file instead.');
 const chunks:Uint8Array[]=[];let length=0;
 try {
  while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>MAX_PREVIEW_BYTES){await reader.cancel();throw new Error('This file is too large to preview. Download it to read the full file.');}chunks.push(value);}
 } finally {reader.releaseLock();}
 const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
 return new TextDecoder().decode(bytes);
}
/** False only when the browser says it has no PDF reader of its own, as some phone browsers do. A PDF in a frame is an empty white sheet there. */
export function browserReadsPdf(): boolean {
 return typeof navigator==='undefined' || navigator.pdfViewerEnabled!==false;
}
/** The link that hands a PDF to whatever opens PDFs on this device. A browser refuses to open embedded bytes in a tab, so those are saved instead. */
export function pdfHandOver(source: string, name: string): { href: string; download?: string; target?: string; rel?: string } {
 return source.startsWith('data:') ? { href: source, download: name } : { href: source.split('#')[0], target: '_blank', rel: 'noopener noreferrer' };
}
/** Only attachment storage or explicitly typed embedded bytes may enter an in-app viewer. */
export function safeAttachmentPreview(file: ViewableAttachment): string | null {
 const source=file.url || file.data || '';
 if (/^\/api\/artifacts\/[a-z0-9_-]+\/content(?:\?[^#]*)?(?:#.*)?$/i.test(source)) return source;
 if (/^\/api\/collab\/images\/[a-z0-9._-]+(?:\?[^#]*)?(?:#.*)?$/i.test(source)) return source;
 const kind=attachmentKind(file);
 if (kind==='pdf' && /^data:application\/pdf;base64,[a-z0-9+/=\s]+$/i.test(source)) return source;
 if (['text','markdown','code'].includes(kind) && /^data:(?:text\/[a-z0-9.+-]+|application\/(?:json|javascript|xml|octet-stream));base64,[a-z0-9+/=\s]+$/i.test(source)) return source;
 return null;
}
