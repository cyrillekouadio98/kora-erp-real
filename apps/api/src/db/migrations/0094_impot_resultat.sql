-- =====================================================================
-- Kora ERP — Migration 0094 : calcul de l'impôt sur le résultat (IS / BIC et IMF)
-- Avant la clôture : passage du résultat comptable au résultat fiscal, impôt sur les bénéfices, impôt minimum
-- forfaitaire ; l'impôt dû (le plus élevé des deux) est comptabilisé au 31/12 (891 ou 895 par 441).
-- Un seul calcul actif par exercice ; un calcul annulé est contre-passé et reste dans l'historique.
-- =====================================================================
CREATE TABLE income_tax_computation (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  year         integer NOT NULL,
  data         jsonb NOT NULL,
  tax_due      numeric(18,2) NOT NULL,
  entry_id     uuid,
  created_by   uuid REFERENCES user_account(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES user_account(id),
  PRIMARY KEY (company_id, id)
);
CREATE UNIQUE INDEX income_tax_computation_active ON income_tax_computation (company_id, year) WHERE cancelled_at IS NULL;
ALTER TABLE income_tax_computation ENABLE ROW LEVEL SECURITY;
ALTER TABLE income_tax_computation FORCE ROW LEVEL SECURITY;
CREATE POLICY income_tax_computation_tenant ON income_tax_computation FOR ALL TO kora_app
  USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON income_tax_computation TO kora_app;

ALTER TABLE journal_entry DROP CONSTRAINT journal_entry_source_type_chk;
ALTER TABLE journal_entry ADD CONSTRAINT journal_entry_source_type_chk
  CHECK (source_type IN ('manual','sales_document','purchase_document','treasury_movement','treasury_opening','stock_opening','stock_variation','payroll_run','year_closing','formation','fixed_asset','pos_session','reversal','year_end_adjustment','year_end_reversal','tax_return','fx_revaluation','retention_release','result_appropriation','income_tax'));
