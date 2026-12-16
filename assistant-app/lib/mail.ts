import { env } from './env';
import { type Db, runDb } from './db';

export async function queueMail(db: Db, key: string, recipient: string, subject: string, paragraphs: string[], expires?: Date) {
  if (!recipient) return;
  await db.query(`insert into academic.outbox (dedupe,recipient,subject,paragraphs,expires_at)
    values ($1,$2,$3,$4,$5) on conflict (dedupe) do nothing`,
    [key, recipient, subject, JSON.stringify(paragraphs), expires?.toISOString() ?? null]);
}
const html = (value: string) => value.replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
type Mail = { id: string; recipient: string; subject: string; paragraphs: string[]; attempts: number };

export async function deliverMail(limit = 8) {
  if (env.demo || !env.mailEnabled || !env.mailKey || !env.mailFrom) return;
  const selected = await runDb(db => db.query<Mail>(`
    with pending as (
      select id from academic.outbox
      where sent_at is null and available_at <= now() and attempts < 3
        and (expires_at is null or expires_at > now())
      order by created_at limit $1 for update skip locked
    )
    update academic.outbox m set available_at=now()+interval '2 minutes',attempts=m.attempts+1
    from pending where m.id=pending.id returning m.id,m.recipient,m.subject,m.paragraphs,m.attempts
  `, [limit]));
  for (const item of selected) {
    const text = item.paragraphs.join('\n\n');
    const formatted = item.paragraphs.map(p => /^https?:\/\/[^\s]+$/.test(p)
      ? '<p><a href="' + html(p) + '">' + html(p) + '</a></p>'
      : '<p>' + html(p).replace(/\n/g, '<br>') + '</p>').join('');
    let sent = false;
    try {
      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST', signal: AbortSignal.timeout(7000),
        headers: { 'api-key': env.mailKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: { email: env.mailFrom, name: 'Ask Me' },
          messageVersions: [{ to: [{ email: item.recipient }] }],
          subject: item.subject, textContent: text, htmlContent: formatted,
          headers: { idempotencyKey: item.id },
        }),
      });
      if (response.ok) sent = true;
      else {
        const result = await response.json().catch(() => null);
        sent = result?.code === 'duplicate_parameter' && /idempoten/i.test(result?.message ?? '');
      }
    } catch {
      // Mail remains queued for a limited number of attempts with the same idempotency key.
    }
    if (sent) await runDb(db => db.query("update academic.outbox set sent_at=now(),paragraphs='[]' where id=$1", [item.id]));
  }
}
