import { after } from 'next/server';
import { z } from 'zod';
import * as admin from '../../../../lib/admin';
import * as auth from '../../../../lib/auth';
import { budgetView, needsCostCheck, totals } from '../../../../lib/budget';
import { answer, changeThread, chatInput, conversationInput, documentFor, listThreads, wordAnswerFor, threadFor } from '../../../../lib/chat';
import { equal } from '../../../../lib/crypto';
import { runDb } from '../../../../lib/db';
import { emailAvailable, env, liveIsConfigured } from '../../../../lib/env';
import { body, checkHost, checkOrigin, emailInput, Fault, idInput, json, passwordInput, tokenInput } from '../../../../lib/http';
import { deliverMail } from '../../../../lib/mail';
import { checkYesterday, dailyReport, housekeeping, listReports, refreshReport } from '../../../../lib/reports';
import { attachmentCountLimit, categories, dayKey, effectivePolicy, tiers } from '../../../../lib/shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
type Context = { params: Promise<{ path?: string[] }> };
const codeInput = z.string().regex(/^\d{6}$/, 'Enter the six-digit code.');
const dayInput = z.iso.date();
let lastLocalCleanup = '';
function notifyAfter() { after(() => deliverMail().catch(() => {})); }

async function show(request: Request, path: string[]) {
  const [section, operation, id] = path;
  if (section === 'session' || (section === 'owner' && operation === 'session')) {
    if (!env.demo && !liveIsConfigured()) return json({ demo: false, status: 'closed' });
    if (env.demoPersistent && lastLocalCleanup !== dayKey()) {
      await housekeeping();
      lastLocalCleanup = dayKey();
    }
    const preview = { demo: env.demo, disposable: env.demo && !env.demoPersistent, emailAvailable: emailAvailable() };
    const profile = await auth.session(request, section === 'owner' ? 'admin' : 'member');
    if (!profile) return json({ ...preview, status: 'guest' });
    const policy = effectivePolicy(auth.allowanceCategory(profile), profile.policy);
    return json({ ...preview, status: 'active', user: {
      name: profile.name, email: profile.email, owner: profile.category === 'owner',
      canOpenAdmin: auth.designatedOwner(profile),
      models: policy.models, defaultTier: policy.defaultTier, web: policy.web,
      attachmentLimit: attachmentCountLimit(auth.allowanceCategory(profile)), canExportWord: auth.canExportWord(profile),
    } });
  }
  if (section === 'threads') {
    const profile = await auth.activeProfile(request);
    if (!operation) return json(await listThreads(profile));
    if (id) {
      const answerFile = await wordAnswerFor(profile, idInput.parse(operation), idInput.parse(id));
      const { wordDownload } = await import('../../../../lib/word-export');
      return wordDownload(answerFile.content, answerFile.filename);
    }
    return json(await threadFor(profile, idInput.parse(operation)));
  }
  if (section === 'documents' && operation && !id) {
    const profile = await auth.activeProfile(request);
    const document = await documentFor(profile, idInput.parse(operation));
    return new Response(document.image_data ? new Uint8Array(document.image_data) : document.content, { headers: {
      'Content-Type': document.image_data ? 'image/jpeg' : 'text/plain; charset=utf-8',
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (section === 'limits') {
    const actor = await auth.activeProfile(request);
    return json(await runDb(async db => {
      const budget = await budgetView(db);
      const grant = budget.grant;
      if (!budget.pausedByOwner && needsCostCheck(grant)) {
        after(async () => {
          try { await runDb(db => db.query('select academic.recover_cost_check()')); }
          catch { console.warn('Ask Me background cost check could not run.'); }
        });
      }
      const allowance = effectivePolicy(auth.allowanceCategory(actor), actor.policy);
      const daily = await totals(db, actor.id, dayKey());
      const cycle = grant ? await totals(db, actor.id, undefined, grant.id) : null;
      return {
        daily: { questions: daily.questions, tokens: daily.tokens, reservedTokens: daily.reservedTokens, deep: daily.deep, micro: daily.micro },
        allowance: { questions: allowance.questions, tokens: allowance.tokens, deep: allowance.deep,
          cycleMicro: allowance.cycleMicro },
        spent: cycle?.micro ?? 0,
        modelService: budget.enabled,
        modelServiceReason: budget.disabledReason,
        attachmentLimit: attachmentCountLimit(auth.allowanceCategory(actor)), canExportWord: auth.canExportWord(actor),
      };
    }));
  }
  if (section === 'owner') {
    const owner = await auth.activeProfile(request, true);
    const query = new URL(request.url).searchParams;
    switch (operation) {
      case 'overview': return json(await admin.overview());
      case 'requests': return json(await admin.requests());
      case 'users': return json(id ? (await admin.allUsers(false, idInput.parse(id)))[0] : await admin.allUsers(query.get('summary') === '1'));
      case 'conversations': return json(id ? await threadFor(owner, idInput.parse(id), true)
        : await admin.conversations((query.get('q') ?? '').trim().slice(0, 120)));
      case 'reports':
        if (env.demo) await dailyReport(dayKey(new Date(), -1));
        return json(await listReports(query.get('day') ? dayInput.parse(query.get('day')) : undefined));
      case 'budget': return json(await admin.usageAndBudget());
      case 'models': return json(await admin.listModels());
      case 'domains': return json(await admin.domainRecords());
      case 'library': return json(await admin.listPublicSources());
      case 'demo-mail':
        if (env.demo) return json(await runDb(db => db.query(`select id,recipient,subject,paragraphs,created_at from academic.outbox
          order by created_at desc limit 80`)));
        break;
    }
  }
  throw new Fault(404, 'Page not found.');
}

async function perform(request: Request, path: string[]) {
  const [section, operation, id] = path;
  if (section === 'jobs') {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    if (env.demo || env.jobSecret.length < 32 || !equal(env.jobSecret, token)) throw new Fault(403, 'Job authentication failed.');
    after(async () => {
      try {
        await checkYesterday();
        await housekeeping();
      } finally {
        await deliverMail();
      }
    });
    return json({ scheduled: true }, 202);
  }
  checkOrigin(request);
  if (!env.demo && !liveIsConfigured()) throw new Fault(503, 'Access is not open yet.');
  if (['apply','forgot'].includes(section) && !emailAvailable()) {
    throw new Fault(503, 'Email verification is not available yet.');
  }
  if (section === 'login' || (section === 'owner' && operation === 'login')) {
    const data = await body(request, z.object({ email: emailInput, password: z.string().max(128) }));
    return auth.login(request, data.email, data.password, section === 'owner' ? 'admin' : 'member');
  }
  if (section === 'logout' || (section === 'owner' && operation === 'logout')) return auth.logout(request, section === 'owner' ? 'admin' : 'member');
  if (section === 'apply') {
    if (operation === 'confirm') {
      const data = await body(request, z.object({ email: emailInput, code: codeInput }));
      await auth.verifyApplication(data.email, data.code);
    } else {
      const data = await body(request, z.object({ email: emailInput, name: z.string().trim().min(2).max(80) }));
      await auth.startApplication(data.email, data.name);
    }
    notifyAfter();
    return json({ ok: true });
  }
  if (section === 'forgot') {
    const { email, portal } = await body(request, z.object({ email: emailInput, portal: z.enum(['member', 'admin']).default('member') }));
    await auth.requestReset(email, portal);
    notifyAfter();
    return json({ ok: true });
  }
  if (section === 'setup' || section === 'reset') {
    const data = await body(request, z.object({ token: tokenInput, password: passwordInput }));
    await auth.setPassword(section, data.token, data.password);
    return json({ ok: true });
  }
  if (section === 'chat') {
    const actor = await auth.activeProfile(request);
    let response: Response;
    if (request.headers.get('content-type')?.toLowerCase().startsWith('multipart/form-data;')) {
      const tier = z.enum(tiers).parse(request.headers.get('x-ask-me-tier'));
      if (!effectivePolicy(auth.allowanceCategory(actor), actor.policy).models.includes(tier)) throw new Fault(403, 'This model is not enabled for your account.');
      await auth.throttle('document-uploads:' + actor.id, auth.allowanceCategory(actor) === 'owner' ? 48 : 24, 60);
      await auth.throttle('document-uploads-total', 160, 60);
      const { readAttachments } = await import('../../../../lib/documents');
      const { options, documents } = await readAttachments(request, chatInput, tier, attachmentCountLimit(auth.allowanceCategory(actor)));
      response = await answer(request, actor, options, documents);
    } else response = await answer(request, actor, await body(request, chatInput));
    notifyAfter();
    return response;
  }
  if (section === 'threads' && operation) {
    const actor = await auth.activeProfile(request);
    await changeThread(actor, idInput.parse(operation), await body(request, conversationInput));
    return json({ ok: true });
  }
  if (section === 'owner') {
    const owner = await auth.activeProfile(request, true);
    switch (operation) {
      case 'requests': {
        const choice = await body(request, z.discriminatedUnion('decision', [
          z.object({ decision: z.literal('approve'), category: z.enum(categories), policy: admin.policyInput }),
          z.object({ decision: z.literal('reject') }),
        ]));
        await auth.decideApplication(owner, idInput.parse(id), choice.decision === 'approve' ? choice : null);
        notifyAfter();
        return json({ ok: true });
      }
      case 'users': {
        await admin.updateUser(owner, idInput.parse(id), await body(request, admin.userInput));
        return json({ ok: true });
      }
      case 'models': {
        await admin.updateModel(owner, z.enum(tiers).parse(id), await body(request, admin.modelInput));
        return json({ ok: true });
      }
      case 'budget': {
        if (id === 'service') {
          const { paused } = await body(request, z.object({ paused: z.boolean() }).strict());
          await admin.setModelServicePaused(owner, paused);
          return json({ ok: true });
        }
        await admin.editGrant(owner, await body(request, admin.grantInput));
        notifyAfter();
        return json({ ok: true });
      }
      case 'domains': {
        await admin.saveDomain(owner, await body(request, admin.domainInput));
        return json({ ok: true });
      }
      case 'library': {
        const { enabled } = await body(request, z.object({ enabled: z.boolean() }));
        await admin.toggleSource(owner, id ?? '', enabled);
        return json({ ok: true });
      }
      case 'reports': {
        if (!env.demo) throw new Fault(404, 'Page not found.');
        const { day } = await body(request, z.object({ day: dayInput }));
        return json(await refreshReport(day));
      }
    }
  }
  throw new Fault(404, 'Page not found.');
}

async function dispatch(request: Request, context: Context, method: 'GET' | 'POST') {
  try {
    checkHost(request);
    const { path = [] } = await context.params;
    if (path.length > 3) throw new Fault(404, 'Page not found.');
    return await (method === 'GET' ? show : perform)(request, path);
  } catch (error) {
    if (error instanceof Fault) return json({ error: error.message }, error.status);
    if (error instanceof z.ZodError) return json({ error: 'Check the submitted values.' }, 400);
    console.error('Academic Assistant request failed.', error instanceof Error ? error.name : 'Unknown error');
    return json({ error: 'The assistant is temporarily unavailable. Please try again.' }, 500);
  }
}
export async function GET(request: Request, context: Context) { return dispatch(request, context, 'GET'); }
export async function POST(request: Request, context: Context) { return dispatch(request, context, 'POST'); }
