begin;

create schema if not exists academic;
revoke all on schema academic from public;

do $$
begin
  if not exists (select from pg_roles where rolname = 'academic_reader') then
    create role academic_reader nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'academic_service') then
    create role academic_service nologin;
  end if;
end
$$;
grant academic_reader to academic_service;
grant academic_reader to current_user;
grant usage on schema academic to academic_reader, academic_service;

create table if not exists academic.profiles (
  id uuid primary key default gen_random_uuid(),
  auth_id uuid unique,
  email text unique not null,
  name text not null,
  category text not null check (category in ('course','prospective','phd','collaborator','owner')),
  state text not null check (state in ('invited','active','paused')),
  policy jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create table if not exists academic.demo_credentials (
  profile_id uuid primary key references academic.profiles on delete cascade,
  password_hash text not null
);
create table if not exists academic.sessions (
  token_hash text primary key,
  profile_id uuid not null references academic.profiles on delete cascade,
  expires_at timestamptz not null
);
create index if not exists sessions_profile on academic.sessions(profile_id);
alter table academic.sessions add column if not exists portal text not null default 'member'
  check (portal in ('member','admin'));

-- Retire unfinished sign-ins from the previous two-step flow.
do $$
begin
  if exists (select from information_schema.columns where table_schema='academic'
    and table_name='sessions' and column_name='assurance') then
    delete from academic.sessions where assurance=1;
    alter table academic.sessions drop column assurance, drop column if exists provider_state;
  end if;
end
$$;

create table if not exists academic.domains (
  domain text primary key,
  institution text not null
);
create table if not exists academic.applications (
  id uuid primary key default gen_random_uuid(),
  email text unique not null,
  name text not null,
  institution text not null,
  state text not null check (state in ('verifying','pending','approved','rejected')),
  code_hash text,
  code_expires timestamptz,
  code_attempts int not null default 0,
  submitted_at timestamptz not null default now(),
  verified_at timestamptz,
  decided_at timestamptz
);
create table if not exists academic.email_tokens (
  token_hash text primary key,
  profile_id uuid not null references academic.profiles on delete cascade,
  purpose text not null check (purpose in ('setup','reset')),
  sent_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists email_tokens_profile on academic.email_tokens(profile_id);

create table if not exists academic.conversations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references academic.profiles on delete cascade,
  title text not null,
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, owner_id)
);
create index if not exists conversations_owner on academic.conversations(owner_id, updated_at desc);
create table if not exists academic.messages (
  id uuid primary key default gen_random_uuid(),
  sequence bigint generated always as identity,
  conversation_id uuid not null,
  owner_id uuid not null,
  role text not null check (role in ('user','assistant')),
  content text not null,
  tier text,
  sources jsonb not null default '[]',
  completion text not null default 'complete' check (completion in ('complete','stopped','failed')),
  created_at timestamptz not null default now(),
  foreign key (conversation_id, owner_id) references academic.conversations(id, owner_id) on delete cascade
);
create index if not exists messages_conversation on academic.messages(conversation_id, sequence);
create index if not exists messages_activity on academic.messages(created_at, role);

alter table academic.conversations enable row level security;
alter table academic.messages enable row level security;
drop policy if exists own_conversations on academic.conversations;
create policy own_conversations on academic.conversations to academic_reader
  using (owner_id::text = current_setting('academic.viewer_id', true));
drop policy if exists own_messages on academic.messages;
create policy own_messages on academic.messages to academic_reader
  using (owner_id::text = current_setting('academic.viewer_id', true));
drop policy if exists service_conversations on academic.conversations;
create policy service_conversations on academic.conversations to academic_service using (true) with check (true);
drop policy if exists service_messages on academic.messages;
create policy service_messages on academic.messages to academic_service using (true) with check (true);

create table if not exists academic.models (
  tier text primary key check (tier in ('quick','standard','research','deep')),
  model_id text not null,
  effort text not null,
  input_rate int not null check (input_rate > 0),
  output_rate int not null check (output_rate >= input_rate),
  input_ceiling int not null check (input_ceiling between 2000 and 100000),
  output_ceiling int not null check (output_ceiling between 512 and 32000)
);
insert into academic.models (tier, model_id, effort, input_rate, output_rate, input_ceiling, output_ceiling) values
  ('quick','gpt-6-luna','low',100000,500000,6500,1800),
  ('standard','gpt-6.2-sol','medium',2000000,10000000,12000,5000),
  ('research','gpt-6.2-sol','high',2000000,10000000,20000,18000),
  ('deep','gpt-6.3-astra','max',8000000,40000000,26000,26000)
on conflict do nothing;

-- Apply the owner's new settings to existing installations once. Subsequent
-- changes made in Model settings or School domains must survive restarts.
create table if not exists academic.applied_migrations (name text primary key);
do $$
begin
  insert into academic.applied_migrations values ('2026-12-16-research-and-lingnan') on conflict do nothing;
  if found then
    update academic.models set model_id='gpt-6.2-sol', effort='high',
      input_rate=2000000, output_rate=10000000 where tier='research';
    delete from academic.domains where domain='ln.hk';
  end if;
end
$$;

create table if not exists academic.source_controls (
  source_id text primary key,
  enabled boolean not null default true
);

create table if not exists academic.model_service (
  singleton boolean primary key check (singleton),
  paused boolean not null default false
);
insert into academic.model_service(singleton) values (true) on conflict do nothing;

create table if not exists academic.grants (
  id uuid primary key default gen_random_uuid(),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  grant_micro bigint not null check (grant_micro > 0),
  other_micro bigint not null default 0 check (other_micro >= 0),
  halt_reason text,
  reconciled_at timestamptz not null default now(),
  check (ends_at > starts_at)
);
create index if not exists grants_start on academic.grants(starts_at);
create table if not exists academic.runs (
  id uuid primary key,
  grant_id uuid not null references academic.grants,
  profile_id uuid references academic.profiles,
  conversation_id uuid references academic.conversations on delete set null,
  purpose text not null check (purpose in ('chat','report')),
  tier text not null,
  day_key date not null,
  state text not null check (state in ('held','settled','uncertain')),
  max_tokens int not null,
  max_micro bigint not null,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  reasoning_tokens int not null default 0,
  search_calls int not null default 0,
  charged_micro bigint not null default 0,
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
create index if not exists runs_grant on academic.runs(grant_id);
create index if not exists runs_profile_day on academic.runs(profile_id, day_key);
create table if not exists academic.alerts (
  grant_id uuid not null references academic.grants,
  threshold smallint not null check (threshold in (5,10,20)),
  created_at timestamptz not null default now(),
  primary key (grant_id, threshold)
);

create table if not exists academic.reports (
  day_key date primary key,
  stats jsonb not null,
  entries jsonb not null,
  state text not null check (state in ('building','ready')),
  created_at timestamptz not null default now()
);
create table if not exists academic.outbox (
  id uuid primary key default gen_random_uuid(),
  dedupe text unique not null,
  recipient text not null,
  subject text not null,
  paragraphs jsonb not null,
  available_at timestamptz not null default now(),
  expires_at timestamptz,
  sent_at timestamptz,
  attempts int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists outbox_pending on academic.outbox(available_at) where sent_at is null;
create table if not exists academic.audit (
  id bigint generated always as identity primary key,
  actor uuid not null references academic.profiles,
  action text not null,
  entity text,
  created_at timestamptz not null default now()
);
create table if not exists academic.rate_events (
  scope text not null,
  bucket text not null,
  hits int not null,
  primary key (scope, bucket)
);

grant select on academic.conversations, academic.messages to academic_reader;
grant select, insert, update, delete on all tables in schema academic to academic_service;
grant usage, select on all sequences in schema academic to academic_service;

commit;
