-- =====================================================================
-- Kora ERP — Migration 0075 : multi-devises (fonctionnalité « multi_currency », désactivée par défaut)
-- Devis, commandes et factures de vente ou d'achat en devise étrangère : les prix sont saisis dans la devise,
-- le document garde son cours, et tous les montants existants restent en francs CFA (comptabilité, rapports,
-- tableaux de bord inchangés). Les montants en devise sont rangés à part (colonnes fx_*).
-- Règlement en devise au cours du jour : l'écart avec le cours de la facture passe en 676 (perte) ou 776 (gain).
-- Fin d'exercice : réévaluation des créances et dettes en devise au cours de clôture (478 / 479), provision
-- des pertes latentes (697 / 194) et extourne au 1er janvier.
-- =====================================================================

-- Cours de change saisis par l'entreprise : francs CFA pour une unité de devise, à une date.
-- L'euro (655,957) et le franc CFA d'Afrique centrale (1) ont une parité fixe et ne se saisissent pas.
CREATE TABLE exchange_rate (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  currency    char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$' AND currency NOT IN ('XOF', 'XAF', 'EUR')),
  date        date NOT NULL,
  rate        numeric(18,6) NOT NULL CHECK (rate > 0),
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, currency, date)
);
ALTER TABLE exchange_rate ENABLE ROW LEVEL SECURITY;
ALTER TABLE exchange_rate FORCE ROW LEVEL SECURITY;
CREATE POLICY exchange_rate_tenant ON exchange_rate FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON exchange_rate TO kora_app;

-- Documents : cours du document (vide en francs CFA) et totaux en devise.
ALTER TABLE sales_document
  ADD COLUMN fx_rate            numeric(18,6) CHECK (fx_rate > 0),
  ADD COLUMN fx_total_ht        numeric(18,2),
  ADD COLUMN fx_total_vat       numeric(18,2),
  ADD COLUMN fx_total_ttc       numeric(18,2),
  ADD COLUMN fx_paid_amount     numeric(18,2) NOT NULL DEFAULT 0 CHECK (fx_paid_amount >= 0),
  ADD COLUMN fx_credited_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (fx_credited_amount >= 0),
  ADD CONSTRAINT sales_document_fx_chk CHECK ((currency = 'XOF') = (fx_rate IS NULL));
ALTER TABLE purchase_document
  ADD COLUMN fx_rate            numeric(18,6) CHECK (fx_rate > 0),
  ADD COLUMN fx_total_ht        numeric(18,2),
  ADD COLUMN fx_total_vat       numeric(18,2),
  ADD COLUMN fx_total_ttc       numeric(18,2),
  ADD COLUMN fx_paid_amount     numeric(18,2) NOT NULL DEFAULT 0 CHECK (fx_paid_amount >= 0),
  ADD CONSTRAINT purchase_document_fx_chk CHECK ((currency = 'XOF') = (fx_rate IS NULL));

-- Lignes : prix, remise et totaux dans la devise du document (unit_price, total_ht… restent en francs CFA).
ALTER TABLE sales_document_line
  ADD COLUMN fx_unit_price      numeric(18,2),
  ADD COLUMN fx_discount_amount numeric(18,2),
  ADD COLUMN fx_total_ht        numeric(18,2),
  ADD COLUMN fx_total_vat       numeric(18,2);
ALTER TABLE purchase_document_line
  ADD COLUMN fx_unit_price      numeric(18,2),
  ADD COLUMN fx_discount_amount numeric(18,2),
  ADD COLUMN fx_total_ht        numeric(18,2),
  ADD COLUMN fx_total_vat       numeric(18,2);

-- Règlements : montant en devise, cours du jour, écart de change (francs CFA reçus ou versés − montant soldé au cours de la facture).
ALTER TABLE sales_payment
  ADD COLUMN fx_amount     numeric(18,2) CHECK (fx_amount > 0),
  ADD COLUMN fx_rate       numeric(18,6) CHECK (fx_rate > 0),
  ADD COLUMN fx_difference numeric(18,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_payment
  ADD COLUMN fx_amount     numeric(18,2) CHECK (fx_amount > 0),
  ADD COLUMN fx_rate       numeric(18,6) CHECK (fx_rate > 0),
  ADD COLUMN fx_difference numeric(18,2) NOT NULL DEFAULT 0;
-- Le mouvement de trésorerie porte l'écart : son écriture le passe en 676 ou 776.
ALTER TABLE treasury_movement ADD COLUMN fx_difference numeric(18,2) NOT NULL DEFAULT 0;

-- Une fois le document validé, son cours et ses montants en devise ne bougent plus (comme les montants en francs CFA).
CREATE FUNCTION fx_document_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'draft' AND (NEW.fx_rate, NEW.fx_total_ht, NEW.fx_total_vat, NEW.fx_total_ttc)
     IS DISTINCT FROM (OLD.fx_rate, OLD.fx_total_ht, OLD.fx_total_vat, OLD.fx_total_ttc) THEN
    RAISE EXCEPTION 'document validé : cours et montants en devise non modifiables' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_document_fx_lock BEFORE UPDATE ON sales_document FOR EACH ROW EXECUTE FUNCTION fx_document_lock();
CREATE TRIGGER purchase_document_fx_lock BEFORE UPDATE ON purchase_document FOR EACH ROW EXECUTE FUNCTION fx_document_lock();

-- Réévaluation de fin d'exercice : une par exercice, avec son écriture au 31/12, son extourne au 01/01 et sa provision.
ALTER TABLE journal_entry DROP CONSTRAINT journal_entry_source_type_chk;
ALTER TABLE journal_entry ADD CONSTRAINT journal_entry_source_type_chk
  CHECK (source_type IN ('manual','sales_document','purchase_document','treasury_movement','treasury_opening','stock_opening','stock_variation','payroll_run','year_closing','formation','fixed_asset','pos_session','reversal','year_end_adjustment','year_end_reversal','tax_return','fx_revaluation'));
CREATE TABLE fx_revaluation (
  company_id         uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  year               integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  rates              jsonb NOT NULL,
  details            jsonb NOT NULL,
  entry_id           uuid,
  reversal_id        uuid,
  provision_entry_id uuid,
  created_by         uuid REFERENCES user_account(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, year),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry (company_id, id),
  FOREIGN KEY (company_id, reversal_id) REFERENCES journal_entry (company_id, id),
  FOREIGN KEY (company_id, provision_entry_id) REFERENCES journal_entry (company_id, id)
);
ALTER TABLE fx_revaluation ENABLE ROW LEVEL SECURITY;
ALTER TABLE fx_revaluation FORCE ROW LEVEL SECURITY;
CREATE POLICY fx_revaluation_tenant ON fx_revaluation FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON fx_revaluation TO kora_app;

-- Comptes du plan SYSCOHADA pour le change, pour les entreprises existantes et les nouvelles.
CREATE FUNCTION seed_accounting_fx(p_company uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO ledger_account (company_id, code, name, is_system)
  SELECT p_company, code, name, true FROM (VALUES
    ('194000', 'Provisions pour pertes de change'),
    ('478100', 'Écarts de conversion actif — diminution des créances'),
    ('478200', 'Écarts de conversion actif — augmentation des dettes'),
    ('479100', 'Écarts de conversion passif — augmentation des créances'),
    ('479200', 'Écarts de conversion passif — diminution des dettes'),
    ('676000', 'Pertes de change'),
    ('697100', 'Dotations aux provisions pour risques financiers'),
    ('776000', 'Gains de change')
  ) AS chart(code, name)
  ON CONFLICT DO NOTHING;
$$;
GRANT EXECUTE ON FUNCTION seed_accounting_fx(uuid) TO kora_app;
SELECT seed_accounting_fx(id) FROM company WHERE EXISTS (SELECT 1 FROM ledger_account a WHERE a.company_id = company.id);

CREATE OR REPLACE FUNCTION seed_accounting_extra(p_company uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO ledger_account (company_id, code, name, is_system) VALUES (p_company, '438000', 'Autres organismes sociaux (CMU)', true) ON CONFLICT DO NOTHING;
  SELECT seed_accounting_formation(p_company);
  SELECT seed_accounting_assets(p_company);
  INSERT INTO journal (company_id, code, name) VALUES (p_company, 'CA', 'Caisses') ON CONFLICT DO NOTHING;
  SELECT seed_accounting_adjustments(p_company);
  SELECT seed_accounting_fx(p_company);
$$;

-- La console éditeur sait si le multi-devises a servi (la fonctionnalité ne se désactive plus), sans lire les documents.
CREATE FUNCTION multi_currency_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM sales_document WHERE company_id = p_company AND currency <> 'XOF')
      OR EXISTS (SELECT 1 FROM purchase_document WHERE company_id = p_company AND currency <> 'XOF')
      OR EXISTS (SELECT 1 FROM exchange_rate WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION multi_currency_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION multi_currency_in_use(uuid) TO kora_platform;
