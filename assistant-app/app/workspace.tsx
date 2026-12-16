'use client';

import { FlaskConical, LockKeyhole, LogOut } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AdminView } from './admin-view';
import { AuthView, DemoInbox, AccessShell } from './auth-view';
import { ChatView } from './chat-view';
import { api, messageOf, type Destination, type Session } from './client';
import { Brand, ErrorLine, Pending } from './common';
import { adminViews, type Portal } from '../lib/shared';

type Navigation = { view: string; thread: string; day: string };
function currentLocation(): Navigation {
  const query = new URLSearchParams(window.location.search);
  return { view: query.get('view') ?? '', thread: query.get('thread') ?? '', day: query.get('day') ?? '' };
}
export function Workspace({ portal }: { portal: Portal }) {
  const admin = portal === 'admin';
  const base = admin ? '/admin' : '/';
  const [nav, setNav] = useState<Navigation>({ view: '', thread: '', day: '' });
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState('');
  const navigate: Destination = useCallback((view, extras = {}) => {
    const query = new URLSearchParams({ view, ...extras });
    window.history.pushState(null, '', base + '?' + query);
    setNav(currentLocation());
  }, [base]);
  const refresh = useCallback(async () => {
    const current = await api<Session>(admin ? 'owner/session' : 'session');
    setSession(current);
    setError('');
  }, [admin]);
  useEffect(() => {
    const update = () => setNav(currentLocation());
    update();
    void refresh().catch(error => setError(messageOf(error)));
    window.addEventListener('popstate', update);
    return () => window.removeEventListener('popstate', update);
  }, [refresh]);
  if (!session) return <AccessShell demo={false}>{error ? <ErrorLine text={error} /> : <Pending />}</AccessShell>;
  const showForm = ['signin', 'forgot', 'setup', 'reset'].includes(nav.view) || (!admin && nav.view === 'request');
  if (session.status !== 'active' || !session.user || showForm) {
    return <AuthView key={nav.view} current={session} view={nav.view} admin={admin} navigate={navigate} refresh={refresh} />;
  }
  const user = session.user;
  async function signOut() {
    try {
      await api(admin ? 'owner/logout' : 'logout', {});
      setSession(current => current && { ...current, status: 'guest', user: undefined });
      setError('');
      navigate('signin');
    } catch (error) { setError(messageOf(error)); }
  }
  const inbox = admin && user.owner && session.demo && nav.view === 'inbox';
  const view = admin && !(adminViews as readonly string[]).includes(nav.view) ? 'users' : nav.view;
  return <div className="workspace">
    <header className="workspace-header"><button className="brand-home" onClick={() => navigate(admin ? 'users' : 'chat')} aria-label={admin ? 'User management' : 'Ask Me chat'}><Brand /></button>
      <div className="workspace-actions">
        {session.demo && <span className="demo-pip"><FlaskConical size={14} /> Local preview</span>}
        {admin ? <a href="/" className="quiet">My chat</a>
          : user.canOpenAdmin && <a href="/admin?view=signin" className="quiet"><LockKeyhole size={14} /> Administrator sign in</a>}
        <span className="signed-in-account" title={user.email}><strong>{admin ? 'Administrator' : user.name}</strong><small>{user.email}</small></span>
        <button className="quiet sign-out" onClick={signOut}><LogOut size={16} /> Sign out</button>
      </div>
    </header>
    <ErrorLine text={error} />
    {inbox ? <main className="inbox-wrap"><DemoInbox navigate={navigate} /></main>
      : admin && user.owner ? <AdminView view={view} thread={nav.thread} day={nav.day} navigate={navigate} demo={session.demo} />
      : <ChatView user={user} id={view === 'chat' ? nav.thread : ''} navigate={navigate} demo={session.demo} />}
  </div>;
}
