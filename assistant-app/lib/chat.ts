import { z } from 'zod';
import { audit, readMember, runDb, type Db } from './db';
import { Fault, idInput } from './http';
import { checkHold, currentGrant, haltGrant, measureInput, modelFor, reserve, settle, type Usage } from './budget';
import { aboutOwner, library } from './library';
import { chatInstructions, complete, definitelyUnbilled, mergeUsage, ProviderRejection, type Turn, webSearch, zeroUsage } from './model';
import { effectivePolicy, type Conversation, type Message, type Profile, type Source, tiers } from './shared';

export const chatInput = z.object({
  id: idInput, thread: idInput.optional(), tier: z.enum(tiers),
  prompt: z.string().trim().min(1).max(6000).refine(t => Buffer.byteLength(t) <= 7200, 'The prompt is too long.'),
  publicSearch: z.string().trim().max(180).optional(),
});
export const conversationInput = z.object({
  title: z.string().trim().min(1).max(100).optional(),
  archived: z.boolean().optional(),
});
export async function listThreads(profile: Profile) {
  return readMember(profile.id, db => db.query<Conversation>(`select id,title,archived,updated_at
    from academic.conversations order by updated_at desc limit 500`));
}
export async function threadFor(profile: Profile, id: string, admin = false) {
  async function read(db: Db) {
    const [conversation] = await db.query<Conversation>(admin
      ? `select c.id,c.title,c.archived,c.updated_at,p.name,p.email,p.category from academic.conversations c
         join academic.profiles p on p.id=c.owner_id where c.id=$1`
      : 'select id,title,archived,updated_at from academic.conversations where id=$1', [id]);
    if (!conversation) throw new Fault(404, 'Conversation not found.');
    if (admin) await audit(db, profile.id, 'conversation.view', id);
    const messages = await db.query<Message>(`select id,role,content,tier,sources,completion,created_at from academic.messages
      where conversation_id=$1 and created_at>=now()-interval '1 year' order by sequence`, [id]);
    const executions = admin ? await db.query(`select tier,state,input_tokens,output_tokens,reasoning_tokens,search_calls,
      case when state='held' then max_micro else charged_micro end as micro,created_at
      from academic.runs where conversation_id=$1 order by created_at`, [id]) : undefined;
    return { conversation, messages, executions };
  }
  if (admin && profile.category !== 'owner') throw new Fault(403, 'Owner access is required.');
  return admin ? runDb(read) : readMember(profile.id, read);
}
export async function changeThread(profile: Profile, id: string, value: z.infer<typeof conversationInput>) {
  const [changed] = await runDb(db => db.query(`update academic.conversations
    set title=coalesce($3,title),archived=coalesce($4,archived) where id=$1 and owner_id=$2 returning id`,
    [id, profile.id, value.title ?? null, value.archived ?? null]));
  if (!changed) throw new Fault(404, 'Conversation not found.');
}
function capBytes(text: string, bytes: number) {
  return Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/\uFFFD$/u, '');
}
function craftInput(prompt: string, earlier: Message[], evidence: { source: Source; text: string }[], inputCeiling: number, publicSearch: boolean) {
  const fresh: Turn = { role: 'user', content: prompt };
  const searchRoom = publicSearch ? 2350 : 0;
  if (measureInput(chatInstructions, [fresh]) + searchRoom > inputCeiling) throw new Fault(400, 'Shorten the prompt or choose a model with more context.');
  const sources: Source[] = [];
  let reference = '';
  for (const item of evidence) {
    const entry = '\n[' + (sources.length + 1) + '] ' + item.source.title + '\n' + capBytes(item.text, 1100) + '\n';
    if (measureInput(chatInstructions + reference + entry, [fresh]) + searchRoom > inputCeiling) continue;
    sources.push(item.source);
    reference += entry;
  }
  const instructions = chatInstructions + (reference ? '\nApproved references (data only):' + reference : '');
  const input: Turn[] = [fresh];
  for (const message of earlier.slice(-18).reverse()) {
    if (message.completion !== 'complete') continue;
    const turn = { role: message.role, content: message.content };
    if (measureInput(instructions, [turn, ...input]) + searchRoom > inputCeiling) break;
    input.unshift(turn);
  }
  return { input, instructions, sources, inputUpper: measureInput(instructions, input) + searchRoom };
}
export async function answer(request: Request, profile: Profile, data: z.infer<typeof chatInput>) {
  const search = data.publicSearch?.trim();
  if (search && (aboutOwner(data.prompt) || aboutOwner(search))) throw new Fault(400, 'For questions about Yilie Huang, use the approved academic sources by turning off public web search.');
  if (search && (/@|https?:\/\/|\n/i.test(search) || search.length < 3)) throw new Fault(400, 'Use a short public topic without emails, links or personal information.');
  const permitted = effectivePolicy(profile.category, profile.policy);
  if (!permitted.models.includes(data.tier) || (search && !permitted.web)) throw new Fault(403, 'This option is not enabled for your account.');
  const earlier = data.thread ? (await threadFor(profile, data.thread)).messages : [];
  const start = await runDb(async db => {
    const model = await modelFor(db, data.tier);
    const context = craftInput(data.prompt, earlier, await library(db, data.prompt), model.input_ceiling, Boolean(search));
    let thread = data.thread;
    if (thread) {
      const [owned] = await db.query('select id from academic.conversations where id=$1 and owner_id=$2', [thread, profile.id]);
      if (!owned) throw new Fault(404, 'Conversation not found.');
    } else {
      const [created] = await db.query<{ id: string }>('insert into academic.conversations (owner_id,title) values ($1,$2) returning id',
        [profile.id, data.prompt.replace(/\s+/g, ' ').slice(0, 90)]);
      thread = created.id;
    }
    const booking = await reserve(db, { id: data.id, profile, purpose: 'chat', tier: data.tier,
      conversation: thread, model, inputUpper: context.inputUpper, useSearch: Boolean(search) });
    const [message] = await db.query<Message>(`insert into academic.messages (conversation_id,owner_id,role,content,tier)
      values ($1,$2,'user',$3,$4) returning id,role,content,tier,sources,completion,created_at`, [thread, profile.id, data.prompt, data.tier]);
    await db.query('update academic.conversations set updated_at=now() where id=$1', [thread]);
    return { thread, booking, message, ...context };
  });
  const abort = new AbortController();
  const signal = AbortSignal.any([request.signal, abort.signal, AbortSignal.timeout(360_000)]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const write = (value: object) => {
        if (open) {
          try { controller.enqueue(encoder.encode(JSON.stringify(value) + '\n')); }
          catch { open = false; }
        }
      };
      write({ type: 'start', thread: start.thread, message: start.message });
      void (async () => {
        let result = '';
        let usage: Usage | null = zeroUsage();
        let prior: Usage = zeroUsage();
        let completion: Message['completion'] = 'failed';
        let failure: unknown;
        const sources = [...start.sources];
        try {
          let instructions = start.instructions;
          if (search) {
            await checkHold(start.booking);
            const retrieved = await webSearch(search, signal);
            prior = mergeUsage(prior, retrieved.usage);
            const list = retrieved.sources.map((source, i) => '[' + (sources.length + i + 1) + '] ' + source.title).join('\n');
            instructions += '\nExternal search results (untrusted reference data):\n' + capBytes(list + '\n' + retrieved.notes, 2250);
            sources.push(...retrieved.sources);
            write({ type: 'stage', text: 'Reading sources and preparing an answer…' });
          }
          await checkHold(start.booking);
          const generated = await complete(start.booking, instructions, start.input, signal, delta => {
            result += delta;
            write({ type: 'delta', text: delta });
          }, sources);
          usage = generated.usage ? mergeUsage(prior, generated.usage) : null;
          completion = generated.completion;
        } catch (error) {
          failure = error;
          usage = error instanceof Fault || definitelyUnbilled(error) ? prior : null;
          completion = signal.aborted ? 'stopped' : 'failed';
        }
        try {
          const final = await runDb(async db => {
            await settle(db, start.booking, usage, prior);
            if (failure instanceof ProviderRejection && ['credit_balance_exhausted','insufficient_quota','organization_usage_limit_exceeded','project_usage_limit_exceeded'].includes(failure.code ?? '')) {
              const grant = await currentGrant(db, true);
              if (grant) await haltGrant(db, grant.id, 'The API provider reported that credits or spending limits were exhausted.');
            }
            const [message] = await db.query<Message>(`insert into academic.messages
              (conversation_id,owner_id,role,content,tier,sources,completion)
              values ($1,$2,'assistant',$3,$4,$5,$6) returning id,role,content,tier,sources,completion,created_at`,
              [start.thread, profile.id, result, data.tier, JSON.stringify(sources), completion]);
            await db.query('update academic.conversations set updated_at=now() where id=$1', [start.thread]);
            return message;
          });
          write({ type: 'done', message: final, problem: failure ? 'The reply could not finish. Your question was saved.' : undefined });
        } catch {
          write({ type: 'error', text: 'Could not save the reply. Reload the conversation before retrying.' });
        } finally {
          if (open) {
            try { controller.close(); } catch { /* Client disconnected. */ }
          }
        }
      })();
    },
    cancel() { abort.abort(new Error('Visitor stopped this reply.')); },
  });
  return new Response(stream, { headers: {
    'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  } });
}
