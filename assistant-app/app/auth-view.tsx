'use client';
import { ArrowRight, ArrowUpRight, ChevronLeft, FlaskConical, LockKeyhole } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, formatDate, messageOf, type Destination, type Session, useData } from './client';
import { Brand, ErrorLine, Notice, Pending } from './common';

type AuthProps = { current: Session; view: string; admin: boolean; navigate: Destination; refresh: () => Promise<void> };
export function AccessShell({ children, demo }: { children: ReactNode; demo: boolean }) {
  return <div className="access-shell">
    <header className="access-header"><Brand /><a href={demo ? 'http://127.0.0.1:4000/' : 'https://yiliehuang.github.io/'} rel="noreferrer" className="text-link">Personal website <ArrowUpRight size={15} /></a></header>
    <div className="access-frame">
      <main className="access-main">{children}</main>
      <div className="access-art" aria-hidden="true" />
    </div>
    {demo && <footer className="access-footer"><FlaskConical size={14} /> Local preview · simulated replies and email</footer>}
  </div>;
}
type DemoMail = { id: string; recipient: string; subject: string; paragraphs: string[]; created_at: string };
export function DemoInbox({ navigate }: { navigate: Destination }) {
  const remote = useData<DemoMail[]>('owner/demo-mail');
  return <section className="inbox-page">
    <div className="row-between"><button className="quiet" onClick={() => navigate('overview')}><ChevronLeft size={17} /> Overview</button>
      <button className="quiet" onClick={remote.reload}>Refresh</button></div>
    <h1>Preview mailbox</h1><p className="muted">Verification codes and notifications are captured here for local testing.</p>
    <ErrorLine text={remote.error} />
    {!remote.value && !remote.error && <Pending />}
    {remote.value?.length === 0 && <p className="empty">No preview email yet.</p>}
    {remote.value?.map(item => <article className="mail-item" key={item.id}>
      <div className="row-between"><strong>{item.subject}</strong><small>{formatDate(item.created_at, true)}</small></div>
      <span className="muted">{item.recipient}</span>
      {item.paragraphs.map((p, i) => /^http:\/\/127\.0\.0\.1:\d+\//.test(p)
        ? <p key={i}><a href={p}>{p.includes('#key=') ? 'Open one-time link' : 'Open dashboard'}</a></p> : <p key={i}>{p}</p>)}
    </article>)}
  </section>;
}
export function AuthView({ current, view, admin, navigate, refresh }: AuthProps) {
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [email, setEmail] = useState('');
  const [key, setKey] = useState('');
  useEffect(() => {
    const token = new URLSearchParams(window.location.hash.slice(1)).get('key');
    if (token) {
      setKey(token);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, [view]);
  useEffect(() => { setError(''); setSent(false); }, [view]);
  async function submit(event: FormEvent<HTMLFormElement>, action: (data: FormData) => Promise<void>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError('');
    setBusy(true);
    try { await action(data); }
    catch (error) { setError(messageOf(error)); }
    finally { setBusy(false); }
  }
  const back = <button className="quiet back-button" type="button" onClick={() => navigate('signin')}><ChevronLeft size={17} /> Sign in</button>;
  const button = (title: string) => <button className="primary full" disabled={busy} type="submit">{busy ? 'Please wait…' : title}<ArrowRight size={17} /></button>;

  if (current.status === 'closed') return <AccessShell demo={false}><div className="auth-card">
    <LockKeyhole size={24} /><h1>Access is not open yet</h1><p>Access requests will open when the assistant is available.</p>
  </div></AccessShell>;
  if (current.emailAvailable === false && (view === 'forgot' || (view === 'request' && !admin))) {
    return <AccessShell demo={current.demo}><div className="auth-card">
      {back}<h1>{view === 'forgot' ? 'Reset your password' : 'Request access'}</h1>
      <p className="muted">{view === 'forgot' ? 'Password reset emails are temporarily unavailable. Please check back soon.'
        : 'University email verification is temporarily unavailable. Please check back soon.'}</p>
    </div></AccessShell>;
  }
  if (view === 'request' && !admin) return <AccessShell demo={current.demo}><div className="auth-card">
    {back}<h1>{verifying ? 'Check your email' : 'Request access'}</h1>
    <p className="muted">{verifying ? 'Enter the verification code sent to your university email.' : 'Verify your university email. Once your request is approved, you’ll receive a link to set your password.'}</p>
    <ErrorLine text={error} />
    {sent ? <Notice>Your email is verified. Your request is waiting for review.</Notice>
      : verifying ? <form onSubmit={e => submit(e, async form => {
        await api('apply/confirm', { email, code: form.get('code') }); setSent(true);
      })}><label>Verification code<input name="code" required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" /></label>{button('Verify email')}</form>
      : <form onSubmit={e => submit(e, async form => {
        const address = String(form.get('email')); await api('apply', { name: form.get('name'), email: address });
        setEmail(address); setVerifying(true);
      })}>
        <label>Name<input name="name" required autoComplete="name" maxLength={80} /></label>
        <label>University email<input name="email" required type="email" autoComplete="email" placeholder="you@university.edu" /></label>
        {button('Send verification code')}
      </form>}
  </div></AccessShell>;

  if (['forgot', 'setup', 'reset'].includes(view)) return <AccessShell demo={current.demo}><div className="auth-card">
    {back}<h1>{view === 'forgot' ? 'Reset your password' : 'Choose a password'}</h1>
    <p className="muted">{view === 'forgot' ? 'Enter the university email associated with your account.' : 'Use at least 12 characters.'}</p>
    <ErrorLine text={error} />
    {sent ? <Notice>{view !== 'forgot' ? 'Your password is set. You can now sign in.'
      : current.demo && admin && !current.disposable
        ? <>For a matching owner account, open the reset link in <code>assistant-app/.local/owner-password-reset.md</code> on this computer.</>
        : current.demo ? 'For an approved account, the reset link is in the preview mailbox.'
        : 'If this address has an eligible account, check your email for a reset link.'}</Notice>
      : view === 'forgot' ? <form onSubmit={e => submit(e, async form => {
        await api('forgot', { email: form.get('email'), portal: admin ? 'admin' : 'member' }); setSent(true);
      })}><label>Email address<input name="email" type="email" autoComplete="email" required /></label>{button('Send reset link')}</form>
      : <form onSubmit={e => submit(e, async form => {
        if (!key) throw Error('Open the one-time link from your email again.');
        await api(view, { token: key, password: form.get('password') }); setKey(''); setSent(true); await refresh();
      })}><label>New password<input name="password" type="password" minLength={12} autoComplete="new-password" required /></label>{button('Save password')}</form>}
  </div></AccessShell>;

  return <AccessShell demo={current.demo}><div className="auth-card">
    <h1>{admin ? 'Administrator sign in' : 'Sign in'}</h1>
    <p className="muted">{admin ? 'Use your owner email and password to manage access.' : 'Sign in with your approved university email to open your chats.'}</p>
    <ErrorLine text={error} />
    <form onSubmit={e => submit(e, async form => {
      await api(admin ? 'owner/login' : 'login', { email: form.get('email'), password: form.get('password') });
      await refresh();
      if (view === 'signin' || !view) navigate(admin ? 'users' : 'chat');
    })}>
      <label>Email address<input name="email" type="email" required autoComplete="username" placeholder="you@university.edu" /></label>
      <label>Password<input name="password" type="password" required autoComplete="current-password" placeholder="Your password" /></label>
      <button type="button" className="quiet forgot" onClick={() => navigate('forgot')}>Forgot password?</button>
      {button('Sign in')}
    </form>
    {admin
      ? <a className="portal-link" href="/?view=signin"><ChevronLeft size={15} /> Back to chat sign in</a>
      : <><div className="request-line">New here? <button className="text-link" onClick={() => { setVerifying(false); navigate('request'); }}>Request access <ArrowRight size={14} /></button></div>
        <details className="history-info"><summary>Chat history</summary>
          <p>Your chats are saved for up to a year. Yilie Huang can read them and receives a summary on days with new messages.</p>
        </details>
        <a className="portal-link" href="/admin?view=signin"><LockKeyhole size={14} /> Administrator sign in</a></>}
  </div></AccessShell>;
}
