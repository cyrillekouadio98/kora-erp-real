-- =====================================================================
-- Kora ERP — Migration 0093 : affectation du résultat
-- Après l'assemblée qui approuve les comptes d'un exercice clôturé, le résultat (131 ou 139) est réparti :
-- réserves, report à nouveau, dividendes (avec la retenue IRVM) ou compte de l'exploitant ; une perte est
-- imputée sur le report à nouveau ou les réserves. Une seule affectation active par exercice ; une affectation
-- annulée est contre-passée et reste dans l'historique.
-- =====================================================================
CREATE TABLE result_appropriation (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  year         integer NOT NULL,
  decided_on   date NOT NULL,
  result       numeric(18,2) NOT NULL,
  data         jsonb NOT NULL,
  entry_id     uuid,
  created_by   uuid REFERENCES user_account(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES user_account(id),
  PRIMARY KEY (company_id, id)
);
CREATE UNIQUE INDEX result_appropriation_active ON result_appropriation (company_id, year) WHERE cancelled_at IS NULL;
ALTER TABLE result_appropriation ENABLE ROW LEVEL SECURITY;
ALTER TABLE result_appropriation FORCE ROW LEVEL SECURITY;
CREATE POLICY result_appropriation_tenant ON result_appropriation FOR ALL TO kora_app
  USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON result_appropriation TO kora_app;

ALTER TABLE journal_entry DROP CONSTRAINT journal_entry_source_type_chk;
ALTER TABLE journal_entry ADD CONSTRAINT journal_entry_source_type_chk
  CHECK (source_type IN ('manual','sales_document','purchase_document','treasury_movement','treasury_opening','stock_opening','stock_variation','payroll_run','year_closing','formation','fixed_asset','pos_session','reversal','year_end_adjustment','year_end_reversal','tax_return','fx_revaluation','retention_release','result_appropriation'));
