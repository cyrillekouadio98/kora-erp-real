-- =====================================================================
-- Kora ERP — Migration 0070 : régularisations de fin d'exercice (fonctionnalité « year_end_adjustments », désactivée par défaut)
-- Charges et produits constatés d'avance, factures non parvenues, factures à établir, autres charges à payer :
-- chaque régularisation est passée au 31/12 de l'exercice et extournée automatiquement au 01/01 suivant.
-- =====================================================================

-- Comptes de régularisation du plan SYSCOHADA, pour les entreprises existantes et les nouvelles.
CREATE OR REPLACE FUNCTION seed_accounting_adjustments(p_company uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO ledger_account (company_id, code, name, is_system)
  SELECT p_company, code, name, true FROM (VALUES
    ('408000', 'Fournisseurs, factures non parvenues'),
    ('418000', 'Clients, produits à recevoir'),
    ('428600', 'Personnel, autres charges à payer'),
    ('438600', 'Organismes sociaux, autres charges à payer'),
    ('448600', 'État, autres charges à payer'),
    ('476000', 'Charges constatées d''avance'),
    ('477000', 'Produits constatés d''avance')
  ) AS chart(code, name)
  ON CONFLICT DO NOTHING;
$$;
GRANT EXECUTE ON FUNCTION seed_accounting_adjustments(uuid) TO kora_app;
SELECT seed_accounting_adjustments(id) FROM company WHERE EXISTS (SELECT 1 FROM ledger_account a WHERE a.company_id = company.id);

CREATE OR REPLACE FUNCTION seed_accounting_extra(p_company uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO ledger_account (company_id, code, name, is_system) VALUES (p_company, '438000', 'Autres organismes sociaux (CMU)', true) ON CONFLICT DO NOTHING;
  SELECT seed_accounting_formation(p_company);
  SELECT seed_accounting_assets(p_company);
  INSERT INTO journal (company_id, code, name) VALUES (p_company, 'CA', 'Caisses') ON CONFLICT DO NOTHING;
  SELECT seed_accounting_adjustments(p_company);
$$;

ALTER TABLE journal_entry DROP CONSTRAINT journal_entry_source_type_chk;
ALTER TABLE journal_entry ADD CONSTRAINT journal_entry_source_type_chk
  CHECK (source_type IN ('manual','sales_document','purchase_document','treasury_movement','treasury_opening','stock_opening','stock_variation','payroll_run','year_closing','formation','fixed_asset','pos_session','reversal','year_end_adjustment','year_end_reversal'));

CREATE TABLE year_end_adjustment (
  company_id        uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  year              integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  kind              text NOT NULL CHECK (kind IN ('prepaid_expense', 'deferred_revenue', 'supplier_pending', 'customer_pending', 'accrued_expense')),
  account_code      text NOT NULL,            -- compte de charge (classe 6) ou de produit (classe 7) régularisé
  counterpart_code  text NOT NULL,            -- compte de régularisation (476, 477, 408, 418, 4286…)
  contact_id        uuid,
  label             text NOT NULL CHECK (length(trim(label)) BETWEEN 2 AND 200),
  amount            numeric(18,2) NOT NULL CHECK (amount > 0),
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted')),
  entry_id          uuid,
  reversal_entry_id uuid,
  created_by        uuid REFERENCES user_account(id),
  posted_by         uuid REFERENCES user_account(id),
  posted_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, account_code) REFERENCES ledger_account (company_id, code),
  FOREIGN KEY (company_id, counterpart_code) REFERENCES ledger_account (company_id, code),
  FOREIGN KEY (company_id, contact_id) REFERENCES contact (company_id, id),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry (company_id, id),
  FOREIGN KEY (company_id, reversal_entry_id) REFERENCES journal_entry (company_id, id),
  CONSTRAINT year_end_adjustment_posted_chk CHECK ((status = 'posted') = (entry_id IS NOT NULL AND reversal_entry_id IS NOT NULL))
);
CREATE INDEX year_end_adjustment_year_idx ON year_end_adjustment (company_id, year);
CREATE TRIGGER year_end_adjustment_touch BEFORE UPDATE ON year_end_adjustment FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE year_end_adjustment ENABLE ROW LEVEL SECURITY;
ALTER TABLE year_end_adjustment FORCE ROW LEVEL SECURITY;
CREATE POLICY year_end_adjustment_tenant ON year_end_adjustment FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON year_end_adjustment TO kora_app;

CREATE FUNCTION year_end_adjustments_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM year_end_adjustment WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION year_end_adjustments_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION year_end_adjustments_in_use(uuid) TO kora_platform;
