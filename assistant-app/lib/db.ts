import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool, type QueryResultRow } from 'pg';
import domains from '../data/domains.json';
import preview from '../data/preview.json';
import { env } from './env';
import { demoPassword } from './crypto';
import { dayKey, type Profile } from './shared';

export interface Db {
  query<T extends QueryResultRow = QueryResultRow>(sql: string, args?: unknown[]): Promise<T[]>;
}
interface Driver {
  transaction<T>(work: (db: Db) => Promise<T>): Promise<T>;
}

const state = globalThis as typeof globalThis & { academicDb?: Promise<Driver> };

async function seedDemo(db: Db) {
  const examples = !env.demoPersistent;
  if (examples) await db.query("insert into academic.domains values ('demo.example','Demo University') on conflict do nothing");
  const today = new Date(dayKey() + 'T00:00:00+08:00').getTime();
  const yesterday = dayKey(new Date(), -1);
  const [prior] = examples ? await db.query<{ id: string }>(
    'insert into academic.grants (starts_at,ends_at,grant_micro) values ($1,$2,200000000) returning id',
    [new Date(today - 30 * 86400_000).toISOString(), new Date(today).toISOString()]) : [];
  await db.query('insert into academic.grants (starts_at,ends_at,grant_micro) values ($1,$2,200000000)',
    [new Date(today).toISOString(), new Date(today + 30 * 86400_000).toISOString()]);
  for (const person of preview.people) {
    const email = person.email ?? preview.ownerEmail;
    const isOwner = email === env.ownerEmail;
    if (!isOwner && !examples) continue;
    const [profile] = await db.query<Profile>(
      "insert into academic.profiles (auth_id,email,name,category,state) values ($1,$2,$3,$4,'active') returning *",
      [isOwner ? env.ownerAuth : null, email, person.name, person.category]);
    await db.query('insert into academic.demo_credentials values ($1,$2)',
      [profile.id, demoPassword(isOwner ? env.demoOwnerPassword : env.demoVisitorPassword)]);
    if (!prior) continue;
    const start = new Date(yesterday + 'T15:00:00+08:00').getTime();
    const time = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
    await db.query('insert into academic.conversations (id,owner_id,title,created_at,updated_at) values ($1,$2,$3,$4,$5)',
      [person.thread, profile.id, person.title, time(0), time(person.turns.length * 2 - 1)]);
    for (const [index, [question, reply]] of person.turns.entries()) {
      await db.query(`insert into academic.messages (conversation_id,owner_id,role,content,tier,created_at)
        values ($1,$2,'user',$3,$5,$6),($1,$2,'assistant',$4,$5,$7)`,
      [person.thread, profile.id, question, reply, person.tier, time(index * 2), time(index * 2 + 1)]);
      await db.query(`insert into academic.runs (id,grant_id,profile_id,conversation_id,purpose,tier,day_key,state,
        max_tokens,max_micro,input_tokens,output_tokens,charged_micro,created_at,settled_at)
        select gen_random_uuid(),$1,$2,$3,'chat',tier,$4,'settled',1300,ceiling((input_rate*0.001 + output_rate*0.0003)),
          1000,300,ceiling((input_rate*0.001 + output_rate*0.0003)),$6,$7 from academic.models where tier=$5`,
      [prior.id, profile.id, person.thread, yesterday, person.tier, time(index * 2), time(index * 2 + 1)]);
    }
  }
  if (examples) await db.query("insert into academic.applications (email,name,institution,state,verified_at) values ('casey@demo.example','Casey Morgan','Demo University','pending',now())");
}
export async function removePreviewExamples(db: Db) {
  if (!env.demoPersistent) return;
  // Earlier personal previews seeded this test domain along with the sample directory.
  const legacy = await db.query("delete from academic.domains where domain='demo.example' and institution='Demo University' returning domain");
  if (!legacy.length) return;
  const sampleEmails = [...preview.people.flatMap(person => person.email ? [person.email] : []), 'casey@demo.example'];
  const profiles = await db.query<{ id: string }>('select id from academic.profiles where email=any($1::text[])', [sampleEmails]);
  const sampleIds = profiles.map(p => p.id);
  const ownerExample = preview.people.find(person => !person.email)!;
  const affectedReports = await db.query<{ day: string }>(`select day_key::text as day from academic.reports
    where exists (select from jsonb_array_elements(entries) entry
      where entry->>'email'=any($1::text[]) or entry->>'id'=$2)`, [sampleEmails, ownerExample.thread]);
  const applications = await db.query<{ id: string }>('delete from academic.applications where email=any($1::text[]) returning id', [sampleEmails]);
  await db.query('delete from academic.outbox where recipient=any($1::text[]) or dedupe=any($2::text[])',
    [sampleEmails, applications.map(row => 'review-' + row.id)]);
  await db.query('delete from academic.runs where profile_id=any($1::uuid[])', [sampleIds]);
  await db.query('delete from academic.audit where actor=any($1::uuid[])', [sampleIds]);
  await db.query('delete from academic.profiles where id=any($1::uuid[])', [sampleIds]);

  // Remove the exact prefilled turns from the owner's thread and preserve any later conversation.
  const [thread] = await db.query<{ id: string; created_at: Date | string }>(`select c.id,c.created_at
    from academic.conversations c join academic.profiles p on p.id=c.owner_id
    where c.id=$1 and p.auth_id=$2 and p.email=$3`, [ownerExample.thread, env.ownerAuth, env.ownerEmail]);
  if (thread) {
    const start = new Date(thread.created_at).getTime();
    for (const [i, turn] of ownerExample.turns.entries()) {
      const sent = new Date(start + i * 120_000).toISOString();
      const replied = new Date(start + (i * 2 + 1) * 60_000).toISOString();
      await db.query(`delete from academic.messages where conversation_id=$1 and
        ((role='user' and content=$2 and created_at=$4) or (role='assistant' and content=$3 and created_at=$5))`,
        [thread.id, turn[0], turn[1], sent, replied]);
      await db.query(`delete from academic.runs where conversation_id=$1 and created_at=$2 and settled_at=$3
        and input_tokens=1000 and output_tokens=300 and max_tokens=1300`, [thread.id, sent, replied]);
    }
    const [next] = await db.query<{ content: string }>(`select content from academic.messages
      where conversation_id=$1 order by sequence limit 1`, [thread.id]);
    if (next) await db.query('update academic.conversations set title=$3 where id=$1 and title=$2',
      [thread.id, ownerExample.title, next.content.replace(/\s+/g, ' ').slice(0, 90)]);
    else await db.query('delete from academic.conversations where id=$1', [thread.id]);
  }
  if (affectedReports.length) {
    const { rebuildPreviewReport } = await import('./reports');
    for (const { day } of affectedReports) await rebuildPreviewReport(db, day);
  }
}
async function init(): Promise<Driver> {
  if (env.demo) {
    const { PGlite } = await import('@electric-sql/pglite');
    const port = new URL(env.origin).port;
    const directory = env.demoPersistent ? resolve('.local', port === '4310' ? 'postgres' : 'postgres-' + port) : undefined;
    const pg = new PGlite(directory);
    await pg.exec(await readFile(resolve('db/001-assistant.sql'), 'utf8'));
    await pg.exec(await readFile(resolve('db/004-chat-documents.sql'), 'utf8'));
    await pg.exec(await readFile(resolve('db/005-attachment-size.sql'), 'utf8'));
    const driver: Driver = { transaction: (work) => pg.transaction(tx => work({
      query: async <T extends QueryResultRow>(sql: string, args?: unknown[]) => (await tx.query<T>(sql, args)).rows,
    })) };
    await driver.transaction(async db => {
      await insertDomains(db);
      const [existing] = await db.query('select id from academic.profiles where auth_id=$1', [env.ownerAuth]);
      if (!existing) await seedDemo(db);
      else if (env.demoPersistent) await removePreviewExamples(db);
    });
    return driver;
  }
  if (!env.db) throw new Error('Database is not configured');
  const pool = new Pool({ connectionString: env.db, max: 6, connectionTimeoutMillis: 8000, idleTimeoutMillis: 30000 });
  pool.on('error', () => console.warn('Academic Assistant lost an idle database connection.'));
  return {
    async transaction<T>(work: (db: Db) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await work({
          query: async <R extends QueryResultRow>(sql: string, args?: unknown[]) => (await client.query<R>(sql, args)).rows,
        });
        await client.query('commit');
        return result;
      } catch (error) {
        await client.query('rollback').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
export async function runDb<T>(work: (db: Db) => Promise<T>) {
  if (!state.academicDb) state.academicDb = init().catch(error => {
    delete state.academicDb;
    throw error;
  });
  return (await state.academicDb).transaction(work);
}
export async function readMember<T>(viewer: string, work: (db: Db) => Promise<T>) {
  return runDb(async db => {
    await db.query('set local role academic_reader');
    await db.query("select set_config('academic.viewer_id', $1, true)", [viewer]);
    return work(db);
  });
}
export async function insertDomains(db: Db) {
  await db.query('insert into academic.domains select key,value from jsonb_each_text($1::jsonb) on conflict do nothing',
    [JSON.stringify(domains)]);
}
export async function audit(db: Db, profile: string, action: string, entity?: string) {
  await db.query('insert into academic.audit (actor,action,entity) values ($1,$2,$3)', [profile, action, entity ?? null]);
}
