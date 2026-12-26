-- People and answers as they were before migration 002, with handles made from names.
insert into auth.users (id, email) values
  ('10000000-0000-4000-8000-000000000001', 'm@example.invalid'), ('10000000-0000-4000-8000-000000000002', 'x@example.invalid'),
  ('10000000-0000-4000-8000-000000000003', 'y@example.invalid');
insert into public.profiles (id, handle, credit_name, credit, role, github, consent_version, created_at) values
  ('10000000-0000-4000-8000-000000000001', 'victorgomesrt-rgb', '', true, 'maintainer', 'victorgomesrt-rgb', 'tool-2026-10', '2026-10-19'),
  ('10000000-0000-4000-8000-000000000003', 'jane-doe', 'Jane Doe', false, 'contributor', null, 'tool-2026-10', '2026-11-08'),
  ('10000000-0000-4000-8000-000000000002', 'john-roe', 'John Roe', true, 'contributor', null, 'tool-2026-10', '2026-11-07');
insert into public.answers (kind, ref, person_id, body) values
  ('review', 'pap-000010', '10000000-0000-4000-8000-000000000002', '{"verdicts": {"en": {"verdict": "correct"}}}');
insert into public.translations (prompt_ref, person_id, text) values
  ('prm-000010', '10000000-0000-4000-8000-000000000003', 'same'), ('prm-000010', '10000000-0000-4000-8000-000000000003', 'same');
