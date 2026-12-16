-- Enable Supabase Cron and pg_net in the project's dashboard, then run as the project owner.
-- Put the public HTTPS origin and a distinct, random 32+ character job secret in Supabase Vault.
-- Use the names academic_assistant_origin and academic_assistant_job_secret.
-- Set the same secret as ACADEMIC_JOB_SECRET in the host configuration.
select cron.schedule(
  'academic-assistant-tasks',
  '*/30 * * * *',
  $job$
    select net.http_post(
      url := rtrim((select decrypted_secret from vault.decrypted_secrets
        where name = 'academic_assistant_origin' limit 1), '/') || '/api/assistant/jobs',
      headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer ' ||
        (select decrypted_secret from vault.decrypted_secrets
          where name = 'academic_assistant_job_secret' limit 1)),
      body := '{}'::jsonb,
      timeout_milliseconds := 60000
    );
  $job$
);
