import React from 'react';
import { Bot } from 'lucide-react';
import { emblemFamily } from './model-emblem';

// OpenAI knot: Simple Icons 14 (CC0), OpenAI trademark. Shared by chat and Team.
// Source: https://github.com/simple-icons/simple-icons/blob/14.0.0/icons/openai.svg
export const OPENAI_LOGO_PATH = 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z';

function OpenAILogo({ className = 'w-4 h-4' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" role="img" aria-label="OpenAI" className={`platform-logo-openai ${className}`}><path d={OPENAI_LOGO_PATH} fill="currentColor" /></svg>;
}

/** Dedicated on-device silicon core emblem for local models (Qwen, Gemma, Llama, custom local builds). */
export function LocalModelLogo({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg viewBox="-12 -12 24 24" role="img" aria-label="Local model" className={`platform-logo-local text-emerald-400 ${className}`} fill="none">
      <rect x="-6.2" y="-6.2" width="12.4" height="12.4" rx="2.6" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.6" />
      <path d="M-2.6-9.5v3.1M2.6-9.5v3.1M9.5-2.6H6.4M9.5 2.6H6.4M-2.6 6.4v3.1M2.6 6.4v3.1M-9.5-2.6h3.1M-9.5 2.6h3.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M0-3.3 3.3 0 0 3.3-3.3 0Z" fill="currentColor" />
    </svg>
  );
}

export function getPlatformColor(modelId: string): string {
  const family = emblemFamily(modelId);
  if (family === 'deepseek') return 'ring-blue-400/40';
  if (family === 'gemini') return 'ring-blue-400/30';
  if (family === 'grok') return 'ring-slate-300/25';
  if (family === 'openai') return 'ring-emerald-400/40';
  if (family === 'local') return 'ring-emerald-400/45';
  return 'ring-orange-400/40'; // Claude
}

// Platform logo images — served from /public/icons/platforms/
export function getPlatformLogo(modelId: string | undefined | null): React.ReactNode {
  if (!modelId) return <Bot className="w-4 h-4 text-white/80" />;
  const family = emblemFamily(modelId);
  if (family === 'deepseek') return <img src="/icons/platforms/deepseek.png" className="w-4 h-4 object-contain" alt="DeepSeek" />;
  if (family === 'gemini') return <img src="/icons/platforms/gemini.png" className="w-4 h-4 object-contain" alt="Gemini" />;
  if (family === 'grok') return <span className="flex items-center justify-center w-4 h-4 rounded-[3px] bg-white"><img src="/icons/platforms/grok.png" className="w-3.5 h-3.5 object-contain" alt="Grok" /></span>;
  if (family === 'openai') return <OpenAILogo className="w-4 h-4" />;
  if (family === 'local') return <LocalModelLogo className="w-4 h-4" />;
  // Anthropic Claude (opus, sonnet, haiku, claude-*)
  return <img src="/icons/platforms/claude.png" className="w-4 h-4 object-contain" alt="Claude" />;
}
