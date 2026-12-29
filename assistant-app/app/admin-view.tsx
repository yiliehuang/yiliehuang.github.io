'use client';

import { Activity, ArrowLeft, ArrowRight, BookOpen, CalendarDays, ChevronRight, CircleDollarSign, ClipboardList,
  FileText, Globe2, LayoutDashboard, Mail, MessageSquare, Search, Settings2, ShieldCheck, Users } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, formatDate, messageOf, number, type Destination, useData } from './client';
import { Document, ErrorLine, Notice, Pending, SourceList } from './common';
import { categories, categoryNames, dayKey, effectivePolicy, hongKongDollars, microUsdFromHkd, money, tierNames, tiers, type Category, type Conversation,
  type Message, type Model, type Policy, type Tier, type Totals } from '../lib/shared';

const nav = [
  ['users', 'Users', Users], ['overview', 'Overview', LayoutDashboard], ['requests', 'Access requests', ClipboardList],
  ['records', 'Conversations', MessageSquare], ['reports', 'Daily reports', FileText],
  ['budget', 'Usage & budget', CircleDollarSign], ['models', 'Model settings', Settings2],
  ['library', 'Knowledge base', BookOpen], ['domains', 'School domains', Globe2],
] as const;
type Budget = {
  grant: { grant_micro: string | number; starts_at: string; ends_at: string; reconciled_at: string; halt_reason: string | null } | null;
  available: number; remaining: number; billedMicro: number; heldMicro: number; enabled: boolean; pausedByOwner: boolean;
};
type RequestRow = { id: string; email: string; name: string; institution: string; verified_at: string; state: string };
type AdminUser = {
  id: string; email: string; name: string; personal: boolean; category: Category; state: 'invited' | 'active' | 'paused'; policy: Partial<Policy>;
  password_set: boolean; today: Totals; cycle: Totals | null; lifetime: Totals;
};
type RecordRow = { id: string; title: string; updated_at: string; name: string; email: string; category: Category; owner_id: string };
type Execution = { tier: Tier; state: string; input_tokens: number; output_tokens: number; reasoning_tokens: number;
  search_calls: number; micro: string | number; created_at: string };
type Digest = {
  day_key: string; stats: { active: number; questions: number; tokens: number; reservedTokens?: number; micro: number; deep: number };
  entries: { id: string; owner_id: string; name: string; category: Category; title: string; summary: string; questions: number; generated: boolean }[];
};
const dateUTC = (value: string) => new Date(value).toISOString().slice(0, 16);
const names = Object.fromEntries(nav.map(([key, label]) => [key, label]));

function useSave() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  async function save(action: () => Promise<void>) {
    setBusy(true); setSaved(false); setError('');
    try { await action(); setSaved(true); }
    catch (error) { setError(messageOf(error)); }
    finally { setBusy(false); }
  }
  return { busy, error, saved, save };
}
function Load({ error, loading }: { error: string; loading: boolean }) {
  return error ? <ErrorLine text={error} /> : loading ? <Pending /> : null;
}
function Stat({ label, value, detail }: { label: string; value: ReactNode; detail?: ReactNode }) {
  return <div className="stat"><span className="label-small">{label}</span><strong>{value}</strong>{detail && <small>{detail}</small>}</div>;
}
function BudgetSummary({ value, demo }: { value: Budget; demo: boolean }) {
  if (!value.grant) return <Notice>Record a verified subscription grant to open model access.</Notice>;
  const pct = Math.min(100, value.remaining / Number(value.grant.grant_micro) * 100);
  return <section className="credit-card">
    <div className="row-between"><span className="label-small">{demo ? 'SIMULATED GRANT BALANCE' : 'ESTIMATED GRANT BALANCE'}</span><span className={'pill ' + (value.enabled ? 'positive' : 'warning')}>{value.enabled ? 'Model service active' : 'Model service paused'}</span></div>
    <div className="credit-number">{money(value.remaining)} <small>of {money(Number(value.grant.grant_micro))}</small></div>
    <meter min={0} max={100} value={pct} low={20} optimum={100} high={50} aria-label="Estimated grant balance" />
    <div className="row-between muted"><span>{money(value.available)} available before the 5% stop</span><span>{pct.toFixed(1)}% remaining</span></div>
    {value.grant.halt_reason && <ErrorLine text={value.grant.halt_reason} />}
  </section>;
}
function Overview({ navigate, demo }: { navigate: Destination; demo: boolean }) {
  const data = useData<{ budget: Budget; pending: number; active: number; conversations: number; questions: number }>('owner/overview');
  if (!data.value) return <Load error={data.error} loading />;
  return <>
    <div className="admin-lede"><span className="eyebrow">OWNER WORKSPACE</span><h1>Overview</h1><p>Review access, conversations and the current API grant.</p></div>
    <div className="stats-grid">
      <Stat label="Active users" value={data.value.active} detail={<button className="text-link" onClick={() => navigate('users')}>Manage users <ArrowRight size={14} /></button>} />
      <Stat label="Questions today" value={data.value.questions} />
      <Stat label="Conversations" value={data.value.conversations} />
      <Stat label="Pending requests" value={data.value.pending} detail={<button className="text-link" onClick={() => navigate('requests')}>Review <ArrowRight size={14} /></button>} />
    </div>
    <BudgetSummary value={data.value.budget} demo={demo} />
    <div className="admin-links">
      <button className="outline" onClick={() => navigate('records')}><MessageSquare size={17} /> Browse conversations</button>
      <button className="outline" onClick={() => navigate('reports')}><CalendarDays size={17} /> Read daily reports</button>
      <button className="outline" onClick={() => navigate('budget')}><Activity size={17} /> Review credit settings</button>
    </div>
  </>;
}

function LimitField({ label, current, chosen, update, capped, dollars = false }: {
  label: string; current: number | null; chosen: number | null | undefined;
  update: (value: number | null | undefined) => void; capped: boolean; dollars?: boolean;
}) {
  return <div className="policy-limit"><label>{label}
    <select aria-label={label + ' setting'} value={chosen === undefined ? 'inherit' : chosen === null ? 'unlimited' : 'custom'}
      onChange={e => update(e.target.value === 'inherit' ? undefined : e.target.value === 'unlimited' ? null : current ?? 0)}>
      <option value="inherit">Role default ({current === null ? 'Unlimited' : dollars ? money(current) : number(current)})</option>
      <option value="custom">Custom</option>{!capped && <option value="unlimited">Unlimited</option>}
    </select></label>
    {typeof chosen === 'number' && <label><span className="sr-only">Custom {label}</span>
      <input type="number" required min="0" max={capped && current !== null ? (dollars ? hongKongDollars(current) : current) : undefined} step={dollars ? '0.0000001' : '1'} defaultValue={dollars ? hongKongDollars(chosen) : chosen}
        onChange={e => update(dollars ? microUsdFromHkd(Number(e.target.value)) : Number(e.target.value))} /></label>}
  </div>;
}
function PermissionFields({ category, policy, update }: { category: Category | 'owner'; policy: Partial<Policy>; update: (policy: Partial<Policy>) => void }) {
  const inherited = effectivePolicy(category);
  const choice = effectivePolicy(category, policy);
  function set<K extends keyof Policy>(key: K, value: Policy[K] | undefined) {
    const next = { ...policy };
    if (value === undefined) delete next[key]; else next[key] = value;
    update(next);
  }
  return <div className="permission-fields">
    <div className="row-between"><strong>Model access</strong><button className="quiet" type="button" onClick={() => update({})}>Use role defaults</button></div>
    <div className="tier-checks">{tiers.map(tier => <label className="check" key={tier}>
      <input type="checkbox" checked={choice.models.includes(tier)} onChange={e =>
        set('models', e.target.checked ? tiers.filter(t => t === tier || choice.models.includes(t)) : choice.models.filter(t => t !== tier))} />
      {tierNames[tier]}</label>)}</div>
    {choice.models.length > 0 && <label>Default model<select value={choice.defaultTier} onChange={e => set('defaultTier', e.target.value as Tier)}>
      {choice.models.map(tier => <option key={tier} value={tier}>{tierNames[tier]}</option>)}</select></label>}
    <div className="field-grid">
      <LimitField capped={category === 'owner'} label="Daily questions" chosen={policy.questions} current={inherited.questions} update={v => set('questions', v)} />
      <LimitField capped={category === 'owner'} label="Daily tokens" chosen={policy.tokens} current={inherited.tokens} update={v => set('tokens', v)} />
      <LimitField capped={category === 'owner'} label="Daily Deep Research" chosen={policy.deep} current={inherited.deep} update={v => set('deep', v)} />
      <LimitField capped={category === 'owner'} label="Grant-period limit (HK$)" chosen={policy.cycleMicro} current={inherited.cycleMicro} update={v => set('cycleMicro', v)} dollars />
    </div>
    <label className="check"><input type="checkbox" checked={choice.web} onChange={e => set('web', e.target.checked)} /> Allow public web search</label>
  </div>;
}
function Requests() {
  const data = useData<RequestRow[]>('owner/requests');
  const [selected, select] = useState<RequestRow | null>(null);
  const [category, setCategory] = useState<Category | ''>('');
  const [policy, setPolicy] = useState<Partial<Policy>>({});
  const submit = useSave();
  const pending = data.value?.filter(row => row.state === 'pending') ?? [];
  const decide = (decision: 'approve' | 'reject') => submit.save(async () => {
    if (!selected || (decision === 'approve' && !category)) return;
    await api('owner/requests/' + selected.id, decision === 'approve' ? { decision, category, policy } : { decision });
    select(null); setCategory(''); setPolicy({}); data.reload();
  });
  return <>
    <div className="admin-lede"><h1>Access requests</h1><p>Assign a group and review permissions before approving a verified school email.</p></div>
    <Load error={data.error} loading={!data.value} /><ErrorLine text={submit.error} />
    {submit.saved && <Notice>Decision saved.</Notice>}
    {!selected && data.value && (pending.length ? <div className="data-list">
      {pending.map(row => <div className="record-row" key={row.id}><div className="avatar-letter">{row.name.slice(0,1)}</div>
        <div className="record-text"><strong>{row.name}</strong><small>{row.institution} · {row.email}</small></div>
        <span className="pill">Verified</span><button className="outline" onClick={() => { select(row); setCategory(''); setPolicy({}); }}>Review <ChevronRight size={16} /></button>
      </div>)}</div> : <p className="empty">No verified requests waiting for review.</p>)}
    {selected && <form className="panel editor" onSubmit={e => { e.preventDefault(); void decide('approve'); }}>
      <button type="button" className="quiet" onClick={() => select(null)}><ArrowLeft size={16} /> All requests</button>
      <h2>{selected.name}</h2><p className="muted">{selected.institution} · {selected.email}</p>
      <label>Assign a category<select required value={category} onChange={e => { setCategory(e.target.value as Category | ''); setPolicy({}); }}>
        <option value="">Choose a category</option>{categories.map(c => <option key={c} value={c}>{categoryNames[c]}</option>)}
      </select></label>
      {category && <PermissionFields category={category} policy={policy} update={setPolicy} />}
      <div className="button-row"><button type="submit" className="primary" disabled={submit.busy || !category}>Approve access</button>
        <button type="button" className="outline" disabled={submit.busy} onClick={() => { if (window.confirm('Reject this verified access request?')) void decide('reject'); }}>Reject request</button>
      </div>
    </form>}
  </>;
}

function UserEditor({ item, done }: { item: AdminUser; done: (saved: boolean) => void }) {
  const [category, setCategory] = useState(item.category);
  const [policy, setPolicy] = useState(item.policy);
  const [state, setState] = useState(item.state);
  const submit = useSave();
  function persist(e: FormEvent) {
    e.preventDefault();
    void submit.save(async () => { await api('owner/users/' + item.id, { category, policy, state }); done(true); });
  }
  return <form className="panel editor" onSubmit={persist}>
    <div className="row-between"><h2>{item.name}</h2><button type="button" className="quiet" disabled={submit.busy} onClick={() => done(false)}>Close</button></div>
    <p className="muted">{item.email}</p>
    <div className="stats-grid mini">
      <Stat label="Today" value={number(item.today.tokens)} detail={item.today.questions + ' questions'} />
      <Stat label="Grant period" value={money(item.cycle?.micro ?? 0)} detail={number(item.cycle?.tokens ?? 0) + ' tokens'} />
      <Stat label="Lifetime" value={number(item.lifetime.tokens)} detail={money(item.lifetime.micro)} />
    </div>
    <div className="field-grid">
      <label>Category<select value={category} onChange={e => setCategory(e.target.value as Category)}>{categories.map(c => <option key={c} value={c}>{categoryNames[c]}</option>)}</select></label>
      <label>Account state<select disabled={item.state === 'invited'} value={state} onChange={e => setState(e.target.value as typeof state)}>
        {item.state === 'invited' ? <option value="invited">Awaiting setup</option> : <><option value="active">Active</option><option value="paused">Paused</option></>}
      </select></label>
    </div>
    <PermissionFields category={item.personal && category === 'collaborator' ? 'owner' : category} policy={policy} update={setPolicy} />
    <ErrorLine text={submit.error} /><button className="primary" disabled={submit.busy}>Save permissions</button>
  </form>;
}
function UserList() {
  const data = useData<Omit<AdminUser, 'today' | 'cycle' | 'lifetime'>[]>('owner/users?summary=1');
  const [selected, choose] = useState('');
  const detail = useData<AdminUser>(selected ? 'owner/users/' + selected : null);
  const [query, setQuery] = useState('');
  const [saved, setSaved] = useState('');
  const matches = data.value?.filter(user =>
    [user.name, user.email, categoryNames[user.category]].some(value => value.toLowerCase().includes(query.trim().toLowerCase())));
  return <>
    <div className="admin-lede"><h1>Users</h1><p>Choose an account to change its category, models or limits.</p></div>
    {selected ? detail.value?.id === selected ? <UserEditor key={selected} item={detail.value} done={changed => {
      if (changed) { setSaved('Permissions saved for ' + detail.value!.name + '.'); data.reload(); }
      choose('');
    }} /> : <><button className="quiet" onClick={() => choose('')}><ArrowLeft size={16} /> All users</button>
      <Load error={detail.error} loading /></> : <>
      <label className="search-field"><Search size={17} /><input aria-label="Find a user" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search by name, email or category" /></label>
      {saved && <p className="save-feedback" role="status">{saved}</p>}
      <Load error={data.error} loading={!data.value} />
      {matches && (matches.length ? <div className="user-directory"><table aria-label="User permissions">
        <thead><tr><th>Account</th><th>Category</th><th>Highest model</th><th>Daily limits</th><th>Password status</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{matches.map(item => {
          const personal = item.personal && item.category === 'collaborator';
          const policy = effectivePolicy(personal ? 'owner' : item.category, item.policy);
          const highest = tiers.filter(tier => policy.models.includes(tier)).at(-1);
          return <tr key={item.id}>
            <th scope="row"><strong>{item.name}</strong><small>{item.email}</small>
              {item.state !== 'active' && <span className="pill">{item.state === 'invited' ? 'Awaiting setup' : 'Paused'}</span>}</th>
            <td data-label="Category">{personal ? 'Personal · 2×' : categoryNames[item.category]}</td>
            <td data-label="Highest model">{highest ? tierNames[highest] : 'None'}</td>
            <td data-label="Daily limits"><span>{policy.questions === null ? 'Unlimited' : number(policy.questions)} questions</span>
              <small>{policy.tokens === null ? 'Unlimited' : number(policy.tokens)} tokens</small></td>
            <td data-label="Password status">{item.password_set ? 'Set' : 'Awaiting setup'}</td>
            <td><button className="outline" aria-label={'Edit limits for ' + item.name} onClick={() => { setSaved(''); choose(item.id); }}>Edit limits <ChevronRight size={15} /></button></td>
          </tr>;
        })}</tbody>
      </table></div> : <p className="empty">{query ? 'No matching users.' : 'No approved accounts yet.'}</p>)}
    </>}
  </>;
}
function ConversationIndex({ id, navigate }: { id: string; navigate: Destination }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const list = useData<RecordRow[]>(id ? null : 'owner/conversations?q=' + encodeURIComponent(filter));
  const detail = useData<{ conversation: Conversation & { name: string; email: string; category: Category }; messages: Message[]; executions: Execution[] }>(id ? 'owner/conversations/' + id : null);
  if (id) return <>
    <button className="quiet" onClick={() => navigate('records')}><ArrowLeft size={17} /> All conversations</button>
    <Load loading={!detail.value} error={detail.error} />
    {detail.value && <><div className="admin-lede"><h1>{detail.value.conversation.title}</h1>
      <p>{detail.value.conversation.name} · {categoryNames[detail.value.conversation.category]} · {detail.value.conversation.email}</p></div>
      <div className="admin-messages">{detail.value.messages.map(message => <article className={'message ' + message.role} key={message.id}>
        <div className="message-label">{message.role === 'user' ? detail.value!.conversation.name : 'Ask Me'} <small>{formatDate(message.created_at, true)}{message.tier && ' · ' + tierNames[message.tier]}</small></div>
        <Document text={message.content || 'No reply text was recorded.'} /><SourceList sources={message.sources} />
        {!!message.documents?.length && <small className="document-coverage">Attachments: {message.documents.map(document => document.name).join(', ')}</small>}
      </article>)}</div>
      {detail.value.executions.length > 0 && <section className="record-group"><h2>Conversation usage</h2><div className="data-list">
        {detail.value.executions.map((row, index) => <div className="record-row" key={index}><div className="record-text">
          <strong>{tierNames[row.tier]} · {formatDate(row.created_at, true)}</strong>
          <small>{row.state === 'settled'
            ? number(row.input_tokens) + ' input · ' + number(row.output_tokens) + ' output · ' +
              number(row.reasoning_tokens) + ' reasoning within output · ' + row.search_calls + ' searches'
            : row.state === 'held' ? 'In progress · reserved cost' : 'Usage incomplete · reserved cost kept'}</small>
        </div><span className="pill">{money(Number(row.micro))}</span></div>)}
      </div></section>}</>}
  </>;
  const groups = Map.groupBy(list.value ?? [], row => row.category);
  return <>
    <div className="admin-lede"><h1>Conversations</h1><p>Browse by person or search the conversation text.</p></div>
    <form className="inline-form" onSubmit={e => { e.preventDefault(); setFilter(query); }}>
      <label className="search-field"><Search size={17} /><input aria-label="Search all conversations" value={query} onChange={e => setQuery(e.target.value)} placeholder="Name, email or conversation text" /></label>
      <button className="outline">Search</button>
    </form>
    <Load loading={!list.value} error={list.error} />
    {list.value?.length === 0 && <p className="empty">No matching conversations.</p>}
    {[...groups.entries()].map(([category, rows]) => <section key={category} className="record-group">
      <h2>{categoryNames[category]}</h2>
      {[...Map.groupBy(rows, item => item.owner_id).values()].map(items => <details className="folder" open key={items[0].owner_id}>
        <summary><span className="avatar-letter">{items[0].name[0]}</span><span><strong>{items[0].name}</strong><small>{items[0].email}</small></span><span className="pill">{items.length}</span></summary>
        {items.map(item => <button className="folder-thread" onClick={() => navigate('records', { thread: item.id })} key={item.id}>
          <MessageSquare size={16} /><span>{item.title}</span><small>{formatDate(item.updated_at)}</small><ChevronRight size={15} /></button>)}
      </details>)}
    </section>)}
  </>;
}
function Reports({ day, demo, navigate }: { day: string; demo: boolean; navigate: Destination }) {
  const data = useData<{ dates: string[]; report: Digest | null }>('owner/reports' + (day ? '?day=' + encodeURIComponent(day) : ''));
  const submit = useSave();
  const report = data.value?.report;
  return <>
    <div className="admin-lede"><h1>Daily reports</h1><p>Previous-day conversation activity, with links to the original threads.</p></div>
    {demo && <button className="outline" disabled={submit.busy} onClick={() => submit.save(async () => {
      await api('owner/reports', { day: dayKey(new Date(), -1) }); data.reload();
    })}><CalendarDays size={16} /> Generate yesterday’s preview report</button>}
    <ErrorLine text={submit.error} /><Load error={data.error} loading={!data.value} />
    {data.value?.dates.length ? <label className="report-date">Report date<select value={report?.day_key ?? day} onChange={e => navigate('reports', { day: e.target.value })}>
      {data.value.dates.map(date => <option value={date} key={date}>{date}</option>)}</select></label> : null}
    {data.value && !report && <p className="empty">No report for this date. Reports are produced on days with conversation activity.</p>}
    {report && <>
      <div className="stats-grid"><Stat label="Active users" value={report.stats.active} /><Stat label="Questions" value={report.stats.questions} />
        <Stat label={report.stats.reservedTokens === undefined ? 'Tokens incl. reservations' : 'Tokens'} value={number(report.stats.tokens)}
          detail={report.stats.reservedTokens ? number(report.stats.reservedTokens) + ' reserved separately' : undefined} />
        <Stat label="Estimated cost" value={money(report.stats.micro)} /></div>
      {[...Map.groupBy(report.entries, item => item.owner_id).values()].map(entries => <section className="panel report-user" key={entries[0].owner_id}>
        <h2>{entries[0].name}</h2><p className="muted">{categoryNames[entries[0].category]}</p>
        {entries.map(item => <div className="report-entry" key={item.id}><strong>{item.title}</strong><p>{item.summary}</p>
          <small>{item.generated ? 'AI summary' : 'Question excerpt'}</small><button className="quiet" onClick={() => navigate('records', { thread: item.id })}>Open conversation <ArrowRight size={15} /></button></div>)}
      </section>)}
    </>}
  </>;
}
function BudgetPage({ demo }: { demo: boolean }) {
  const data = useData<Budget & { tokens: { input: number; output: number; reserved: number } | null }>('owner/budget');
  const submit = useSave();
  const service = useSave();
  function reconcile(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    void submit.save(async () => {
      const iso = (key: string) => new Date(String(values.get(key)) + ':00Z').toISOString();
      await api('owner/budget', { starts: iso('start'), ends: iso('end'), amount: Number(values.get('amount')),
        remaining: Number(values.get('remaining')), currency: 'HKD', confirmed: values.get('confirm') === 'on' });
      data.reload();
    });
  }
  return <>
    <div className="admin-lede"><h1>Usage &amp; budget</h1><p>{demo ? 'This preview simulates usage and credit. To see your actual balance, open ' :
      'Chat, search and summaries share a monetary grant. See your official balance in '}
      <a href="https://platform.openai.com/settings/organization/billing/credit-grants" target="_blank" rel="noreferrer">OpenAI Credit Grants</a>.</p></div>
    <Load error={data.error} loading={!data.value} />
    {data.value && <>
      <BudgetSummary value={data.value} demo={demo} />
      <section className="panel editor">
        <h2>Ask Me model access</h2>
        <p className="muted">Pausing stops new model calls on this site. People can still read their conversations.</p>
        <button className="secondary" disabled={service.busy} onClick={() => void service.save(async () => {
          await api('owner/budget/service', { paused: !data.value!.pausedByOwner });
          data.reload();
        })}>{data.value.pausedByOwner ? 'Resume Ask Me' : 'Pause Ask Me'}</button>
        <ErrorLine text={service.error} />
      </section>
      {data.value.tokens && <div className="panel"><strong>{number(data.value.tokens.input + data.value.tokens.output)} {demo ? 'simulated' : 'reported'} tokens this grant period</strong>
        <small className="usage-breakdown">{number(data.value.tokens.input)} input · {number(data.value.tokens.output)} output
          {data.value.tokens.reserved > 0 && ' · ' + number(data.value.tokens.reserved) + ' reserved separately'}</small></div>}
      <div className="stats-grid mini">
        <Stat label="Estimated spent" value={money(data.value.billedMicro)} /><Stat label="In progress" value={money(data.value.heldMicro)} />
        <Stat label="Grant expiry" value={data.value.grant ? formatDate(data.value.grant.ends_at) : '—'} />
      </div>
      <form className="panel editor" onSubmit={reconcile}>
        <h2>{data.value.grant ? 'Reconcile current grant' : 'Record verified grant'}</h2>
        <p className="muted">Use the dates shown in <a href="https://platform.openai.com/settings/organization/billing/credit-grants" target="_blank" rel="noreferrer">OpenAI Credit Grants</a>. Convert the grant and balance at HK$7.80 per US$1. Alerts are sent at 20%, 10% and the 5% stop.</p>
        {data.value.grant && <p className="muted">Last reconciliation {formatDate(data.value.grant.reconciled_at, true)} HKT</p>}
        <div className="field-grid">
          <label>Grant start (UTC)<input type="datetime-local" name="start" required readOnly={Boolean(data.value.grant)} defaultValue={data.value.grant ? dateUTC(data.value.grant.starts_at) : ''} /></label>
          <label>Expiry (UTC)<input type="datetime-local" name="end" required readOnly={Boolean(data.value.grant)} defaultValue={data.value.grant ? dateUTC(data.value.grant.ends_at) : ''} /></label>
          <label>Confirmed grant amount (HK$)<input type="number" min="0.0000078" max={hongKongDollars(500_000_000)} step="any" name="amount" readOnly={Boolean(data.value.grant)} required defaultValue={data.value.grant ? hongKongDollars(Number(data.value.grant.grant_micro)) : ''} /></label>
          <label>Confirmed remaining grant (HK$)<input type="number" min="0" max={hongKongDollars(500_000_000)} step="0.0000001" name="remaining" required /></label>
        </div>
        <label className="check"><input type="checkbox" required name="confirm" /> I verified this is an active subscription grant and the API organization can use only grant credit.</label>
        <ErrorLine text={submit.error} />{submit.saved && <Notice>Grant updated.</Notice>}
        <button className="primary" disabled={submit.busy}>Save verified balance</button>
      </form>
    </>}
  </>;
}
function Models() {
  const data = useData<Model[]>('owner/models');
  const submit = useSave();
  const [tier, select] = useState<Tier>('quick');
  const current = data.value?.find(item => item.tier === tier);
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const v = new FormData(e.currentTarget);
    void submit.save(async () => {
      await api('owner/models/' + tier, {
        model_id: v.get('model'), effort: v.get('effort'), input_rate: microUsdFromHkd(Number(v.get('input')), Math.ceil),
        output_rate: microUsdFromHkd(Number(v.get('output')), Math.ceil), input_ceiling: Number(v.get('input_ceiling')),
        output_ceiling: Number(v.get('output_ceiling')),
      });
      data.reload();
    });
  }
  return <>
    <div className="admin-lede"><h1>Model settings</h1><p>Set the model and reasoning effort for each tier. Enter rates at HK$7.80 per US$1.</p></div>
    <Load error={data.error} loading={!data.value} />
    <div className="tab-row">{tiers.map(t => <button className={'chip ' + (tier === t ? 'active' : '')} key={t} onClick={() => select(t)}>{tierNames[t]}</button>)}</div>
    {current && <form className="panel editor" key={tier} onSubmit={save}>
      <div className="field-grid">
        <label>Model ID<input name="model" required defaultValue={current.model_id} /></label>
        <label>Reasoning effort<select name="effort" defaultValue={current.effort}>{['off','low','medium','high','xhigh','max'].map(value => <option key={value}>{value}</option>)}</select></label>
        <label>Input rate (HK$ per million tokens)<input type="number" name="input" min={hongKongDollars(100_000)} step="0.0000001" required defaultValue={hongKongDollars(current.input_rate)} /></label>
        <label>Output rate (HK$ per million tokens)<input type="number" name="output" min={hongKongDollars(100_000)} step="0.0000001" required defaultValue={hongKongDollars(current.output_rate)} /></label>
        <label>Maximum input tokens<input type="number" name="input_ceiling" min="2000" max="100000" defaultValue={current.input_ceiling} /></label>
        <label>Maximum output tokens<input type="number" name="output_ceiling" min="512" max="32000" defaultValue={current.output_ceiling} /></label>
      </div>
      <p className="muted">Verify the model and its current standard rates before switching a live tier.</p>
      <ErrorLine text={submit.error} />{submit.saved && <Notice>Model settings saved.</Notice>}
      <button className="primary" disabled={submit.busy}>Save model</button>
    </form>}
  </>;
}
function Domains() {
  const data = useData<{ domain: string; institution: string }[]>('owner/domains');
  const submit = useSave();
  return <>
    <div className="admin-lede"><h1>School domains</h1><p>Add the exact domain used by an institution’s official email. Applicants still verify mailbox access and wait for approval.</p></div>
    <form className="panel editor" onSubmit={e => {
      e.preventDefault(); const v = new FormData(e.currentTarget);
      void submit.save(async () => { await api('owner/domains', { domain: v.get('domain'), institution: v.get('institution') }); data.reload(); });
    }}>
      <div className="field-grid"><label>Official email domain<input name="domain" placeholder="university.edu" required /></label>
        <label>Institution<input name="institution" required maxLength={120} /></label></div>
      <ErrorLine text={submit.error} />{submit.saved && <Notice>Domain saved.</Notice>}
      <button className="primary" disabled={submit.busy}>Save domain</button>
    </form>
    <Load error={data.error} loading={!data.value} />
    <div className="domain-list">{data.value?.map(item => <div className="record-row" key={item.domain}><Globe2 size={15} /><strong>{item.domain}</strong><span className="muted">{item.institution}</span></div>)}</div>
  </>;
}
function KnowledgeBase() {
  const data = useData<{ id: string; title: string; url: string; note: string; enabled: boolean; indexed: boolean }[]>('owner/library');
  const submit = useSave();
  return <>
    <div className="admin-lede"><h1>Knowledge base</h1><p>Choose which approved public sources the assistant can retrieve.</p></div>
    <Load loading={!data.value} error={data.error} /><ErrorLine text={submit.error} />
    <div className="data-list">{data.value?.map(source => <div className="record-row" key={source.id}>
      <div className="record-text"><strong><a href={source.url} target="_blank" rel="noreferrer">{source.title}</a></strong>
        <small>{source.note}</small></div>
      <span className="pill">{source.indexed ? 'Full text' : 'Public record'}</span>
      <label className="check"><input type="checkbox" aria-label={'Enable ' + source.title} checked={source.enabled} disabled={submit.busy}
        onChange={e => {
          const enabled = e.target.checked;
          void submit.save(async () => { await api('owner/library/' + source.id, { enabled }); data.reload(); });
        }} /> Enabled</label>
    </div>)}</div>
  </>;
}
export function AdminView({ view, navigate, demo, thread, day }: {
  view: string; navigate: Destination; demo: boolean; thread: string; day: string;
}) {
  return <div className="admin-layout">
    <aside className="admin-sidebar"><span className="eyebrow"><ShieldCheck size={16} /> Administration</span>
      <nav aria-label="Administration">
        {nav.map(([key, label, Icon]) => <button key={key} onClick={() => navigate(key)} className={view === key ? 'selected' : ''} aria-current={view === key ? 'page' : undefined}>
          <Icon size={17} /> <span>{label}</span></button>)}
        {demo && <button onClick={() => navigate('inbox')}><Mail size={17} /> <span>Preview mailbox</span></button>}
      </nav>
    </aside>
    <main className="admin-main" aria-label={names[view]}>
      {view === 'overview' && <Overview navigate={navigate} demo={demo} />}
      {view === 'requests' && <Requests />}
      {view === 'users' && <UserList />}
      {view === 'records' && <ConversationIndex id={thread} navigate={navigate} />}
      {view === 'reports' && <Reports day={day} demo={demo} navigate={navigate} />}
      {view === 'budget' && <BudgetPage demo={demo} />}
      {view === 'models' && <Models />}
      {view === 'library' && <KnowledgeBase />}
      {view === 'domains' && <Domains />}
    </main>
  </div>;
}
