'use client';
import { Archive, ArrowUp, Check, ChevronDown, Clipboard, Download, FileText, Globe2, Image as ImageIcon, MessageCircle, PanelLeftClose,
  PanelLeftOpen, Paperclip, Pencil, Plus, RotateCcw, Search, Square, Sparkles, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, apiPath, messageOf, number, type Destination, type Visitor, useData } from './client';
import { Document, ErrorLine, Pending, SourceList } from './common';
import { attachmentExtensions, attachmentSize, attachmentTooLarge, isImageAttachment, money, tierNames,
  type ChatDocument, type Conversation, type Message, type Tier } from '../lib/shared';

type Limits = {
  daily: { questions: number; tokens: number; reservedTokens: number; deep: number; micro: number };
  allowance: { questions: number | null; tokens: number | null; deep: number | null; cycleMicro: number | null };
  spent: number; modelService: boolean; modelServiceReason: string | null; canExportWord: boolean; attachmentLimit: number;
};
type Thread = { conversation: Conversation; messages: Message[] };
type Event = { type: 'start'; thread: string; message: Message } | { type: 'done'; message: Message; problem?: string } |
  { type: 'stage' | 'delta' | 'error'; text: string };

export function ChatView({ user, id, navigate, demo }: { user: Visitor; id: string; navigate: Destination; demo: boolean }) {
  const threads = useData<Conversation[]>('threads');
  const thread = useData<Thread>(id ? 'threads/' + id : null);
  const limits = useData<Limits>('limits', true);
  const paused = limits.value?.modelService === false;
  const reloadLimits = limits.reload;
  useEffect(() => {
    if (!paused && !limits.error) return;
    const refresh = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) reloadLimits();
    };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [paused, limits.error, reloadLimits]);
  const [snapshot, setSnapshot] = useState<{ id: string; messages: Message[] }>({ id, messages: [] });
  const [prompt, setPrompt] = useState('');
  const [tier, setTier] = useState<Tier>(user.defaultTier);
  const [searchOn, setSearchOn] = useState(false);
  const [keywords, setKeywords] = useState('');
  const [running, setRunning] = useState(false);
  const [stage, setStage] = useState('');
  const [partial, setPartial] = useState('');
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [sidebar, setSidebar] = useState(true);
  const [archives, showArchives] = useState(false);
  const [rename, setRename] = useState(false);
  const [title, setTitle] = useState('');
  const [copied, setCopied] = useState('');
  const [uploads, setUploads] = useState<File[]>([]);
  const [selection, setSelection] = useState<ChatDocument[] | null>(null);
  const [revise, setRevise] = useState(false);
  const [dropTarget, setDropTarget] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (window.matchMedia('(max-width: 790px)').matches) setSidebar(false); }, []);
  useEffect(() => {
    if (thread.value && thread.value.conversation.id === id && !controller.current) {
      setSnapshot({ id, messages: thread.value.messages });
      setTitle(thread.value.conversation.title);
    }
  }, [thread.value, id]);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => { setUploads([]); setSelection(null); setRevise(false); }, [id]);
  useEffect(() => {
    if (running) end.current?.scrollIntoView({ block: 'end' });
  }, [partial, running]);
  const messages = snapshot.id === id || running ? snapshot.messages : thread.value?.conversation.id === id ? thread.value.messages : [];
  const lastQuestion = messages.findLast(message => message.role === 'user');
  const saved = selection ?? lastQuestion?.documents ?? [];
  const attachmentCount = saved.length + uploads.length;
  const images = saved.filter(document => document.kind === 'image').length + uploads.filter(file => isImageAttachment(file.name)).length;
  const canExportWord = limits.value?.canExportWord ?? user.canExportWord;
  const canRevise = canExportWord && attachmentCount === 1 && images === 0;
  const revisionMode = revise && canRevise;
  const maxFiles = limits.value?.attachmentLimit ?? user.attachmentLimit;
  const limit = attachmentSize(tier, maxFiles);
  const attachmentError = attachmentTooLarge([...saved.map(document => document.bytes), ...uploads.map(file => file.size)], tier, maxFiles);
  const canSend = !paused && user.models.includes(tier);
  const canAttach = canSend && !running && attachmentCount < maxFiles;
  const pauseMessage = limits.value?.modelService === false
    ? (limits.value.modelServiceReason ?? 'New replies are temporarily paused.')
    : 'This account has no enabled model.';
  const filtered = (threads.value ?? []).filter(item => item.archived === archives && item.title.toLowerCase().includes(query.toLowerCase()));

  function openThread(threadId?: string) {
    if (running) return;
    setError(''); setRename(false); setTitle(''); setUploads([]); setSelection(null); setRevise(false);
    setSnapshot({ id: threadId ?? '', messages: [] });
    navigate('chat', threadId ? { thread: threadId } : {});
    if (window.innerWidth < 790) setSidebar(false);
  }

  function addFiles(files: File[]) {
    if (!files.length || running || !canSend) return;
    const next = [...uploads, ...files];
    if (files.some(file => !attachmentExtensions.some(extension => file.name.toLowerCase().endsWith(extension)))) {
      setError('Choose PDF, Word (.docx), TXT, Markdown, PNG or JPG files.'); return;
    }
    const problem = attachmentTooLarge([...saved.map(document => document.bytes), ...next.map(file => file.size)], tier, maxFiles);
    if (problem) { setError(problem); return; }
    setUploads(next); setError('');
  }

  async function send(text: string) {
    const content = text.trim() || (uploads.length && !revisionMode
      ? images === attachmentCount ? 'Describe the attached images.' : 'Summarize the attachments.' : '');
    if (!content || running || !canSend || attachmentError || (searchOn && !keywords.trim())) return;
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true); setPartial(''); setError('');
    setStage(uploads.length ? 'Reading attachments…' : searchOn ? 'Searching public sources…' : 'Preparing a reply…');
    let discovered = id;
    let accepted = false;
    let working = [...messages];
    try {
      const payload = JSON.stringify({ id: crypto.randomUUID(), thread: id || undefined, tier, prompt: content,
        publicSearch: searchOn ? keywords : undefined, documentIds: saved.map(document => document.id), revise: revisionMode });
      const form = new FormData();
      form.set('request', payload);
      for (const file of uploads) form.append('files', file);
      const response = await fetch(apiPath + 'chat', { method: 'POST', signal: abort.signal,
        headers: uploads.length ? { 'X-Ask-Me-Tier': tier } : { 'Content-Type': 'application/json' },
        body: uploads.length ? form : payload });
      if (!response.ok) {
        const data = await response.json();
        throw Error(data.error ?? 'The request could not be sent.');
      }
      if (!response.body) throw Error('The stream could not be opened.');
      const stream = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let assembled = '';
      while (true) {
        const next = await stream.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines.filter(Boolean)) {
          const event = JSON.parse(line) as Event;
          switch (event.type) {
            case 'start':
              discovered = event.thread;
              accepted = true;
              working = [...working, event.message];
              setSnapshot({ id: discovered, messages: working });
              setPrompt(''); setUploads([]); setSelection(null); setRevise(false); setStage('Preparing a reply…');
              break;
            case 'stage': setStage(event.text); break;
            case 'delta': assembled += event.text; setPartial(assembled); break;
            case 'done':
              working = [...working, event.message];
              setSnapshot({ id: discovered, messages: working });
              setPartial('');
              if (event.problem) setError(event.problem);
              break;
            case 'error': setError(event.text); break;
          }
        }
      }
    } catch (problem) {
      if (abort.signal.aborted) setError('Generation stopped. Reopen the conversation to see the saved reply.');
      else setError(messageOf(problem));
    } finally {
      controller.current = null;
      setRunning(false); setPartial(''); setStage('');
      if (discovered && discovered !== id) navigate('chat', { thread: discovered });
      else if (accepted) thread.reload();
      threads.reload(); limits.reload();
    }
  }

  async function editTitle(event: FormEvent) {
    event.preventDefault();
    try { await api('threads/' + id, { title }); setRename(false); threads.reload(); thread.reload(); }
    catch (error) { setError(messageOf(error)); }
  }
  async function archive() {
    try { await api('threads/' + id, { archived: !thread.value?.conversation.archived }); threads.reload(); openThread(); }
    catch (error) { setError(messageOf(error)); }
  }
  return <div className={'chat-layout ' + (!sidebar ? 'sidebar-closed' : '')}>
    {sidebar && <aside className="chat-sidebar" aria-label="Conversation history">
      <div className="sidebar-top"><button className="outline full" onClick={() => openThread()} disabled={running}><Plus size={17} /> New conversation</button>
        <label className="sidebar-search"><Search size={16} /><input aria-label="Search conversations" placeholder="Search conversations" value={query} onChange={e => setQuery(e.target.value)} /></label></div>
      <div className="history-heading"><span>{archives ? 'Archived' : 'Conversations'}</span><button className="icon-button" title={archives ? 'Show current conversations' : 'Show archived conversations'} onClick={() => showArchives(!archives)}><Archive size={16} /></button></div>
      <div className="history">
        <ErrorLine text={threads.error} />
        {filtered.map(item => <button className={'thread-button ' + (id === item.id ? 'selected' : '')}
          onClick={() => openThread(item.id)} key={item.id} disabled={running}><MessageCircle size={16} /><span>{item.title}</span></button>)}
        {threads.value && !filtered.length && <p className="sidebar-empty">{query ? 'No matching conversations.' : 'No conversations here yet.'}</p>}
      </div>
      <div className="sidebar-bottom"><span className="label-small">Today’s usage{demo && ' · simulated'}</span>
        {limits.value && <><strong>{number(limits.value.daily.questions)}{limits.value.allowance.questions !== null ? ' / ' + number(limits.value.allowance.questions) : ''} questions</strong>
          <small>{number(limits.value.daily.tokens)}{limits.value.allowance.tokens !== null ? ' / ' + number(limits.value.allowance.tokens) : ''} tokens</small>
          {user.models.includes('deep') && <small>{number(limits.value.daily.deep)}{limits.value.allowance.deep !== null ? ' / ' + number(limits.value.allowance.deep) : ''} Deep Research</small>}
          {limits.value.daily.reservedTokens > 0 && <small>{number(limits.value.daily.reservedTokens)} tokens reserved separately</small>}
          <small>{money(limits.value.daily.micro)} estimated today</small>
          <small>{money(limits.value.spent)}{limits.value.allowance.cycleMicro !== null && ' / ' + money(limits.value.allowance.cycleMicro)} this grant period</small></>}
      </div>
    </aside>}
    <main className="chat-main">
      <div className="chat-toolbar">
        <div className="toolbar-left"><button className="icon-button" aria-label={sidebar ? 'Hide history' : 'Show history'} onClick={() => setSidebar(!sidebar)}>{sidebar ? <PanelLeftClose size={19} /> : <PanelLeftOpen size={19} />}</button>
          {rename ? <form className="inline-form" onSubmit={editTitle}><input aria-label="Conversation title" value={title} onChange={e => setTitle(e.target.value)} required maxLength={100} />
            <button className="icon-button" aria-label="Save title"><Check size={17} /></button></form>
            : <strong className="thread-title">{id ? thread.value?.conversation.title ?? 'Conversation' : 'New conversation'}</strong>}
        </div>
        <div className="toolbar-right">
          {id && <><button title="Rename conversation" className="icon-button" onClick={() => setRename(!rename)} disabled={running}><Pencil size={16} /></button>
            <button title={thread.value?.conversation.archived ? 'Restore conversation' : 'Archive conversation'} className="icon-button" onClick={archive} disabled={running}><Archive size={16} /></button></>}
          <label className="tier-select"><span className="sr-only">Model</span>
            <select aria-label="Model" value={tier} onChange={e => setTier(e.target.value as Tier)} disabled={running || !user.models.length}>
              {user.models.length ? user.models.map(value => <option key={value} value={value}>{tierNames[value]}</option>) : <option value="">No models enabled</option>}
            </select><ChevronDown size={15} /></label>
        </div>
      </div>
      <div className="chat-scroll">
        <ErrorLine text={thread.error} />
        {id && !thread.value && !thread.error && messages.length === 0 && !running && <Pending />}
        {!id && messages.length === 0 && !running && <div className="chat-welcome">
          <span className="welcome-icon"><Sparkles size={24} strokeWidth={1.6} /></span>
          <h1>What’s on your mind?</h1>
        </div>}
        {(messages.length > 0 || running) && <div className="messages">
          {messages.map(item => <article key={item.id} className={'message ' + item.role}>
            <div className="message-label">{item.role === 'user' ? 'You' : 'Ask Me'}{item.tier && item.role === 'assistant' && <small>{tierNames[item.tier]}</small>}</div>
            {item.role === 'user' ? <>
              {!!item.documents?.length && <div className="attachment-list" aria-label="Attached documents">
                {item.documents.map(document => <a className={'attachment' + (document.kind === 'image' ? ' image-attachment' : '')}
                  key={document.id} href={apiPath + 'documents/' + document.id} target="_blank" rel="noreferrer"
                  title={document.kind === 'image' ? 'View image' : 'View extracted text'}>
                  {document.kind === 'image' ? <img src={apiPath + 'documents/' + document.id} alt="" loading="lazy" /> : <FileText size={15} />}
                  <span>{document.name}</span>
                </a>)}
                {!running && <button className="quiet" type="button" onClick={() => { setUploads([]); setSelection(item.documents ?? []); setRevise(false); }}>Use again</button>}
              </div>}
              <p className="user-text">{item.content}</p>
              {item.document_excerpts && <small className="document-coverage">The reply uses selected excerpts from the attached files.</small>}
            </>
              : <><Document text={item.content || (item.completion === 'failed' ? 'The reply could not be completed.' : 'Generation stopped.')} /><SourceList sources={item.sources} />
                {item.completion !== 'complete' && item.content && <p className="muted">Partial reply</p>}
                {canExportWord && item.completion === 'complete' && item.content.trim() && id && <a className="document-download" href={apiPath + 'threads/' + id + '/' + item.id} download>
                  <Download size={16} /> {item.revision_name ? 'Download revised Word document' : 'Download Word'}
                </a>}
                {item.content && <button className="icon-button copy-button" title="Copy answer" onClick={async () => {
                  try { await navigator.clipboard.writeText(item.content); setCopied(item.id); } catch { setError('Copy is unavailable in this browser.'); }
                }}>{copied === item.id ? <Check size={15} /> : <Clipboard size={15} />}</button>}</>}
          </article>)}
          {running && <article className="message assistant live" aria-live="polite">
            <div className="message-label">Ask Me <small>{tierNames[tier]}</small></div>
            {partial ? <Document text={partial} /> : <Pending text={stage} />}
          </article>}
          <div ref={end} />
        </div>}
      </div>
      <div className="composer-area">
        {!canSend && <p className="limit-banner" role="status">{pauseMessage} Your history is available.
          {paused && <> <button type="button" className="quiet" onClick={reloadLimits}>Check again</button></>}
          {user.canOpenAdmin && limits.value?.modelService === false && <> <a href="/admin?view=budget">View usage &amp; budget</a></>}
        </p>}
        <ErrorLine text={error || attachmentError} />
        {lastQuestion && !lastQuestion.documents?.length && !attachmentCount && !running && canSend && <button className="quiet retry-button" onClick={() => send(lastQuestion.content)}><RotateCcw size={14} /> Ask again</button>}
        <form className={'composer' + (dropTarget ? ' composer-drop-target' : '')}
          onSubmit={e => { e.preventDefault(); void send(prompt); }}
          onDragOver={e => {
            if (!e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = canAttach ? 'copy' : 'none';
            setDropTarget(canAttach);
          }}
          onDragLeave={e => {
            if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDropTarget(false);
          }}
          onDrop={e => {
            setDropTarget(false);
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            addFiles(Array.from(e.dataTransfer.files));
          }}>
          {dropTarget && <div className="drop-hint" aria-hidden="true">Drop files to attach</div>}
          {!!attachmentCount && <div className="attachment-list composer-attachments" aria-label="Documents for this question">
            {saved.map(document => <span className="attachment" key={document.id}>
              {document.kind === 'image' ? <ImageIcon size={15} /> : <FileText size={15} />}<span>{document.name}</span>
              <button type="button" disabled={running} aria-label={'Remove ' + document.name} onClick={() => setSelection(saved.filter(item => item.id !== document.id))}><X size={14} /></button>
            </span>)}
            {uploads.map((file, index) => <span className="attachment" key={index}>
              {isImageAttachment(file.name) ? <ImageIcon size={15} /> : <FileText size={15} />}<span>{file.name}</span>
              <button type="button" disabled={running} aria-label={'Remove ' + file.name} onClick={() => setUploads(uploads.filter((_, i) => i !== index))}><X size={14} /></button>
            </span>)}
          </div>}
          <textarea aria-label="Ask a question" placeholder={revisionMode ? 'What would you like revised?' :
            attachmentCount ? 'Ask about your attachments…' : id ? 'Continue the conversation…' : 'Ask a question…'} value={prompt} onChange={e => setPrompt(e.target.value)} rows={2} maxLength={6000}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          {searchOn && <label className="keyword-input">Public search terms<input value={keywords} onChange={e => setKeywords(e.target.value)} placeholder="What would you like to look up?" maxLength={180} required /></label>}
          <div className="composer-controls">
            <div className="composer-tools">
              <input hidden ref={fileInput} type="file" aria-label="Choose documents" multiple accept={attachmentExtensions.join(',')}
                onChange={e => { addFiles(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ''; }} />
              <button className="chip" type="button" disabled={!canAttach}
                title={`PDF, DOCX, TXT, Markdown, PNG or JPG · ${limit.file} MB each · ${limit.total} MB total`}
                onClick={() => fileInput.current?.click()}>
                <Paperclip size={15} /> Attach files
              </button>
              {canRevise && <button type="button" className={'chip ' + (revisionMode ? 'active' : '')}
                disabled={running} aria-pressed={revisionMode} onClick={() => setRevise(!revisionMode)}><Pencil size={14} /> Revise as Word</button>}
              {user.web && <button className={'chip ' + (searchOn ? 'active' : '')} type="button" disabled={running} onClick={() => setSearchOn(!searchOn)} aria-pressed={searchOn}>
                <Globe2 size={15} /> Web search</button>}
            </div>
            {running ? <button className="send" type="button" aria-label="Stop generating" onClick={() => controller.current?.abort()}><Square size={17} /></button>
              : <button className="send" aria-label="Send question" disabled={!canSend || !!attachmentError || (!prompt.trim() && (!uploads.length || revisionMode)) || (searchOn && !keywords.trim())}><ArrowUp size={20} /></button>}
          </div>
        </form>
        <p className="composer-note">{tierNames[tier]} attachments: {limit.file} MB per file · {limit.total} MB total · Up to {maxFiles} files per question · AI-generated replies</p>
      </div>
    </main>
  </div>;
}
