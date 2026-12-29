begin;

alter table academic.chat_documents drop constraint if exists chat_documents_upload_bytes_check;
alter table academic.chat_documents add constraint chat_documents_upload_bytes_check
  check (upload_bytes is null or upload_bytes between 1 and 41943040);

commit;
