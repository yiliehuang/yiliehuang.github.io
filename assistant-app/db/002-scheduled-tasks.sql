-- Run as the project owner after adding academic_assistant_origin and
-- academic_assistant_job_secret to Supabase Vault. The database uses UTC.
create extension if not exists pg_cron;
create extension if not exists http with schema extensions;

select cron.schedule(
  'academic-assistant-tasks',
  '*/30 * * * *',
  $job$
  do $task$
  declare
    utc_now timestamp := now() at time zone 'UTC';
    yesterday date := (now() at time zone 'Asia/Hong_Kong')::date - 1;
    origin text;
    job_secret text;
    result integer;
  begin
    -- Wake the host at 08:00 Hong Kong time. Other checks stay in PostgreSQL
    -- unless a notification, unfinished report or funded grant needs attention.
    if date_trunc('hour', utc_now) <> date_trunc('day', utc_now)
        or extract(minute from utc_now) >= 30 then
      if not exists (select 1 from academic.outbox where sent_at is null
          and available_at <= now() and attempts < 3 and (expires_at is null or expires_at > now()))
        and not (extract(hour from utc_now)::int % 6 = 0 and extract(minute from utc_now) < 30
          and exists (select 1 from academic.grants where now() >= starts_at and now() < ends_at
            and reconciled_at <= now() - interval '5 hours'))
        and not (extract(hour from utc_now) < 16 and exists (
          select 1 from academic.messages where created_at >= (yesterday::timestamp at time zone 'Asia/Hong_Kong')
            and created_at < ((yesterday+1)::timestamp at time zone 'Asia/Hong_Kong') and content <> ''
        ) and not exists (select 1 from academic.reports where day_key = yesterday and state = 'ready'))
      then return;
      end if;
    end if;

    select decrypted_secret into strict origin from vault.decrypted_secrets where name = 'academic_assistant_origin';
    select decrypted_secret into strict job_secret from vault.decrypted_secrets where name = 'academic_assistant_job_secret';
    if origin !~ '^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$' or length(job_secret) < 32 then
      raise exception 'Invalid Ask Me job configuration';
    end if;
    perform set_config('http.curlopt_timeout_ms', '95000', true);
    perform set_config('http.curlopt_connecttimeout_ms', '10000', true);
    -- Send directly over HTTPS. Only the response status is retained.
    select status into result from extensions.http((
      'POST', rtrim(origin, '/') || '/api/assistant/jobs',
      array[extensions.http_header('Authorization', 'Bearer ' || job_secret)],
      'application/json', '{}'
    )::extensions.http_request);
    if result is null or result < 200 or result >= 300 then
      raise exception 'Ask Me maintenance returned HTTP %', result;
    end if;
  end
  $task$;
  $job$
);
