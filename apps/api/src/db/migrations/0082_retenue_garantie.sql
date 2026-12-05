-- =====================================================================
-- Kora ERP — Migration 0082 : retenue de garantie et avance de démarrage (fonctionnalité « projects »)
-- Retenue de garantie : un % du TTC de chaque facture du projet, déduit du net à payer, porté au compte
-- 411700 « Clients, retenues de garantie » et reclassé en 411000 à sa libération (après la réception).
-- Avance de démarrage : un % du forfait facturé au début, remboursé au prorata sur chaque situation.
-- =====================================================================

ALTER TABLE project
  ADD COLUMN retention_pct          numeric(5,2) CHECK (retention_pct > 0 AND retention_pct <= 20),
  ADD COLUMN advance_pct            numeric(5,2) CHECK (advance_pct > 0 AND advance_pct <= 50),
  ADD COLUMN advance_invoice_id     uuid,
  ADD COLUMN reception_date         date,
  ADD COLUMN retention_release_date date,
  ADD COLUMN retention_released_at  timestamptz,
  ADD CONSTRAINT project_advance_fk FOREIGN KEY (company_id, advance_invoice_id) REFERENCES sales_document (company_id, id) ON DELETE SET NULL (advance_invoice_id),
  ADD CONSTRAINT project_advance_fixed_chk CHECK (advance_pct IS NULL OR billing_mode = 'fixed');

-- Facture : taux retenu (dès le brouillon), montant figé à la validation, libération ; avance remboursée (HT).
ALTER TABLE sales_document
  ADD COLUMN retention_pct         numeric(5,2) CHECK (retention_pct > 0 AND retention_pct <= 20),
  ADD COLUMN retention_amount      numeric(18,2) NOT NULL DEFAULT 0 CHECK (retention_amount >= 0),
  ADD COLUMN retention_released_at timestamptz,
  ADD COLUMN retention_held        numeric(18,2) GENERATED ALWAYS AS (CASE WHEN retention_released_at IS NULL THEN retention_amount ELSE 0 END) STORED,
  ADD COLUMN advance_recovery      numeric(18,2) NOT NULL DEFAULT 0 CHECK (advance_recovery >= 0),
  ADD CONSTRAINT sales_document_retention_chk CHECK (retention_amount <= total_ttc AND (retention_pct IS NULL OR type = 'invoice'));

-- Compte SYSCOHADA des retenues de garantie, pour les entreprises existantes et les nouvelles.
CREATE FUNCTION seed_accounting_retention(p_company uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO ledger_account (company_id, code, name, is_system) VALUES (p_company, '411700', 'Clients, retenues de garantie', true) ON CONFLICT DO NOTHING;
$$;
GRANT EXECUTE ON FUNCTION seed_accounting_retention(uuid) TO kora_app;
SELECT seed_accounting_retention(id) FROM company WHERE EXISTS (SELECT 1 FROM ledger_account a WHERE a.company_id = company.id);

CREATE OR REPLACE FUNCTION seed_accounting_extra(p_company uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO ledger_account (company_id, code, name, is_system) VALUES (p_company, '438000', 'Autres organismes sociaux (CMU)', true) ON CONFLICT DO NOTHING;
  SELECT seed_accounting_formation(p_company);
  SELECT seed_accounting_assets(p_company);
  INSERT INTO journal (company_id, code, name) VALUES (p_company, 'CA', 'Caisses') ON CONFLICT DO NOTHING;
  SELECT seed_accounting_adjustments(p_company);
  SELECT seed_accounting_fx(p_company);
  SELECT seed_accounting_retention(p_company);
$$;

-- Écriture de libération : 411000 client / 411700 retenue.
ALTER TABLE journal_entry DROP CONSTRAINT journal_entry_source_type_chk;
ALTER TABLE journal_entry ADD CONSTRAINT journal_entry_source_type_chk
  CHECK (source_type IN ('manual','sales_document','purchase_document','treasury_movement','treasury_opening','stock_opening','stock_variation','payroll_run','year_closing','formation','fixed_asset','pos_session','reversal','year_end_adjustment','year_end_reversal','tax_return','fx_revaluation','retention_release'));
