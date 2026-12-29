import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setModelServicePaused } from '../lib/admin';
import { allowanceCategory, activeProfile, decideApplication, login, logout, setPassword, startApplication, verifyApplication } from '../lib/auth';
import { budgetView, checkHold, currentGrant, haltGrant, modelFor, notifyThresholds, reserve, settle, tokensCost, totals } from '../lib/budget';
import { answer, threadFor } from '../lib/chat';
import { readMember, removePreviewExamples, runDb } from '../lib/db';
import { env } from '../lib/env';
import { library } from '../lib/library';
import { mergeUsage, responseUsage, searchResponseUsage, zeroUsage } from '../lib/model';
import preview from '../data/preview.json';
import { dailyReport, listReports } from '../lib/reports';
import { replyMinutes, dayKey, effectivePolicy, hongKongDollars, microUsdFromHkd, money, type Profile } from '../lib/shared';

const profile = async (email: string) => runDb(async db => (await db.query<Profile>('select * from academic.profiles where email=$1', [email]))[0]);
const demoRequest = (...responses: Response[]) => new Request('http://127.0.0.1:4310', {
  headers: { cookie: responses.map(response => response.headers.get('set-cookie')!.split(';')[0]).join('; ') },
});

async function signInAdmin() {
  return login(demoRequest(), env.ownerEmail, env.demoOwnerPassword, 'admin');
}

test('the same PolyU identity has independent collaborator and password-only administrator sessions', async () => {
  const member = await login(demoRequest(), env.ownerEmail, env.demoOwnerPassword, 'member');
  const admin = await login(demoRequest(member), env.ownerEmail, env.demoOwnerPassword, 'admin');
  await assert.rejects(activeProfile(demoRequest(member), true), /sign in/);
  assert.equal((await admin.json()).status, 'ok');
  const both = demoRequest(member, admin);
  assert.equal((await activeProfile(both)).category, 'collaborator');
  assert.equal((await activeProfile(both, true)).category, 'owner');
  await logout(both, 'admin');
  assert.equal((await activeProfile(both)).category, 'collaborator');
  await assert.rejects(activeProfile(both, true), /sign in/);
  await assert.rejects(login(demoRequest(), 'course@demo.example', env.demoVisitorPassword, 'admin'), /incorrect/);
});

test('role templates and individual overrides preserve the requested daily and cycle limits', () => {
  assert.deepEqual(effectivePolicy('course').models, ['quick']);
  assert.equal(effectivePolicy('prospective').questions, 5);
  assert.equal(effectivePolicy('course').tokens, 10_000);
  const doctoral = effectivePolicy('phd');
  assert.equal(doctoral.tokens, 200_000);
  assert.equal(doctoral.questions, 20);
  assert.equal(doctoral.cycleMicro, 20_000_000);
  assert.equal(doctoral.models.at(-1), 'research');
  const collaborator = effectivePolicy('collaborator');
  assert.equal(collaborator.questions, null);
  assert.equal(collaborator.tokens, 750_000);
  assert.equal(collaborator.deep, 10);
  assert.equal(collaborator.cycleMicro, 30_000_000);
  assert.equal(effectivePolicy('collaborator', { tokens: null }).tokens, null);
  assert.equal(tokensCost(240_000, 60_000, { input_rate: 8_000_000, output_rate: 40_000_000 }), 4_320_000);
});

test('Hong Kong dollar estimates round-trip ledger values and keep limits conservative', () => {
  assert.equal(money(0), 'HK$0.00');
  assert.equal(money(1_000_000), 'HK$7.80');
  assert.equal(money(200_000_000), 'HK$1,560.00');
  assert.equal(microUsdFromHkd(78), 10_000_000);
  assert.equal(microUsdFromHkd(7), 897_435);
  assert.equal(microUsdFromHkd(7, Math.ceil), 897_436);
  for (const micro of [1, 100_000, 1_234_567, 30_000_000, 500_000_000]) {
    assert.equal(microUsdFromHkd(hongKongDollars(micro)), micro);
  }
});

test('ordinary project questions do not acquire spurious paper citations', async () => {
  const sources = await runDb(db => library(db, 'What should I bring to my first project meeting?'));
  assert.equal(sources.length, 0);
  assert.ok((await runDb(db => library(db, 'Explain adaptive diffusion sampling'))).length > 0);
  assert.deepEqual(await runDb(db => library(db, 'Describe this image.', true)), []);
  assert.ok((await runDb(db => library(db, 'Cite sources for adaptive diffusion sampling.', true))).length > 0);
});

test('Research and Standard use Sol at their own efforts, and Deep Research keeps Astra Max', async () => {
  await runDb(async db => {
    const standard = await modelFor(db, 'standard');
    const research = await modelFor(db, 'research');
    const deep = await modelFor(db, 'deep');
    assert.deepEqual([standard.model_id, standard.effort], ['gpt-6.2-sol', 'medium']);
    assert.deepEqual([research.model_id, research.effort], ['gpt-6.2-sol', 'high']);
    assert.deepEqual([research.input_rate, research.output_rate], [2_000_000, 10_000_000]);
    assert.deepEqual([deep.model_id, deep.effort], ['gpt-6.3-astra', 'max']);
  });
});

test('Lingnan verification accepts the selected domain and queues nothing for the retired address', async () => {
  const domains = await runDb(db => db.query("select domain from academic.domains where institution='Lingnan University'"));
  assert.deepEqual(domains, [{ domain: 'ln.edu.hk' }]);
  const email = 'verification-test@ln.edu.hk';
  await startApplication(email, 'Test Applicant');
  const [app] = await runDb(db => db.query('select institution,state from academic.applications where email=$1', [email]));
  assert.deepEqual(app, { institution: 'Lingnan University', state: 'verifying' });
  const rejected = ['verification-test@ln.hk', 'applicant@ln.edu.hk.example.org'];
  for (const address of rejected) await assert.rejects(startApplication(address, 'Test Applicant'), /university email/);
  const rejectedMail = await runDb(db => db.query('select id from academic.outbox where recipient=any($1::text[])', [rejected]));
  assert.equal(rejectedMail.length, 0);
});

test('receipts count output once, keep search prices separate, and distinguish unconfirmed reservations', async () => {
  const model = await runDb(db => modelFor(db, 'quick'));
  const measured = responseUsage({ status: 'completed', usage: { input_tokens: 75, output_tokens: 1186,
    output_tokens_details: { reasoning_tokens: 1024 } } }, model)!;
  assert.equal(measured.input + measured.output, 1261);
  assert.equal(measured.reasoning, 1024);
  assert.equal(responseUsage({ status: 'failed' }, model), null);
  const search = searchResponseUsage({ status: 'completed', usage: { input_tokens: 396, output_tokens: 102 } }, 1);
  const searchWithBlock = searchResponseUsage({ status: 'completed', usage: { input_tokens: 8396, output_tokens: 102 } }, 1);
  assert.equal(search.input, 396);
  assert.equal(searchWithBlock.input, 8396);
  assert.equal(search.micro, searchWithBlock.micro);
  assert.equal(mergeUsage(measured, search).input + mergeUsage(measured, search).output, 1759);
  const actor = await profile('student@demo.example');
  const book = () => runDb(db => reserve(db, { id: randomUUID(), purpose: 'chat', tier: 'quick',
    profile: actor, model, inputUpper: 500, useSearch: true }));
  const booking = await book();
  const today = () => runDb(db => totals(db, actor.id, dayKey()));
  assert.equal((await today()).tokens, 0);
  assert.equal((await today()).reservedTokens, booking.maxTokens);
  await runDb(db => settle(db, booking, null, search));
  const partial = await today();
  assert.equal(partial.tokens, 498);
  assert.equal(partial.reservedTokens + partial.tokens, booking.maxTokens);
  await runDb(db => db.query('update academic.profiles set policy=$2 where id=$1', [actor.id, JSON.stringify({ tokens: booking.maxTokens })]));
  await assert.rejects(book(), /remaining tokens/);
  await runDb(async db => {
    await db.query('delete from academic.runs where id=$1', [booking.id]);
    await db.query('update academic.profiles set policy=$2 where id=$1', [actor.id, JSON.stringify(actor.policy)]);
  });
});

test('database row policies isolate two visitors, and owner can open the same conversation', async () => {
  const a = await profile('student@demo.example');
  const b = await profile(env.ownerEmail);
  const owner = await activeProfile(demoRequest(await signInAdmin()), true);
  const [thread] = await readMember(a.id, db => db.query<{ id: string }>('select id from academic.conversations'));
  assert.ok(thread);
  assert.equal((await readMember(b.id, db => db.query('select * from academic.messages where conversation_id=$1', [thread.id]))).length, 0);
  await assert.rejects(threadFor(b, thread.id), /not found/);
  await assert.rejects(threadFor(b, thread.id, true), /Owner access/);
  assert.ok((await threadFor(owner, thread.id, true)).messages.length > 0);
});

test('unknown email is rejected and a verified application is approved exactly once', async () => {
  await assert.rejects(startApplication('nobody@gmail.com', 'Unknown'), /university email/);
  const email = 'new-visitor@demo.example';
  await startApplication(email, 'New Visitor');
  const [mail] = await runDb(db => db.query<{ paragraphs: string[] }>("select paragraphs from academic.outbox where recipient=$1 and dedupe like 'otp-%'", [email]));
  const code = mail.paragraphs[0].match(/\d{6}/)![0];
  const wrong = code === '111111' ? '000000' : '111111';
  await assert.rejects(verifyApplication(email, wrong), /incorrect/);
  await verifyApplication(email, code);
  await assert.rejects(verifyApplication(email, code), /already used/);
  assert.equal(await profile(email), undefined);
  const [app] = await runDb(db => db.query<{ id: string }>("select id from academic.applications where email=$1 and state='pending'", [email]));
  const owner = await activeProfile(demoRequest(await signInAdmin()), true);
  await decideApplication(owner, app.id, { category: 'collaborator', policy: { deep: 1 } });
  await assert.rejects(decideApplication(owner, app.id, null), /no longer pending/);
  assert.equal((await profile(email)).state, 'invited');
  const [activation] = await runDb(db => db.query<{ paragraphs: string[] }>("select paragraphs from academic.outbox where recipient=$1 and dedupe like 'setup-%'", [email]));
  const token = new URL(activation.paragraphs[1]).hash.split('=')[1];
  await setPassword('setup', token, 'NewAcademicPassword2026!');
  await assert.rejects(setPassword('setup', token, 'AnotherPassword2026!'), /invalid or expired/);
  assert.equal((await profile(email)).state, 'active');
  const notices = await runDb(db => db.query('select id from academic.outbox where dedupe=$1 and recipient=$2', ['review-' + app.id, env.ownerEmail]));
  assert.equal(notices.length, 1);
});

test('concurrent reservations cannot pass the common cap, including accounts with no personal cap', async () => {
  const grant = (await runDb(db => currentGrant(db)))!;
  await runDb(db => db.query('update academic.grants set other_micro=189999600 where id=$1', [grant.id]));
  const run = () => runDb(async db => reserve(db, {
    id: randomUUID(), purpose: 'report', tier: 'quick', model: await modelFor(db, 'quick'),
    inputUpper: 800, useSearch: false,
  }));
  const allowed = await Promise.allSettled([run(), run()]);
  const [reserved] = allowed.filter(result => result.status === 'fulfilled');
  assert.equal(allowed.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(allowed.filter(result => result.status === 'rejected').length, 1);
  await runDb(db => settle(db, reserved.value, zeroUsage()));
  await runDb(db => db.query('update academic.grants set other_micro=0 where id=$1', [grant.id]));
});

test('owner overrides are capped and a matching email alone does not raise limits', async () => {
  const me = await profile(env.ownerEmail);
  assert.equal(allowanceCategory(me), 'owner');
  assert.equal(allowanceCategory({ ...me, auth_id: randomUUID() }), 'collaborator');
  const limits = effectivePolicy(allowanceCategory(me), { questions: null, tokens: null, deep: null, cycleMicro: null });
  assert.deepEqual([limits.questions, limits.tokens, limits.deep, limits.cycleMicro], [null, 1500000, 20, 60000000]);
  assert.equal(effectivePolicy('owner', { questions: 8 }).questions, 8);
});

test('the Deep Research cap leaves Research available until the shared daily tokens run out', async () => {
  const me = await profile(env.ownerEmail);
  const reset = new Error('Roll back synthetic usage');
  await assert.rejects(runDb(async db => {
    const [collaborator] = await db.query<Profile>(`insert into academic.profiles (email,name,category,state)
      values ('quota@demo.example','Quota','collaborator','active') returning *`);
    const grant = (await currentGrant(db))!;
    for (const [actor, deep, tokens] of [[collaborator, 10, 750_000], [me, 20, 1_500_000]] as const) {
      const book = async (tier: 'deep' | 'research') => reserve(db, {
        id: randomUUID(), profile: actor, purpose: 'chat', tier, model: await modelFor(db, tier),
        inputUpper: 800, useSearch: false,
      });
      await db.query(`insert into academic.runs (id,grant_id,profile_id,purpose,tier,day_key,state,max_tokens,max_micro)
        select gen_random_uuid(),$1,$2,'chat',case when n < $3 then 'deep' else 'research' end,$4,'settled',0,0
        from generate_series(1,65) n`, [grant.id, actor.id, deep, dayKey()]);
      await settle(db, await book('deep'), zeroUsage());
      await assert.rejects(book('deep'), /daily Deep Research limit/);
      await settle(db, await book('research'), zeroUsage());
      await db.query(`update academic.runs set input_tokens=$1 where id=(
        select id from academic.runs where profile_id=$2 and day_key=$3 limit 1)`, [tokens, actor.id, dayKey()]);
      await assert.rejects(book('research'), /remaining tokens/);
    }
    throw reset;
  }), error => error === reset);
});

test('long replies retain their credit reservation and block concurrent submissions', async () => {
  assert.deepEqual(replyMinutes, { quick: 6, standard: 6, research: 30, deep: 60 });
  const me = await profile(env.ownerEmail);
  for (const tier of ['research', 'deep'] as const) {
    const book = () => runDb(async db => reserve(db, {
      id: randomUUID(), profile: me, purpose: 'chat', tier, model: await modelFor(db, tier), inputUpper: 800, useSearch: false,
    }));
    const held = await book();
    try {
      await runDb(db => db.query("update academic.runs set created_at=now()-$2::int * interval '1 minute' where id=$1",
        [held.id, replyMinutes[tier] - 1]));
      await checkHold(held);
      assert.ok((await runDb(budgetView)).heldMicro >= held.maxMicro);
      await assert.rejects(book(), /reply in progress/);
    } finally {
      await runDb(db => settle(db, held, zeroUsage()));
    }
  }
});

test('20%, 10%, 5% notices are once per grant, and the 5% reserve stops model calls', async () => {
  const grant = (await runDb(db => currentGrant(db)))!;
  const other = 190_000_000;
  for (const spend of [160_000_000, 180_000_000, other, other]) await runDb(db => notifyThresholds(db, grant, spend));
  const alerts = await runDb(db => db.query<{ threshold: number }>('select threshold from academic.alerts where grant_id=$1 order by threshold', [grant.id]));
  assert.deepEqual(alerts.map(x => x.threshold), [5,10,20]);
  await runDb(db => db.query('update academic.grants set other_micro=$2 where id=$1', [grant.id, other]));
  const closed = await runDb(db => budgetView(db));
  assert.equal(closed.enabled, false);
  assert.equal(closed.remaining, 10_000_000);
  await assert.rejects(runDb(async db => reserve(db, {
    id: randomUUID(), purpose: 'report', tier: 'quick', model: await modelFor(db, 'quick'),
    inputUpper: 800, useSearch: false,
  })), /paused/);
  await runDb(db => db.query('update academic.grants set other_micro=0 where id=$1', [grant.id]));
});

test('the owner can pause new chat, search and summary calls independently of grant accounting', async () => {
  const owner = await activeProfile(demoRequest(await signInAdmin()), true);
  const book = (purpose: 'chat' | 'report', useSearch = false) => runDb(async db => reserve(db, {
    id: randomUUID(), purpose, useSearch, tier: 'quick', model: await modelFor(db, 'quick'), inputUpper: 600,
  }));
  const booking = await book('report');
  const before = await runDb(budgetView);
  try {
    await setModelServicePaused(owner, true);
    const paused = await runDb(budgetView);
    assert.equal(paused.enabled, false);
    assert.match(paused.disabledReason ?? '', /site admin has paused/);
    assert.equal(paused.remaining, before.remaining);
    await assert.rejects(book('chat', true), /paused/);
    await assert.rejects(book('report'), /paused/);
    await assert.rejects(checkHold(booking), /paused/);
    await setModelServicePaused(owner, false);
    await checkHold(booking);
    assert.equal((await runDb(budgetView)).enabled, true);
  } finally {
    await setModelServicePaused(owner, false);
    await runDb(db => settle(db, booking, zeroUsage()));
  }
});

test('a stale balance blocks new and reserved work until the ledger is verified again', async () => {
  const grant = (await runDb(db => currentGrant(db)))!;
  const settings = { ...env };
  const book = () => runDb(async db => reserve(db, { id: randomUUID(), purpose: 'report', tier: 'quick',
    model: await modelFor(db, 'quick'), inputUpper: 800, useSearch: false }));
  const held = await book();
  try {
    Object.assign(env, { demo: false, giftOnly: true, db: 'test', openai: 'test',
      supabaseUrl: 'https://auth.example', supabasePublic: 'test', supabaseSecret: 'test', origin: 'https://assistant.example' });
    await runDb(db => db.query("update academic.grants set reconciled_at=now()-interval '25 hours' where id=$1", [grant.id]));
    assert.match((await runDb(budgetView)).disabledReason ?? '', /verifies API costs/);
    await assert.rejects(book(), /balance is verified/);
    await assert.rejects(checkHold(held), /paused/);
    await runDb(db => db.query('update academic.grants set reconciled_at=now() where id=$1', [grant.id]));
    assert.equal((await runDb(budgetView)).enabled, true);
    await checkHold(held);
    await runDb(db => haltGrant(db, grant.id, 'Provider charge requires review.'));
    assert.match((await runDb(budgetView)).disabledReason ?? '', /admin reviews API billing/);
    await assert.rejects(checkHold(held), /paused/);
    await runDb(db => db.query("update academic.grants set starts_at=now()-interval '3 days', ends_at=now()-interval '2 days' where id=$1", [grant.id]));
    const expired = await runDb(budgetView);
    assert.equal(expired.enabled, false);
    assert.match(expired.disabledReason ?? '', /verified API credit grant for the current period/);
  } finally {
    Object.assign(env, settings);
    await runDb(async db => {
      await settle(db, held, zeroUsage());
      await db.query('update academic.grants set halt_reason=$2,reconciled_at=$3,starts_at=$4,ends_at=$5 where id=$1',
        [grant.id, grant.halt_reason, grant.reconciled_at, grant.starts_at, grant.ends_at]);
    });
  }
});

test('chat streams a saved answer, rejects an unauthorized tier and keeps history private', async () => {
  const p = await profile('student@demo.example');
  const other = await profile(env.ownerEmail);
  const req = new Request('http://127.0.0.1:4310/api/assistant/chat');
  await assert.rejects(answer(req, p, { id: randomUUID(), tier: 'deep', prompt: 'Hello' }), /not enabled/);
  const body = { id: randomUUID(), tier: 'standard' as const, prompt: 'Explain score-based diffusion and adaptive time scheduling.' };
  const response = await answer(req, p, body);
  const wire = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(wire[0].type, 'start');
  assert.equal(wire.at(-1).type, 'done');
  assert.ok(wire.filter(event => event.type === 'delta').length > 3);
  const thread = wire[0].thread as string;
  assert.equal((await threadFor(p, thread)).messages.length, 2);
  await assert.rejects(threadFor(other, thread), /not found/);
  await assert.rejects(answer(req, p, { ...body, thread }), /already accepted/);
});

test('research deadlines stop the stream, save the question and identify the actual time limit', async t => {
  const me = await profile(env.ownerEmail);
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('Elapsed', 'TimeoutError')));
  for (const tier of ['research', 'deep'] as const) {
    const response = await answer(demoRequest(), me, { id: randomUUID(), tier, prompt: 'Test the deadline.' });
    const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(timeout.mock.calls.at(-1)?.arguments[0], replyMinutes[tier] * 60_000);
    assert.equal(events.at(-1).message.completion, 'stopped');
    assert.match(events.at(-1).problem, new RegExp(replyMinutes[tier] + '-minute time limit'));
    assert.equal((await threadFor(me, events[0].thread)).messages.length, 2);
  }
});

test('reports skip empty days and keep a traceable digest for days with activity', async () => {
  const empty = dayKey(new Date(), -14);
  assert.equal(await dailyReport(empty), false);
  assert.equal((await listReports(empty)).report, null);
  const yesterday = dayKey(new Date(), -1);
  assert.equal(await dailyReport(yesterday), true);
  assert.equal(await dailyReport(yesterday), false);
  const records = await listReports(yesterday);
  assert.ok(records.report?.entries.every(entry => entry.id && entry.name && entry.summary));
  const emails = await runDb(db => db.query("select id from academic.outbox where dedupe=$1", ['daily-' + yesterday]));
  assert.equal(emails.length, 1);
});

test('personal-preview migration removes fixtures and preserves the owner’s continuation and mixed report', async () => {
  const owner = await profile(env.ownerEmail);
  const thread = preview.people.find(person => !person.email)!.thread;
  const yesterday = dayKey(new Date(), -1);
  const continuation = 'My own follow-up question';
  await runDb(db => db.query(`insert into academic.messages (conversation_id,owner_id,role,content,created_at)
    values ($1,$2,'user',$3,$4)`, [thread, owner.id, continuation, yesterday + 'T19:00:00+08:00']));
  // The driver is already the isolated in-memory test database.
  env.demoPersistent = true;
  try {
    await runDb(removePreviewExamples);
    await runDb(removePreviewExamples);
    assert.equal((await profile(env.ownerEmail)).id, owner.id);
    assert.ok(await profile('new-visitor@demo.example'));
    assert.equal(await profile('course@demo.example'), undefined);
    const retained = await threadFor(owner, thread);
    assert.deepEqual(retained.messages.map(m => m.content), [continuation]);
    assert.equal(retained.conversation.title, continuation);
    assert.equal((await runDb(db => db.query("select id from academic.applications where email='casey@demo.example'"))).length, 0);
    const report = (await listReports(yesterday)).report;
    assert.ok(report);
    assert.equal(report.stats.questions, 1);
    assert.equal(report.entries[0].summary, continuation);
    assert.equal(report.stats.tokens, 0);
  } finally { env.demoPersistent = false; }
});
