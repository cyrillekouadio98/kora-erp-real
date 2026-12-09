-- =====================================================================
-- Kora ERP — Migration 0091 : liasse fiscale archivée à la clôture
-- À la clôture d'un exercice (fonctionnalité « Aide à la DSF »), la liasse complète — identification, bilan,
-- compte de résultat, tableau des flux, notes annexes, contrôles — est figée ici. Une archive ne se modifie pas :
-- une nouvelle génération crée une nouvelle version.
-- =====================================================================
CREATE TABLE financial_statement_archive (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  year         integer NOT NULL,
  version      integer NOT NULL CHECK (version > 0),
  data         jsonb NOT NULL,
  trigger      text NOT NULL CHECK (trigger IN ('closing', 'manual')),
  generated_by uuid REFERENCES user_account(id),
  generated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, year, version)
);
ALTER TABLE financial_statement_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_statement_archive FORCE ROW LEVEL SECURITY;
CREATE POLICY financial_statement_archive_tenant ON financial_statement_archive FOR ALL TO kora_app
  USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT ON financial_statement_archive TO kora_app;   -- une archive ne se modifie ni ne se supprime
