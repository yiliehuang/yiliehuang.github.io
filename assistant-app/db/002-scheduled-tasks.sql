-- Run as the project owner after adding academic_assistant_origin and
-- academic_assistant_job_secret to Supabase Vault. The database uses UTC.
begin;

create extension if not exists pg_cron;
create extension if not exists http with schema extensions;

select cron.schedule(
  'academic-assistant-tasks',
  '*/10 * * * *',
  $job$
  do $task$
  declare
    utc_now timestamp := now() at time zone 'UTC';
    yesterday date := (now() at time zone 'Asia/Hong_Kong')::date - 1;
    origin text;
    job_secret text;
    result integer;
    half_hour boolean := extract(minute from utc_now)::int % 30 = 0;
    daily_check boolean := date_trunc('minute', utc_now) = date_trunc('day', utc_now);
    credit_check_due boolean;
  begin
    -- Retry a missed check before a cold host can go idle again.
    select exists (select 1 from academic.grants where now() >= starts_at and now() < ends_at
      and ((halt_reason is null and reconciled_at <= now() - interval '6 hours')
        or (halt_reason = 'The organization cost check could not be verified.'
          and reconciled_at <= now() - interval '30 minutes')))
      into credit_check_due;

    -- Run the daily check at 08:00 Hong Kong time and retry other due work
    -- every half hour. A healthy, quiet site needs no other wake-ups.
    if not (daily_check or credit_check_due or (half_hour and (
      exists (select 1 from academic.outbox where sent_at is null
          and available_at <= now() and attempts < 3 and (expires_at is null or expires_at > now()))
      or (extract(hour from utc_now) < 16 and exists (
          select 1 from academic.messages where created_at >= (yesterday::timestamp at time zone 'Asia/Hong_Kong')
            and created_at < ((yesterday+1)::timestamp at time zone 'Asia/Hong_Kong') and content <> ''
        ) and not exists (select 1 from academic.reports where day_key = yesterday and state = 'ready'))
    ))) then
      return;
    end if;

    select decrypted_secret into strict origin from vault.decrypted_secrets where name = 'academic_assistant_origin';
    select decrypted_secret into strict job_secret from vault.decrypted_secrets where name = 'academic_assistant_job_secret';
    if origin !~ '^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$' or length(job_secret) < 32 then
      raise exception 'Invalid Ask Me job configuration';
    end if;
    -- Initialize the HTTP extension before setting its timeouts in this backend.
    -- The configuration must be applied before the first request in a cron session.
    if not extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '90000')
        or not extensions.http_set_curlopt('CURLOPT_CONNECTTIMEOUT_MS', '10000') then
      raise exception 'Could not set Ask Me HTTP timeouts';
    end if;
    select status into result from extensions.http((
      'POST', rtrim(origin, '/') || '/api/assistant/jobs',
      array[extensions.http_header('Authorization', 'Bearer ' || job_secret)],
      'application/json', '{}'
    )::extensions.http_request);
    if result is distinct from 202 then
      raise exception 'Ask Me maintenance returned HTTP %', result;
    end if;
  end
  $task$;
  $job$
);

commit;
