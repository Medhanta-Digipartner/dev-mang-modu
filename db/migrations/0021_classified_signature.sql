-- DV-2 (4 Dec 2026): QA's classification is e-signed (meaning 'classified': password at core and the meaning), so it is
-- in the history and on the PDF as a signature. Classifications saved before keep no signature and are shown as they are.
alter table signatures drop constraint signatures_meaning_check;
alter table signatures add constraint signatures_meaning_check
  check (meaning in ('approved', 'rejected', 'investigation_complete', 'verified', 'closed', 'reopened', 'cancelled', 'classified'));
