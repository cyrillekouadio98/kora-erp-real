-- =====================================================================
-- Kora ERP — Migration 0092 : notes annexes saisies de la liasse fiscale
-- Les notes que la comptabilité ne permet pas d'établir (dettes garanties, effectifs, impôt sur le résultat,
-- événements postérieurs…) sont saisies par exercice : textes nommés et lignes d'un tableau. Elles sont reprises
-- dans la liasse et figées avec elle dans chaque archive.
-- =====================================================================
CREATE TABLE financial_statement_note (
  company_id uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  year       integer NOT NULL,
  note_key   text NOT NULL,
  content    jsonb NOT NULL,
  updated_by uuid REFERENCES user_account(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, year, note_key)
);
ALTER TABLE financial_statement_note ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_statement_note FORCE ROW LEVEL SECURITY;
CREATE POLICY financial_statement_note_tenant ON financial_statement_note FOR ALL TO kora_app
  USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON financial_statement_note TO kora_app;
