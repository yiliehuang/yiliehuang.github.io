import { type Db, runDb } from './db';
import { canCallModel, env } from './env';
import { Fault, publicUrl } from './http';
import { dayKey, money, type Model, type Profile, effectivePolicy, type Tier, type Totals } from './shared';
import { queueMail } from './mail';

export type Grant = {
  id: string; starts_at: Date | string; ends_at: Date | string;
  grant_micro: number | string; other_micro: number | string; reconciled_at: Date | string;
  halt_reason: string | null;
};
export type Meter = { billedMicro: number; heldMicro: number };
export type Usage = { input: number; output: number; reasoning: number; search: number; micro: number };
export type Reservation = { id: string; model: Model; maxOutput: number; maxMicro: number; maxTokens: number };
export const searchInputLimit = 2048;
export const searchBillableTokens = 8000;
export const searchOutputLimit = 720;
const searchCharge = 10_000;
export const searchPrices = { input_rate: 400_000, output_rate: 1_600_000 };
export const searchReserveMicro = searchCharge + tokensCost(searchInputLimit + searchBillableTokens, searchOutputLimit, searchPrices);
export const searchReserveTokens = searchInputLimit + searchBillableTokens + searchOutputLimit;

export function tokensCost(input: number, output: number, rates: Pick<Model, 'input_rate' | 'output_rate'>) {
  return Math.ceil((input * rates.input_rate + output * rates.output_rate) / 1_000_000);
}
export function actualSearchCost(input: number, output: number, calls: number) {
  return searchCharge * calls + tokensCost(input + calls * searchBillableTokens, output, searchPrices);
}
export function spendLimit(grant: Grant) { return Math.floor(Number(grant.grant_micro) * 95 / 100); }
const costsUnavailable = 'The organization cost check could not be verified.';
function fundingConfirmed(grant: Grant) {
  const age = Date.now() - new Date(grant.reconciled_at).getTime();
  return !grant.halt_reason && (env.demo || (age >= -60_000 && age < 24 * 3600_000));
}

async function ownerPaused(db: Db) {
  const [service] = await db.query<{ paused: boolean }>('select paused from academic.model_service where singleton for share');
  return service?.paused !== false;
}

export async function currentGrant(db: Db, lock = false) {
  return (await db.query<Grant>(`select * from academic.grants
    where starts_at <= now() and ends_at > now()
    order by starts_at desc limit 1 ${lock ? 'for update' : ''}`))[0];
}
export async function meterFor(db: Db, grant: Grant): Promise<Meter> {
  const [meter] = await db.query<{ billed: string; held: string }>(`select
    coalesce(sum(case when state in ('settled','uncertain') then charged_micro
      when created_at <= now()-interval '12 minutes' then max_micro else 0 end),0) billed,
    coalesce(sum(case when state='held' and created_at > now()-interval '12 minutes' then max_micro else 0 end),0) held
    from academic.runs where grant_id=$1`, [grant.id]);
  return { billedMicro: Number(meter.billed) + Number(grant.other_micro), heldMicro: Number(meter.held) };
}
export async function notifyThresholds(db: Db, grant: Grant, billed: number) {
  const grantMicro = Number(grant.grant_micro);
  for (const threshold of [20, 10, 5]) {
    if (billed < Math.floor(grantMicro * (100 - threshold) / 100)) continue;
    const inserted = await db.query('insert into academic.alerts values ($1,$2,now()) on conflict do nothing returning threshold',
      [grant.id, threshold]);
    if (!inserted.length) continue;
    await queueMail(db, 'credits-' + grant.id + '-' + threshold, env.ownerEmail,
      threshold === 5 ? 'Ask Me model service paused' : 'Ask Me credit alert · ' + threshold + '% remaining',
      ['The estimated remaining API grant reached ' + threshold + '%. Current estimate: ' + money(Math.max(0, grantMicro - billed)) + '.',
        threshold === 5 ? 'New model calls are paused. Chat history and administration remain available.' : 'Review usage and the current grant in the dashboard.',
        publicUrl('/admin?view=budget')]);
  }
}
export async function totals(db: Db, profile: string, on?: string, grant?: string): Promise<Totals> {
  const [raw] = await db.query<Record<keyof Totals, string>>(`select count(*) questions,
    count(*) filter(where tier='deep') deep,
    coalesce(sum(input_tokens+output_tokens),0) tokens,
    coalesce(sum(greatest(0,max_tokens-input_tokens-output_tokens)) filter(where state<>'settled'),0) "reservedTokens",
    coalesce(sum(input_tokens),0) input, coalesce(sum(output_tokens),0) output,
    coalesce(sum(reasoning_tokens),0) reasoning, coalesce(sum(search_calls),0) search,
    coalesce(sum(case when state='held' then max_micro else charged_micro end),0) micro
    from academic.runs where profile_id=$1 and purpose='chat'
      and ($2::date is null or day_key=$2) and ($3::uuid is null or grant_id=$3)`,
    [profile, on ?? null, grant ?? null]);
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Number(v)])) as Totals;
}
export async function modelFor(db: Db, tier: Tier): Promise<Model> {
  const [model] = await db.query<Model>('select * from academic.models where tier=$1', [tier]);
  if (!model) throw new Fault(503, 'This model is unavailable.');
  return model;
}
export function measureInput(instructions: string, input: { content: string }[]) {
  return 512 + Buffer.byteLength(instructions) + input.reduce((n, m) => n + 32 + Buffer.byteLength(m.content), 0);
}

type Reserve = {
  id: string; profile?: Profile; purpose: 'chat' | 'report'; tier: Tier; conversation?: string;
  model: Model; inputUpper: number; useSearch: boolean; outputLimit?: number;
};

export async function reserve(db: Db, request: Reserve): Promise<Reservation> {
  if (!canCallModel()) throw new Fault(503, 'Model service is paused until the grant-only setup is confirmed.');
  if (await ownerPaused(db)) throw new Fault(503, 'Ask Me is paused. Your chat history is available.');
  const grant = await currentGrant(db, true);
  if (!grant || new Date(grant.ends_at).getTime() - Date.now() < 8 * 60_000) throw new Fault(503, 'Model service is paused while the next API grant is verified.');
  if (!fundingConfirmed(grant)) throw new Fault(503, 'Model service is paused while the grant balance is verified.');
  const meter = await meterFor(db, grant);
  const available = spendLimit(grant) - meter.billedMicro - meter.heldMicro;
  if (available <= 0) throw new Fault(503, 'Model service is paused at the shared credit limit. You can still read your history.');
  const currentDay = dayKey();
  let allowedTokens = Infinity;
  let allowedMicro = available;
  if (request.profile) {
    const actor = request.profile;
    const [fresh] = await db.query<Profile>('select * from academic.profiles where id=$1 for update', [actor.id]);
    if (!fresh || fresh.state !== 'active') throw new Fault(403, 'This account is not active.');
    const policy = effectivePolicy(fresh.category, fresh.policy);
    if (!policy.models.includes(request.tier) || (request.useSearch && !policy.web)) throw new Fault(403, 'This option is not enabled for your account.');
    const daily = await totals(db, actor.id, currentDay);
    if (policy.questions !== null && daily.questions >= policy.questions) throw new Fault(429, 'Your daily question limit has been reached.');
    if (request.tier === 'deep' && policy.deep !== null && daily.deep >= policy.deep) throw new Fault(429, 'Your daily Deep Research limit has been reached.');
    if (policy.tokens !== null) allowedTokens = policy.tokens - daily.tokens - daily.reservedTokens;
    if (policy.cycleMicro !== null) {
      const cycle = await totals(db, actor.id, undefined, grant.id);
      allowedMicro = Math.min(available, policy.cycleMicro - cycle.micro);
    }
    const [running] = await db.query("select id from academic.runs where profile_id=$1 and state='held' and created_at>now()-interval '12 minutes' limit 1", [actor.id]);
    if (running) throw new Fault(409, 'You already have a reply in progress.');
  }

  const inputCost = tokensCost(request.inputUpper, 0, request.model) + (request.useSearch ? searchReserveMicro : 0);
  const tokenRoom = allowedTokens - request.inputUpper - (request.useSearch ? searchReserveTokens : 0);
  const costRoom = Math.floor((allowedMicro - inputCost) * 1_000_000 / request.model.output_rate);
  const maxOutput = Math.min(request.outputLimit ?? request.model.output_ceiling, request.model.output_ceiling,
    tokenRoom, costRoom);
  if (request.inputUpper > request.model.input_ceiling || maxOutput < 384) {
    throw new Fault(429, 'The remaining tokens or credits are too low for this request. Try a shorter prompt, a lower tier or turning off web search.');
  }
  const maxMicro = tokensCost(request.inputUpper, maxOutput, request.model) + (request.useSearch ? searchReserveMicro : 0);
  const maxTokens = request.inputUpper + maxOutput + (request.useSearch ? searchReserveTokens : 0);
  const held = await db.query(`insert into academic.runs (id,grant_id,profile_id,conversation_id,purpose,tier,day_key,state,max_tokens,max_micro)
    values ($1,$2,$3,$4,$5,$6,$7,'held',$8,$9) on conflict (id) do nothing returning id`,
    [request.id, grant.id, request.profile?.id ?? null, request.conversation ?? null, request.purpose, request.tier, currentDay, maxTokens, maxMicro]);
  if (!held.length) throw new Fault(409, 'This request was already accepted. Open the conversation to check its status.');
  return { id: request.id, model: request.model, maxOutput, maxMicro, maxTokens };
}
export async function settle(db: Db, booking: Reservation, usage: Usage | null, partial?: Usage) {
  const [run] = await db.query<{ grant_id: string }>('select grant_id from academic.runs where id=$1', [booking.id]);
  if (!run) return;
  const [grant] = await db.query<Grant>('select * from academic.grants where id=$1 for update', [run.grant_id]);
  const reported = usage ?? partial;
  const charged = usage?.micro ?? Math.max(booking.maxMicro, partial?.micro ?? 0);
  await db.query(`update academic.runs set state=$2, input_tokens=$3, output_tokens=$4,
    reasoning_tokens=$5,search_calls=$6,charged_micro=$7,settled_at=now() where id=$1 and state='held'`,
    [booking.id, usage ? 'settled' : 'uncertain', reported?.input ?? 0, reported?.output ?? 0,
      reported?.reasoning ?? 0, reported?.search ?? 0, charged]);
  if (charged > booking.maxMicro) {
    // An unexpected provider charge invalidates the estimate for this period. Keep the service closed.
    await haltGrant(db, grant.id, 'Provider usage exceeded the reserved cost.');
  }
  const meter = await meterFor(db, grant);
  await notifyThresholds(db, grant, meter.billedMicro);
}

export async function checkHold(booking: Reservation) {
  await runDb(async db => {
    if (await ownerPaused(db)) throw new Fault(503, 'Ask Me is paused.');
    const grant = await currentGrant(db, true);
    const [held] = grant ? await db.query(`select id from academic.runs
      where id=$1 and grant_id=$2 and state='held' and created_at>now()-interval '12 minutes'`,
      [booking.id, grant.id]) : [];
    if (!canCallModel() || !grant || !held || !fundingConfirmed(grant) ||
      new Date(grant.ends_at).getTime() - Date.now() < 7 * 60_000) throw new Fault(503, 'Model service is paused.');
    const meter = await meterFor(db, grant);
    if (meter.billedMicro + meter.heldMicro > spendLimit(grant)) throw new Fault(503, 'Model service is paused at the shared credit limit.');
  });
}

export async function budgetView(db: Db) {
  const pausedByOwner = await ownerPaused(db);
  const grant = await currentGrant(db);
  if (!grant) return { grant: null, pausedByOwner, available: 0, remaining: 0, billedMicro: 0, heldMicro: 0, enabled: false };
  const meter = await meterFor(db, grant);
  return {
    grant, pausedByOwner, ...meter, remaining: Math.max(0, Number(grant.grant_micro) - meter.billedMicro),
    available: Math.max(0, spendLimit(grant) - meter.billedMicro - meter.heldMicro),
    enabled: !pausedByOwner && canCallModel() && fundingConfirmed(grant) && meter.billedMicro + meter.heldMicro < spendLimit(grant) &&
      new Date(grant.ends_at).getTime() - Date.now() >= 8 * 60_000,
  };
}

export async function haltGrant(db: Db, id: string, reason: string) {
  const updated = await db.query('update academic.grants set halt_reason=$2 where id=$1 and (halt_reason is null or halt_reason=$3) returning id',
    [id, reason, costsUnavailable]);
  if (updated.length) await queueMail(db, 'billing-paused-' + id, env.ownerEmail, 'Ask Me billing review required',
    [reason, 'New model requests are paused.', publicUrl('/admin?view=budget')]);
}

export async function reconcileCosts() {
  if (env.demo || !env.costs) return;
  const grant = await runDb(db => currentGrant(db));
  if (!grant) return;
  const checkedAt = new Date().toISOString();
  const start = Math.floor(new Date(grant.starts_at).getTime() / 1000);
  const params = new URLSearchParams({ start_time: String(start), limit: '31', bucket_width: '1d' });
  let micro = 0;
  const seenPages = new Set<string>();
  try {
    do {
      const response = await fetch('https://api.openai.com/v1/organization/costs?' + params, {
        headers: { Authorization: 'Bearer ' + env.costs }, signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw Error('Cost service unavailable');
      const page = await response.json() as {
        data: { results: { amount: { value: number; currency: string } }[] }[];
        has_more: boolean; next_page: string | null;
      };
      for (const bucket of page.data) for (const entry of bucket.results) {
        if (entry.amount.currency.toLowerCase() !== 'usd' || !Number.isFinite(entry.amount.value)) throw Error('Unrecognized cost');
        micro += Math.ceil(Math.max(0, entry.amount.value) * 1_000_000);
      }
      if (page.has_more === false) break;
      if (page.has_more !== true || !page.next_page || seenPages.has(page.next_page)) throw Error('Incomplete cost report');
      seenPages.add(page.next_page);
      params.set('page', page.next_page);
    } while (true);
  } catch {
    await runDb(async db => {
      const changed = await db.query(`update academic.grants set halt_reason=$2, reconciled_at=$3
        where id=$1 and (halt_reason is null or halt_reason=$2) and reconciled_at <= $3 returning id`,
        [grant.id, costsUnavailable, checkedAt]);
      if (changed.length) await queueMail(db, 'costs-unavailable-' + grant.id, env.ownerEmail,
        'Ask Me cost check unavailable', [costsUnavailable, 'Model calls are paused until a successful check.', publicUrl('/admin?view=budget')]);
    });
    return;
  }
  await runDb(async db => {
    const active = await currentGrant(db, true);
    if (active?.id !== grant.id || new Date(active.reconciled_at).getTime() > Date.parse(checkedAt)) return;
    const before = await meterFor(db, active);
    const extra = Math.max(Number(active.other_micro), micro - (before.billedMicro - Number(active.other_micro)));
    await db.query(`update academic.grants set other_micro=$2, reconciled_at=$3,
      halt_reason=case when halt_reason=$4 then null else halt_reason end where id=$1`,
      [active.id, extra, checkedAt, costsUnavailable]);
    active.other_micro = extra;
    await notifyThresholds(db, active, (await meterFor(db, active)).billedMicro);
  });
}
