'use client';
import { MessageCircle, CheckCircle2, ExternalLink, LoaderCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import type { Source } from '../lib/shared';

export function Brand() {
  return <span className="brand"><span className="brand-mark" aria-hidden><MessageCircle size={18} strokeWidth={1.75} /></span>
    <strong>Ask Me</strong></span>;
}
export function Pending({ text = 'Loading…' }: { text?: string }) {
  return <div className="pending" role="status"><LoaderCircle className="spin" size={18} /> {text}</div>;
}
export function ErrorLine({ text }: { text: string }) { return text ? <div className="error-line" role="alert">{text}</div> : null; }
export function Notice({ children }: { children: ReactNode }) { return <div className="notice"><CheckCircle2 size={18} /> <div>{children}</div></div>; }
export function Document({ text }: { text: string }) {
  return <div className="document"><ReactMarkdown
    remarkPlugins={[remarkGfm, remarkMath]}
    rehypePlugins={[[rehypeKatex, { trust: false, strict: 'ignore' }]]}
    components={{
      img: () => null,
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
    }}>{text}</ReactMarkdown></div>;
}
export function SourceList({ sources }: { sources: Source[] }) {
  return sources.length ? <div className="source-list"><span className="label-small">Sources</span><ol>
    {sources.map((source, i) => <li key={source.url + i}>
      <a href={source.url} target="_blank" rel="noopener noreferrer">
        <span className="source-index">{i + 1}</span><span>{source.title}
          {source.locator && <small>{source.locator}</small>}</span><ExternalLink size={13} />
      </a>
    </li>)}
  </ol></div> : null;
}
