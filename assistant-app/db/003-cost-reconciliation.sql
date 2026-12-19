-- Run as project owner after registering the Usage-read key, project ID and
-- owner email in Supabase Vault. This job does not wake the chat host.
begin;

create extension if not exists pg_cron;
create extension if not exists http with schema extensions;

create or replace function academic.reconcile_api_costs(force_check boolean default false)
returns text
language plpgsql
set search_path = pg_catalog, academic
as $function$
declare
  unavailable constant text := 'The organization cost check could not be verified.';
  openai_costs constant text := 'https://api.openai.com/v1/organization/costs';
  checked_at timestamptz := clock_timestamp();
  grant_before academic.grants%rowtype;
  active academic.grants%rowtype;
  usage_key text;
  site_project text;
  owner_email text;
  origin text;
  endpoint text;
  cursor_value text;
  seen_cursors text[] := '{}';
  response extensions.http_response;
  page jsonb;
  bucket jsonb;
  entry jsonb;
  charge bigint;
  project_cost bigint := 0;
  other_cost bigint := 0;
  local_cost bigint;
  spent bigint;
  threshold int;
  inserted int;
  failed boolean := false;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('ask-me-reconcile-api-costs', 0)) then
    return 'already running';
  end if;
  select * into grant_before from academic.grants
    where starts_at <= checked_at and ends_at > checked_at order by starts_at desc limit 1;
  if not found then return 'no active grant'; end if;
  if grant_before.halt_reason is not null and grant_before.halt_reason <> unavailable then
    return 'owner review required';
  end if;
  if not force_check and grant_before.halt_reason is null
    and grant_before.reconciled_at > checked_at - interval '6 hours' then
    return 'not due';
  end if;
  select decrypted_secret into owner_email from vault.decrypted_secrets
    where name='academic_assistant_owner_email';
  select decrypted_secret into origin from vault.decrypted_secrets
    where name='academic_assistant_origin';

  begin
    select decrypted_secret into strict usage_key from vault.decrypted_secrets
      where name='academic_assistant_openai_usage_key';
    select decrypted_secret into strict site_project from vault.decrypted_secrets
      where name='academic_assistant_openai_project';
    if length(usage_key) < 20 or site_project !~ '^proj_[a-zA-Z0-9_-]+$' then
      raise exception 'Invalid Ask Me cost-check configuration';
    end if;
    if not extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '15000')
        or not extensions.http_set_curlopt('CURLOPT_CONNECTTIMEOUT_MS', '5000') then
      raise exception 'Could not set Ask Me cost-check timeouts';
    end if;

    endpoint := openai_costs || '?group_by=project_id&bucket_width=1d&limit=31&start_time='
      || floor(extract(epoch from grant_before.starts_at))::bigint
      || '&end_time=' || floor(extract(epoch from checked_at))::bigint;
    loop
      select * into response from extensions.http((
        'GET', endpoint || coalesce('&page=' || extensions.urlencode(cursor_value), ''),
        array[extensions.http_header('Authorization', 'Bearer ' || usage_key)], null, null
      )::extensions.http_request);
      if response.status is distinct from 200 then
        raise exception 'OpenAI Costs API returned HTTP %', response.status;
      end if;
      page := response.content::jsonb;
      if jsonb_typeof(page->'data') is distinct from 'array'
        or jsonb_typeof(page->'has_more') is distinct from 'boolean' then
        raise exception 'Invalid OpenAI costs page';
      end if;
      for bucket in select value from jsonb_array_elements(page->'data') loop
        if jsonb_typeof(bucket->'results') is distinct from 'array' then
          raise exception 'Invalid OpenAI costs bucket';
        end if;
        for entry in select value from jsonb_array_elements(bucket->'results') loop
          if lower(entry#>>'{amount,currency}') is distinct from 'usd'
            or jsonb_typeof(entry#>'{amount,value}') is distinct from 'number' then
            raise exception 'Invalid OpenAI cost amount';
          end if;
          charge := ceil(greatest(0, (entry#>>'{amount,value}')::numeric) * 1000000)::bigint;
          if entry->>'project_id' = site_project then
            project_cost := project_cost + charge;
          else
            other_cost := other_cost + charge;
          end if;
        end loop;
      end loop;
      exit when page->'has_more' = 'false'::jsonb;
      cursor_value := nullif(page->>'next_page', '');
      if cursor_value is null or cursor_value = any(seen_cursors)
        or cardinality(seen_cursors) >= 3 then
        raise exception 'Incomplete OpenAI costs pagination';
      end if;
      seen_cursors := array_append(seen_cursors, cursor_value);
    end loop;
  exception when others then
    failed := true;
    -- Log structured status only; provider bodies and request headers may contain secrets.
    raise log 'Ask Me cost check failed (SQLSTATE %, provider HTTP %)', sqlstate, response.status;
  end;

  select * into active from academic.grants
    where starts_at <= clock_timestamp() and ends_at > clock_timestamp()
    order by starts_at desc limit 1 for update;
  if not found or active.id <> grant_before.id or active.reconciled_at > checked_at then
    return 'grant changed during check';
  end if;
  if active.halt_reason is not null and active.halt_reason <> unavailable then
    return 'owner review required';
  end if;

  if failed then
    -- Preserve the last successful check. Short provider failures are retried
    -- while that check is fresh. The model guard independently enforces 24 hours.
    if active.reconciled_at > clock_timestamp() - interval '24 hours'
      and active.halt_reason is null then return 'retry due'; end if;
    update academic.grants set halt_reason=unavailable where id=active.id;
    if owner_email is not null then
      insert into academic.outbox(dedupe, recipient, subject, paragraphs)
      values ('cost-check-expired-' || active.id, owner_email, 'Ask Me paused: cost verification expired',
        jsonb_build_array('The last successful API cost check is over 24 hours old.',
          'New model calls are paused. Automatic checks will continue.', rtrim(origin, '/') || '/admin?view=budget'))
      on conflict (dedupe) do nothing;
    end if;
    return 'paused until verified';
  end if;

  select coalesce(sum(case when state in ('settled','uncertain') then charged_micro
      when created_at <= clock_timestamp()-interval '12 minutes' then max_micro else 0 end),0)
    into local_cost from academic.runs where grant_id=active.id;
  -- Continue counting live reservations in the application. Attribute other
  -- projects (and any unattributed costs) in full before netting our own usage.
  other_cost := greatest(active.other_micro, other_cost + greatest(0, project_cost - local_cost));
  update academic.grants set other_micro=other_cost, reconciled_at=checked_at, halt_reason=null where id=active.id;
  delete from academic.outbox where dedupe='cost-check-expired-' || active.id and sent_at is null and attempts=0;

  if owner_email is not null then
    spent := local_cost + other_cost;
    foreach threshold in array array[20,10,5] loop
      if spent < floor(active.grant_micro::numeric * (100-threshold) / 100) then continue; end if;
      insert into academic.alerts (grant_id, threshold) values (active.id,threshold) on conflict do nothing;
      get diagnostics inserted = row_count;
      if inserted = 0 then continue; end if;
      insert into academic.outbox(dedupe, recipient, subject, paragraphs)
      values ('credits-' || active.id || '-' || threshold, owner_email,
        case when threshold=5 then 'Ask Me model service paused'
          else 'Ask Me credit alert · ' || threshold || '% remaining' end,
        jsonb_build_array('The estimated remaining API grant reached ' || threshold || '%.',
          rtrim(origin, '/') || '/admin?view=budget'))
      on conflict (dedupe) do nothing;
    end loop;
  end if;
  return 'verified';
end;
$function$;

revoke execute on function academic.reconcile_api_costs(boolean)
  from public, anon, authenticated, service_role, academic_service;

select cron.schedule('academic-assistant-cost-reconciliation', '*/10 * * * *',
  'select academic.reconcile_api_costs()');

commit;
