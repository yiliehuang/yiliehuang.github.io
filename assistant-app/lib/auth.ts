import { randomInt, randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createClient, type User } from '@supabase/supabase-js';
import { env, liveIsConfigured } from './env';
import { audit, runDb, type Db } from './db';
import { demoPassword, equal, hmac, opaque, sha } from './crypto';
import { Fault, json, publicUrl } from './http';
import { queueMail } from './mail';
import type { Category, Policy, Portal, Profile } from './shared';
import seedDomains from '../data/domains.json';

type Application = {
  id: string; email: string; name: string; institution: string; state: string; submitted_at: Date | string;
  code_hash: string | null; code_expires: Date | string | null; code_attempts: number;
};
function sessionCookie(portal: Portal) {
  return (env.demo ? 'askme_demo_' : '__Host-askme-') + portal;
}
export function designatedOwner(profile: Profile) {
  return Boolean(env.ownerAuth && profile.auth_id === env.ownerAuth && profile.email === env.ownerEmail);
}

// Use the owner's allowance without ever granting an admin session to a member.
export function allowanceCategory(profile: Profile) {
  return profile.category === 'collaborator' && designatedOwner(profile) ? 'owner' : profile.category;
}
export function canExportWord(profile: Profile) {
  return profile.category === 'collaborator' || designatedOwner(profile);
}

function authClient(admin = false) {
  if (!liveIsConfigured()) throw new Fault(503, 'Access is not open yet.');
  return createClient(env.supabaseUrl, admin ? env.supabaseSecret : env.supabasePublic,
    { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: (input, options) => fetch(input, { ...options, signal: AbortSignal.timeout(7000) }) } });
}
function sessionHash(request: Request, portal: Portal) {
  const name = sessionCookie(portal);
  const value = request.headers.get('cookie')?.split(';').map(v => v.trim())
    .find(v => v.startsWith(name + '='))?.slice(name.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? sha(value) : null;
}
function sessionResponse(portal: Portal, value: string, seconds: number, data: unknown) {
  const response = json(data);
  const path = env.demo ? (portal === 'admin' ? '/api/assistant/owner' : '/api/assistant') : '/';
  response.headers.append('Set-Cookie', sessionCookie(portal) + '=' + value + '; Max-Age=' + seconds +
    '; Path=' + path + '; HttpOnly; SameSite=Lax' + (env.demo ? '' : '; Secure'));
  return response;
}
async function createSession(profile: Profile, portal: Portal, previous?: string) {
  const token = opaque();
  const seconds = portal === 'member' ? 7 * 86400 : 8 * 3600;
  await runDb(async db => {
    if (previous) await db.query('delete from academic.sessions where token_hash=$1 and portal=$2', [previous, portal]);
    const inserted = await db.query(`insert into academic.sessions (token_hash,profile_id,expires_at,portal)
      select $1,id,$3,$4 from academic.profiles where id=$2 and (state='active' or $4='admin') returning token_hash`,
      [sha(token), profile.id, new Date(Date.now() + seconds * 1000).toISOString(), portal]);
    if (!inserted.length) throw new Fault(403, 'This account is not active.');
  });
  return sessionResponse(portal, token, seconds, { status: 'ok' });
}
export async function session(request: Request, portal: Portal): Promise<Profile | undefined> {
  const hash = sessionHash(request, portal);
  if (!hash) return;
  const [actor] = await runDb(db => db.query<Profile>(`select p.*
    from academic.sessions s join academic.profiles p on p.id=s.profile_id
    where s.token_hash=$1 and s.portal=$2 and s.expires_at>now() and (p.state='active' or $2='admin')`, [hash, portal]));
  if (!actor) return;
  if (portal === 'admin') return designatedOwner(actor) ? { ...actor, category: 'owner' } : undefined;
  return actor.category === 'owner' ? undefined : actor;
}
export async function activeProfile(request: Request, owner = false): Promise<Profile> {
  const actor = await session(request, owner ? 'admin' : 'member');
  if (!actor) throw new Fault(401, 'Please sign in.');
  if (owner && actor.category !== 'owner') throw new Fault(403, 'Owner access is required.');
  return actor;
}
export async function throttle(scope: string, count: number, minutes: number) {
  const bucket = String(Math.floor(Date.now() / (minutes * 60_000))) + ':' + minutes;
  const [row] = await runDb(db => db.query<{ hits: number }>(`insert into academic.rate_events (scope,bucket,hits)
    values ($1,$2,1) on conflict (scope,bucket) do update set hits=academic.rate_events.hits+1 returning hits`, [hmac(scope), bucket]));
  if (row.hits > count) throw new Fault(429, 'Too many attempts. Please wait and try again.');
}
async function registerOwnerProfile(db: Db, user: User) {
  if (user.id !== env.ownerAuth || !user.email_confirmed_at || user.email?.toLowerCase() !== env.ownerEmail) return false;
  await db.query(`insert into academic.profiles (auth_id,email,name,category,state)
    values ($1,$2,'Yilie Huang','collaborator','active') on conflict (email) do update set category='collaborator'
    where academic.profiles.category='owner' and academic.profiles.auth_id=excluded.auth_id`, [user.id, env.ownerEmail]);
  return true;
}
export async function login(request: Request, email: string, password: string, portal: Portal) {
  await throttle('sign-in:' + email, 10, 15);
  await throttle('sign-in-total', 240, 15);
  let user: User | undefined;
  let provider: ReturnType<typeof authClient> | undefined;
  if (!env.demo) {
    provider = authClient();
    const result = await provider.auth.signInWithPassword({ email, password });
    if (result.error || !result.data.session || !result.data.user?.email_confirmed_at) throw new Fault(401, 'Email or password is incorrect.');
    user = result.data.user;
  }

  const profile = await runDb(async db => {
    if (user) await registerOwnerProfile(db, user);
    const [known] = await db.query<Profile & { password_hash?: string }>(`select p.*,d.password_hash from academic.profiles p
      left join academic.demo_credentials d on d.profile_id=p.id where p.email=$1 and (p.state='active' or $2='admin')`, [email, portal]);
    if (!known) return;
    if (portal === 'admin' && !designatedOwner(known)) return;
    if (known.category === 'owner') return;
    if (env.demo) return known.password_hash && equal(known.password_hash, demoPassword(password)) ? known : undefined;
    if (known.auth_id !== user?.id) return;
    return known;
  });
  await provider?.auth.signOut({ scope: 'local' }).catch(() => {});
  if (!profile) throw new Fault(401, 'Email or password is incorrect.');
  return createSession(profile, portal, sessionHash(request, portal) ?? undefined);
}
export async function logout(request: Request, portal: Portal) {
  const hash = sessionHash(request, portal);
  if (hash) await runDb(db => db.query('delete from academic.sessions where token_hash=$1 and portal=$2', [hash, portal]));
  return sessionResponse(portal, '', 0, { ok: true });
}
async function schoolFor(domain: string) {
  if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(domain) || domain.length > 253) return;
  const [existing] = await runDb(db => db.query<{ institution: string }>('select institution from academic.domains where domain=$1', [domain]));
  if (existing) return existing;
  // Lingnan applications use ln.edu.hk. Only the owner can explicitly add its other domain.
  if (domain === 'ln.hk') return;
  let institution = (seedDomains as Record<string, string>)[domain];
  if (!institution && !env.demo && !/(?:^|\.)(?:gmail\.com|outlook\.com|hotmail\.com|yahoo\.com|icloud\.com|proton\.me|qq\.com|163\.com)$/.test(domain)) {
    await throttle('school-directory', 100, 60);
    const url = new URL('https://api.ror.org/v2/organizations');
    url.searchParams.set('query.advanced', 'domains:"' + domain + '"');
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3500), cache: 'no-store' });
      if (!response.ok) return;
      const result = await response.json() as {
        items: { status: string; types: string[]; domains: string[]; names: { value: string; types: string[] }[] }[];
      };
      const matches = result.items.filter(i => i.status === 'active' && i.types.includes('education') && i.domains.includes(domain));
      if (matches.length !== 1) return;
      institution = matches[0].names.find(n => n.types.includes('ror_display'))?.value ?? '';
    } catch { return; }
  }
  if (!institution) return;
  await runDb(db => db.query('insert into academic.domains values ($1,$2) on conflict do nothing', [domain, institution.slice(0, 120)]));
  return { institution: institution.slice(0, 120) };
}
export async function startApplication(email: string, name: string) {
  const domain = email.split('@').at(-1);
  if (email === env.ownerEmail) throw new Fault(400, 'Use a recognized university email address.');
  const school = await schoolFor(domain ?? '');
  if (!school) throw new Fault(400, 'Use a recognized university email address.');
  await throttle('apply-total', 60, 60);
  await throttle('apply:' + email, 4, 60);
  await runDb(async db => {
    const [before] = await db.query<Application>('select * from academic.applications where email=$1 for update', [email]);
    if (before?.state !== undefined && before.state !== 'verifying') return;
    if (before && Date.now() - new Date(before.submitted_at).getTime() < 60_000) return;
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expires = new Date(Date.now() + 10 * 60_000);
    const [change] = await db.query<{ id: string }>(`insert into academic.applications
      (email,name,institution,state,code_hash,code_expires)
      values ($1,$2,$3,'verifying',$4,$5)
      on conflict (email) do update set name=excluded.name,code_hash=excluded.code_hash,
        code_expires=excluded.code_expires,code_attempts=0,submitted_at=now()
      where academic.applications.state='verifying' and academic.applications.submitted_at < now()-interval '1 minute'
      returning id`, [email, name, school.institution, hmac(email + ':' + code), expires.toISOString()]);
    if (change) await queueMail(db, 'otp-' + change.id + '-' + expires.getTime(), email, 'Verify your academic email',
      ['Your one-time verification code is ' + code + '.', 'The code expires in 10 minutes. Enter it on the access request page.'], expires);
  });
}
export async function verifyApplication(email: string, code: string) {
  await throttle('verify:' + email, 10, 15);
  const verified = await runDb(async db => {
    const [item] = await db.query<Application>(`select a.* from academic.applications a
      join academic.domains d on d.domain=split_part(a.email,'@',2)
      where a.email=$1 for update of a`, [email]);
    if (!item || item.state !== 'verifying' || !item.code_expires || !item.code_hash ||
      item.code_attempts >= 5 || new Date(item.code_expires).getTime() < Date.now()) return false;
    if (!equal(item.code_hash, hmac(email + ':' + code))) {
      await db.query('update academic.applications set code_attempts=code_attempts+1 where id=$1', [item.id]);
      return false;
    }
    await db.query("update academic.applications set state='pending',code_hash=null,code_expires=null,verified_at=now() where id=$1", [item.id]);
    await queueMail(db, 'review-' + item.id, env.ownerEmail, 'New access request · Ask Me',
      ['A visitor verified a university email and requested access.', publicUrl('/admin?view=requests')]);
    return true;
  });
  if (!verified) throw new Fault(400, 'The code is incorrect, expired or already used.');
}

async function emailLink(db: Db, profile: Profile, purpose: 'setup' | 'reset', portal: Portal = 'member') {
  const expires = new Date(Date.now() + (purpose === 'setup' ? 48 * 3600_000 : 30 * 60_000));
  const token = opaque();
  const hash = sha(token);
  await db.query('delete from academic.email_tokens where profile_id=$1 and purpose=$2', [profile.id, purpose]);
  await db.query('insert into academic.email_tokens (token_hash,profile_id,purpose,expires_at) values ($1,$2,$3,$4)',
    [hash, profile.id, purpose, expires.toISOString()]);
  const link = publicUrl((portal === 'admin' ? '/admin' : '/') + '?view=' + purpose + '#key=' + token);
  await queueMail(db, purpose + '-' + hash, profile.email,
    purpose === 'setup' ? 'Your Ask Me access is ready' : 'Reset your Ask Me password',
    [purpose === 'setup' ? 'Your access request has been approved. Set a password using this one-time link.' : 'Choose a new password using this one-time link.',
      link,
      purpose === 'setup' ? 'The link expires in two days.' : 'The link expires in 30 minutes.'], expires);
  if (env.demoPersistent && purpose === 'reset' && designatedOwner(profile)) {
    // Deliver the owner's simulated email outside the password-protected preview mailbox.
    const path = resolve('.local/owner-password-reset.md');
    const temporary = path + '.' + randomUUID();
    await writeFile(temporary, '[Reset your Ask Me password](' + link + ')\n\nValid until ' + expires.toISOString() + '.\n',
      { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  }
}
export async function decideApplication(admin: Profile, id: string, choice: { category: Category; policy: Partial<Policy> } | null) {
  return runDb(async db => {
    const [item] = await db.query<Application>("select * from academic.applications where state='pending' and id=$1 for update", [id]);
    if (!item) throw new Fault(404, 'This request is no longer pending.');
    if (choice) {
      const [school] = await db.query('select domain from academic.domains where domain=$1', [item.email.split('@')[1]]);
      if (!school) throw new Fault(400, 'This university email domain is no longer accepted.');
      const [profile] = await db.query<Profile>(`insert into academic.profiles (email,name,category,state,policy)
        values ($1,$2,$3,'invited',$4) returning *`, [item.email, item.name, choice.category, JSON.stringify(choice.policy)]);
      await emailLink(db, profile, 'setup');
    }
    await db.query('update academic.applications set state=$2,decided_at=now() where id=$1', [id, choice ? 'approved' : 'rejected']);
    await audit(db, admin.id, choice ? 'application.approve' : 'application.reject', id);
  });
}
export async function requestReset(email: string, portal: Portal = 'member') {
  await throttle('reset-all', 60, 60);
  await throttle('reset:' + email, 4, 60);
  await runDb(async db => {
    if (portal === 'admin' && email !== env.ownerEmail) return;
    if (!env.demo && email === env.ownerEmail) {
      const { data, error } = await authClient(true).auth.admin.getUserById(env.ownerAuth);
      if (error) throw new Fault(503, 'Password recovery is temporarily unavailable.');
      if (!data.user || !(await registerOwnerProfile(db, data.user))) return;
    }
    const [profile] = await db.query<Profile>('select * from academic.profiles where email=$1 for update', [email]);
    if (!profile || (portal === 'admin' && !designatedOwner(profile))) return;
    if (profile.state === 'active' || designatedOwner(profile)) await emailLink(db, profile, 'reset', portal);
    else if (profile.state === 'invited') await emailLink(db, profile, 'setup');
  });
}
export async function setPassword(purpose: string, token: string, password: string) {
  await throttle('set-password', 60, 60);
  return runDb(async db => {
    const [profile] = await db.query<Profile>(`select p.* from academic.email_tokens t join academic.profiles p on p.id=t.profile_id
      where t.token_hash=$1 and t.purpose=$2 and t.expires_at>now() for update of p,t`, [sha(token), purpose]);
    if (!profile || (purpose === 'setup' ? profile.state !== 'invited' : profile.state !== 'active' && !designatedOwner(profile))) {
      throw new Fault(400, 'This link is invalid or expired.');
    }
    let subject = profile.auth_id;
    if (env.demo) {
      await db.query(`insert into academic.demo_credentials values ($1,$2)
        on conflict (profile_id) do update set password_hash=excluded.password_hash`, [profile.id, demoPassword(password)]);
    } else {
      const admin = authClient(true).auth.admin;
      if (purpose === 'setup') {
        const result = await admin.createUser({
          id: profile.id, email: profile.email, password, email_confirm: true,
          app_metadata: { academic_profile: profile.id },
        });
        if (result.data.user) subject = result.data.user.id;
        else {
          const existing = await admin.getUserById(profile.id);
          if (existing.data.user?.email !== profile.email ||
            existing.data.user?.app_metadata.academic_profile !== profile.id) throw new Fault(503, 'Account setup is unavailable.');
          subject = profile.id;
          if ((await admin.updateUserById(subject, { password })).error) throw new Fault(503, 'Could not set password.');
        }
      } else if (!subject || (await admin.updateUserById(subject, { password })).error) {
        throw new Fault(503, 'Could not set password.');
      }
    }
    if (purpose === 'setup') await db.query("update academic.profiles set auth_id=$2,state='active' where id=$1", [profile.id, subject]);
    await db.query('delete from academic.email_tokens where profile_id=$1', [profile.id]);
    await db.query('delete from academic.sessions where profile_id=$1', [profile.id]);
  });
}
