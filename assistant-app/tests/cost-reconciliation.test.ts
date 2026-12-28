import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const sql = (name: string) => readFile(new URL('../db/' + name, import.meta.url), 'utf8');
const siteProject = 'proj_askme_test';
const cost = (project_id: string | null, value: number) => ({ project_id, amount: { currency: 'usd', value } });
const page = (results: ReturnType<typeof cost>[] = []) => ({ data: [{ results }], has_more: false });

test('the database retries and recovers cost checks with the web host offline', async () => {
  const db = new PGlite();
  try {
    // Substitute only the hosted extensions. Use the deployed SQL and schema.
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema vault; create schema cron; create schema extensions;
      create table vault.decrypted_secrets (name text primary key, decrypted_secret text not null);
      insert into vault.decrypted_secrets values
        ('academic_assistant_origin','https://host-offline.example'),
        ('academic_assistant_owner_email','owner@example.invalid'),
        ('academic_assistant_openai_usage_key','synthetic-read-key-not-real'),
        ('academic_assistant_openai_project','proj_askme_test');
      create table cron.jobs (name text primary key, schedule text, command text);
      create function cron.schedule(text,text,text) returns bigint language sql as $$
        insert into cron.jobs values ($1,$2,$3) returning 1::bigint
      $$;
      create type extensions.http_header as (field text, value text);
      create function extensions.http_header(text,text) returns extensions.http_header language sql as $$
        select row($1,$2)::extensions.http_header
      $$;
      create type extensions.http_request as (
        method text, uri text, headers extensions.http_header[], content_type text, content text
      );
      create type extensions.http_response as (status int, content text);
      create function extensions.http_set_curlopt(text,text) returns boolean language sql as $$ select true $$;
      create function extensions.urlencode(text) returns text language sql strict as $$
        select replace($1, ' ', '%20')
      $$;
      create table extensions.replies (position integer generated always as identity, status int, content text);
      create table extensions.calls (uri text);
      create function extensions.http(request extensions.http_request)
      returns extensions.http_response language plpgsql as $$
      declare reply extensions.http_response;
      begin
        if request.method <> 'GET' or request.uri not like 'https://api.openai.com/v1/organization/costs?%' then
          raise exception 'Unexpected HTTP destination';
        end if;
        insert into extensions.calls values (request.uri);
        delete from extensions.replies where position = (select min(position) from extensions.replies)
          returning status, content into strict reply;
        return reply;
      end
      $$;
    `);
    await db.exec(await sql('001-assistant.sql'));
    await db.exec(`insert into academic.profiles(auth_id,email,name,category,state)
      values(gen_random_uuid(),'owner@example.invalid','Owner','collaborator','active')`);
    const migration = (await sql('003-cost-reconciliation.sql'))
      .replace(/^create extension if not exists (pg_cron|http with schema extensions);\n/gm, '');
    await db.exec(migration);
    const [job] = (await db.query<{ schedule: string; command: string }>('select schedule, command from cron.jobs')).rows;
    assert.deepEqual(job, { schedule: '*/10 * * * *', command: 'select academic.reconcile_api_costs()' });
    const [{ access }] = (await db.query<{ access: boolean }>(
      "select has_function_privilege('academic_service','academic.reconcile_api_costs(boolean)','EXECUTE') as access")).rows;
    assert.equal(access, false);
    const privileges = await db.query(`select
      has_function_privilege('academic_service','academic.recover_cost_check()','execute') as recovery,
      has_function_privilege('anon','academic.recover_cost_check()','execute') as visitor,
      has_function_privilege('academic_service',
        'academic.record_verified_renewal(timestamptz,timestamptz,bigint,bigint,boolean)','execute') as renewal`);
    assert.deepEqual(privileges.rows[0], { recovery: true, visitor: false, renewal: false });

    const [grant] = (await db.query<{ id: string; reconciled_at: Date }>(`
      insert into academic.grants (starts_at, ends_at, grant_micro, reconciled_at)
      values (now() - interval '2 days', now() + interval '2 days', 10000000, now() - interval '6 hours')
      returning id, reconciled_at
    `)).rows;
    const state = async () => (await db.query<{ reconciled_at: Date; halt_reason: string | null; other_micro: string }>(
      'select reconciled_at, halt_reason, other_micro from academic.grants')).rows[0];
    const letters = async () => (await db.query<{ subject: string }>(
      'select subject from academic.outbox order by subject')).rows.map(row => row.subject);
    const reply = (status: number, content: unknown) => db.query(
      'insert into extensions.replies (status,content) values ($1,$2)', [status, JSON.stringify(content)]);
    const check = async (command = job.command) => (await db.query<{ reconcile_api_costs: string }>(
      command)).rows[0].reconcile_api_costs;

    await reply(503, {});
    assert.equal(await check(), 'retry due');
    assert.equal((await state()).reconciled_at.getTime(), grant.reconciled_at.getTime());
    assert.equal((await state()).halt_reason, null);
    assert.deepEqual(await letters(), []);

    const recover = 'select academic.recover_cost_check() as reconcile_api_costs';
    assert.equal(await check(recover), 'not due');
    await db.exec("update academic.grants set reconciled_at=now()-interval '13 hours'");
    assert.equal(await check(recover), 'retry due');
    assert.equal(await check(recover), 'retry later');
    assert.equal((await state()).halt_reason, null);

    // PostgreSQL rolls back the mock reply consumption inside the failed check.
    await db.exec('truncate extensions.replies');
    await db.exec("update academic.grants set reconciled_at=now()-interval '25 hours'");
    const staleAt = (await state()).reconciled_at.getTime();
    await reply(503, {});
    assert.equal(await check(), 'paused until verified');
    await db.exec('truncate extensions.replies');
    await reply(200, { data: [], has_more: true, next_page: null });
    assert.equal(await check(), 'paused until verified');
    assert.equal((await state()).reconciled_at.getTime(), staleAt);
    assert.deepEqual(await letters(), ['Ask Me paused: cost verification expired']);

    await db.exec('truncate extensions.replies');
    await db.query(`insert into academic.runs
      (id, grant_id, purpose, tier, day_key, state, max_tokens, max_micro, charged_micro)
      values (gen_random_uuid(), $1, 'chat', 'quick', current_date, 'settled', 500, 600000, 600000)`, [grant.id]);
    await reply(200, { ...page([cost(siteProject, 1)]), has_more: true, next_page: 'second page' });
    await reply(200, page([cost('proj_other', 1.5), cost(null, .25)]));
    await db.exec("delete from academic.rate_events where scope='cost-recovery'");
    assert.equal(await check(recover), 'verified');
    const confirmed = await state();
    assert.equal(confirmed.halt_reason, null);
    assert.equal(Number(confirmed.other_micro), 2150000);
    assert.ok(confirmed.reconciled_at.getTime() > staleAt);
    assert.deepEqual(await letters(), []);
    const [{ pages }] = (await db.query<{ pages: number }>(
      "select count(*)::int pages from extensions.calls where uri like '%&page=second%20page'")).rows;
    assert.equal(pages, 1);
    assert.equal(await check(), 'not due');

    await reply(200, page([cost('proj_other', 9)]));
    assert.equal(await check('select academic.reconcile_api_costs(true)'), 'verified');
    assert.deepEqual(await letters(), ['Ask Me credit alert · 10% remaining', 'Ask Me credit alert · 20% remaining', 'Ask Me model service paused']);
    await db.exec("update academic.grants set halt_reason='Owner billing review'");
    assert.equal(await check(), 'owner review required');
    assert.equal(await check(recover), 'not due');
    assert.equal((await state()).halt_reason, 'Owner billing review');
    await db.exec("update academic.grants set ends_at=now()-interval '1 hour'");
    assert.equal(await check(), 'no active grant');
    const renew = (confirmed: boolean) => check(`select academic.record_verified_renewal(
      (select min(ends_at) from academic.grants),now()+interval '29 days',
      200000000,198000000,${confirmed}) as reconcile_api_costs`);
    await assert.rejects(renew(false), /verified subscription/);
    assert.equal(await renew(true), 'owner review required');
    await db.exec('update academic.grants set halt_reason=null; update academic.model_service set paused=true');
    assert.equal(await renew(true), 'manually paused');
    await db.exec('update academic.model_service set paused=false');
    await reply(503, {});
    await assert.rejects(renew(true), /Renewal cost check failed/);
    assert.equal(await check(), 'no active grant');
    await db.exec('truncate extensions.replies');
    await reply(200, page([cost('proj_other', 3)]));
    assert.equal(await renew(true), 'verified');
    assert.equal(await renew(true), 'already recorded');
    assert.deepEqual((await db.query(`select grant_micro::int,other_micro::int from academic.grants
      where ends_at > now()`)).rows, [{ grant_micro: 200000000, other_micro: 3000000 }]);
    assert.equal((await db.query("select * from academic.audit where action='deployment.grant.renewal'")).rows.length, 1);
  } finally {
    await db.close();
  }
});
