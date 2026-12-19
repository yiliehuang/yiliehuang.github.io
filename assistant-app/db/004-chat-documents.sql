begin;

alter table academic.messages add column if not exists document_ids uuid[] not null default '{}';
alter table academic.messages add column if not exists document_excerpts boolean not null default false;
alter table academic.messages add column if not exists revision_name text;

create table if not exists academic.chat_documents (
  id uuid primary key,
  message_id uuid not null references academic.messages on delete cascade,
  conversation_id uuid not null,
  owner_id uuid not null,
  name text not null,
  content text not null,
  foreign key (conversation_id, owner_id) references academic.conversations(id, owner_id) on delete cascade
);
alter table academic.chat_documents add column if not exists upload_bytes integer;
alter table academic.chat_documents add column if not exists image_data bytea;
alter table academic.chat_documents drop constraint if exists chat_documents_content_check;
alter table academic.chat_documents add constraint chat_documents_content_check check (
  (image_data is null and octet_length(content) between 1 and 524288) or
  (image_data is not null and content = '' and octet_length(image_data) between 1 and 786432)
);
alter table academic.chat_documents drop constraint if exists chat_documents_upload_bytes_check;
alter table academic.chat_documents add constraint chat_documents_upload_bytes_check
  check (upload_bytes is null or upload_bytes between 1 and 12582912);
create index if not exists chat_documents_message on academic.chat_documents(message_id);

alter table academic.chat_documents enable row level security;
drop policy if exists own_chat_documents on academic.chat_documents;
create policy own_chat_documents on academic.chat_documents to academic_reader
  using (owner_id::text = current_setting('academic.viewer_id', true));
drop policy if exists service_chat_documents on academic.chat_documents;
create policy service_chat_documents on academic.chat_documents to academic_service using (true) with check (true);
grant select on academic.chat_documents to academic_reader;
grant select, insert, update, delete on academic.chat_documents to academic_service;

commit;
