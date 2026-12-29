import { z } from 'zod';
import { audit, insertDomains, runDb } from './db';
import { designatedOwner } from './auth';
import { budgetView, currentGrant, meterFor, notifyThresholds, totals } from './budget';
import { env } from './env';
import { Fault } from './http';
import { knownSource, sourceCatalog } from './library';
import { categories, dayKey, defaults, hongKongDollars, microUsdFromHkd, tiers, type Model, type Profile } from './shared';

const count = z.number().int().min(0).nullable();
export const policyInput = z.object({
  models: z.array(z.enum(tiers)).max(4).optional(), defaultTier: z.enum(tiers).optional(),
  questions: count.optional(), tokens: count.optional(), deep: count.optional(), cycleMicro: count.optional(),
  web: z.boolean().optional(),
}).strict();
export const userInput = z.object({
  category: z.enum(categories), policy: policyInput, state: z.enum(['active', 'paused', 'invited']),
});
export const modelInput = z.object({
  model_id: z.string().trim().regex(/^gpt-[a-z0-9.-]{2,70}$/),
  effort: z.enum(['off','low','medium','high','xhigh','max']),
  input_rate: z.number().int().min(100_000).max(1_000_000_000),
  output_rate: z.number().int().min(100_000).max(1_000_000_000),
  input_ceiling: z.number().int().min(2_000).max(100_000),
  output_ceiling: z.number().int().min(512).max(32_000),
}).refine(value => value.output_rate >= value.input_rate, 'Output pricing must be at least the input pricing.');
export const grantInput = z.object({
  starts: z.iso.datetime(), ends: z.iso.datetime(), amount: z.number().positive(),
  remaining: z.number().min(0), currency: z.enum(['USD', 'HKD']).optional(), confirmed: z.literal(true),
}).refine(value => value.remaining <= value.amount && value.amount <= (value.currency === 'HKD' ? hongKongDollars(500_000_000) : 500),
  'Check the grant amount and remaining balance.');
const domainPattern = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export const domainInput = z.object({ domain: z.string().trim().toLowerCase().regex(domainPattern), institution: z.string().trim().min(2).max(120) });
const consumer = /(?:^|\.)(?:gmail\.com|outlook\.com|hotmail\.com|yahoo\.com|icloud\.com|proton\.me|qq\.com|163\.com|example\.com)$/;
const floors: Record<string, [number, number]> = {
  'gpt-6-luna': [100_000, 500_000],
  'gpt-6.2-sol': [2_000_000, 10_000_000],
  'gpt-6.3-astra': [8_000_000, 40_000_000],
};

export async function overview() {
  return runDb(async db => {
    const budget = await budgetView(db);
    const [stats] = await db.query(`select
      (select count(*)::int from academic.applications where state='pending') pending,
      (select count(*)::int from academic.profiles where state='active' and category<>'owner') active,
      (select count(*)::int from academic.conversations) conversations,
      (select count(*)::int from academic.runs where purpose='chat' and day_key=$1) questions`, [dayKey()]);
    return { budget, ...stats };
  });
}
export async function usageAndBudget() {
  return runDb(async db => {
    const budget = await budgetView(db);
    if (!budget.grant) return { ...budget, tokens: null };
    const [row] = await db.query(`select coalesce(sum(input_tokens),0) as input,
      coalesce(sum(output_tokens),0) as output,
      coalesce(sum(greatest(0,max_tokens-input_tokens-output_tokens)) filter(where state<>'settled'),0) as reserved
      from academic.runs where grant_id=$1`, [budget.grant.id]);
    return { ...budget, tokens: { input: Number(row.input), output: Number(row.output), reserved: Number(row.reserved) } };
  });
}
export async function requests() {
  return runDb(db => db.query(`select id,email,name,institution,state,verified_at from academic.applications
    where state in ('pending','approved','rejected') order by (state='pending') desc,verified_at desc limit 250`));
}
export async function allUsers(summaryOnly = false, id?: string) {
  return runDb(async db => {
    const rows = await db.query<Profile & { created_at: string; password_set: boolean }>(`select p.id,p.auth_id,p.email,p.name,p.category,p.state,p.policy,p.created_at,
      case when $2::boolean then exists (select from academic.demo_credentials d where d.profile_id=p.id)
        else p.auth_id is not null and p.state<>'invited' end as password_set
      from academic.profiles p where p.category <> 'owner' and ($1::uuid is null or p.id=$1) order by p.name,p.id`, [id ?? null, env.demo]);
    const users = rows.map(row => {
      const { auth_id, ...user } = row;
      const personal = designatedOwner(row);
      if (personal && user.category === 'collaborator') {
        for (const key of ['questions', 'tokens', 'deep', 'cycleMicro'] as const) {
          const limit = user.policy[key];
          if (limit === null || (limit !== undefined && limit > defaults.owner[key]!)) delete user.policy[key];
        }
      }
      return { ...user, personal };
    });
    if (id && !users.length) throw new Fault(404, 'Account not found.');
    if (summaryOnly) return users;
    const grant = await currentGrant(db);
    return Promise.all(users.map(async user => ({
      ...user, today: await totals(db, user.id, dayKey()),
      cycle: grant ? await totals(db, user.id, undefined, grant.id) : null,
      lifetime: await totals(db, user.id),
    })));
  });
}
export async function updateUser(admin: Profile, id: string, value: z.infer<typeof userInput>) {
  await runDb(async db => {
    const [before] = await db.query<Profile>("select * from academic.profiles where id=$1 and category<>'owner' for update", [id]);
    if (!before) throw new Fault(404, 'Account not found.');
    if (designatedOwner(before) && value.category === 'collaborator') {
      for (const key of ['questions', 'tokens', 'deep', 'cycleMicro'] as const) {
        const limit = value.policy[key];
        if (limit === null || (limit !== undefined && limit > defaults.owner[key]!)) {
          throw new Fault(400, 'Personal limits cannot exceed twice the collaborator defaults.');
        }
      }
    }
    if ((before.state === 'invited') !== (value.state === 'invited')) throw new Fault(400, 'The visitor must complete the setup link to activate this account.');
    await db.query('update academic.profiles set category=$2,policy=$3,state=$4 where id=$1',
      [id, value.category, JSON.stringify(value.policy), value.state]);
    if (value.state === 'paused') await db.query("delete from academic.sessions where profile_id=$1 and portal='member'", [id]);
    await audit(db, admin.id, 'user.update', id);
  });
}
export async function conversations(query: string) {
  return runDb(db => db.query(`select c.id,c.title,c.updated_at,p.name,p.email,p.id as owner_id,p.category
    from academic.conversations c join academic.profiles p on p.id=c.owner_id
    where $1='' or position(lower($1) in lower(p.name||' '||p.email||' '||c.title))>0 or exists (
      select 1 from academic.messages m where m.conversation_id=c.id and position(lower($1) in lower(m.content))>0)
    order by p.name,c.updated_at desc limit 500`, [query]));
}
export async function listModels() { return runDb(db => db.query<Model>('select * from academic.models')); }
export async function updateModel(admin: Profile, tier: string, value: z.infer<typeof modelInput>) {
  const floorKey = Object.keys(floors).find(key => value.model_id === key || value.model_id.startsWith(key + '-'));
  if (floorKey) {
    const [input, output] = floors[floorKey];
    if (value.input_rate < input || value.output_rate < output) throw new Fault(400, 'Enter rates at or above the standard published price.');
  }
  await runDb(async db => {
    await db.query(`update academic.models set model_id=$2,effort=$3,input_rate=$4,output_rate=$5,input_ceiling=$6,
      output_ceiling=$7 where tier=$1`, [tier, value.model_id, value.effort, value.input_rate, value.output_rate, value.input_ceiling, value.output_ceiling]);
    await audit(db, admin.id, 'model.update', tier);
  });
}
export async function setModelServicePaused(admin: Profile, paused: boolean) {
  await runDb(async db => {
    const changed = await db.query('update academic.model_service set paused=$1 where singleton and paused<>$1 returning paused', [paused]);
    if (changed.length) await audit(db, admin.id, paused ? 'service.pause' : 'service.resume');
  });
}

export async function editGrant(admin: Profile, value: z.infer<typeof grantInput>) {
  const start = new Date(value.starts), end = new Date(value.ends);
  const toMicro = value.currency === 'HKD' ? microUsdFromHkd : (usd: number) => Math.floor(usd * 1_000_000);
  const amount = toMicro(value.amount);
  const remaining = toMicro(value.remaining);
  if (end <= new Date() || end <= start || start > new Date() || end.getTime()-start.getTime() > 32*86400_000 || remaining > amount || amount < 1) {
    throw new Fault(400, 'Enter the current grant’s exact start, expiry, amount and remaining balance.');
  }
  if (!env.demo && (!env.giftOnly || !env.openai)) throw new Fault(503, 'Confirm grant-only billing in the host configuration before recording a live grant.');
  await runDb(async db => {
    await db.query('select pg_advisory_xact_lock(8237142)');
    let grant = await currentGrant(db, true);
    if (grant && (new Date(grant.starts_at).getTime() !== start.getTime() || new Date(grant.ends_at).getTime() !== end.getTime())) {
      throw new Fault(409, 'The current verified grant is still active. Its dates cannot overlap another grant.');
    }
    if (!grant) {
      const [overlap] = await db.query("select id from academic.grants where starts_at<$2 and ends_at>$1 limit 1", [value.starts, value.ends]);
      if (overlap) throw new Fault(409, 'The grant dates overlap another recorded grant.');
      await db.query('insert into academic.grants (starts_at,ends_at,grant_micro,other_micro) values ($1,$2,$3,$4)',
        [value.starts, value.ends, amount, amount - remaining]);
    } else {
      if (Number(grant.grant_micro) !== amount) throw new Fault(400, 'The active grant amount is fixed. Enter only the confirmed remaining balance.');
      const meter = await meterFor(db, grant);
      const conservative = Math.max(Number(grant.other_micro), amount - remaining - (meter.billedMicro - Number(grant.other_micro)));
      await db.query('update academic.grants set other_micro=$2,reconciled_at=now(),halt_reason=null where id=$1',
        [grant.id, conservative]);
    }
    grant = await currentGrant(db, true);
    if (!grant) throw new Fault(409, 'No current grant was recorded.');
    await audit(db, admin.id, 'grant.reconcile', grant.id);
    await notifyThresholds(db, grant, (await meterFor(db, grant)).billedMicro);
  });
}
export async function domainRecords() {
  return runDb(async db => {
    await insertDomains(db);
    return db.query('select domain,institution from academic.domains order by institution,domain');
  });
}
export async function saveDomain(admin: Profile, value: z.infer<typeof domainInput>) {
  if (consumer.test(value.domain) || ['edu', 'ac.uk', 'edu.hk', 'edu.cn'].includes(value.domain)) throw new Fault(400, 'Enter an institution’s actual email domain.');
  await runDb(async db => {
    await db.query('insert into academic.domains values ($1,$2) on conflict (domain) do update set institution=excluded.institution', [value.domain, value.institution]);
    await audit(db, admin.id, 'domain.update', value.domain);
  });
}
export async function listPublicSources() { return runDb(sourceCatalog); }
export async function toggleSource(admin: Profile, id: string, enabled: boolean) {
  if (!knownSource(id)) throw new Fault(404, 'Public source not found.');
  await runDb(async db => {
    await db.query(`insert into academic.source_controls values ($1,$2)
      on conflict (source_id) do update set enabled=excluded.enabled`, [id, enabled]);
    await audit(db, admin.id, 'source.update', id);
  });
}
