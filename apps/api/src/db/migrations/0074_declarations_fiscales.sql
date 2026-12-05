-- =====================================================================
-- Kora ERP — Migration 0074 : déclarations fiscales mensuelles (fonctionnalité « tax_returns », désactivée par défaut)
-- Déclaration de TVA (chiffre d'affaires par taux, TVA brute, TVA déductible, crédit antérieur, TVA due ou crédit à
-- reporter) avec son écriture de liquidation, et ITS et taxes sur salaires repris des paies validées. Chaque déclaration
-- établie garde ses montants ; elle se marque déposée avec la référence de dépôt.
-- =====================================================================

ALTER TABLE journal_entry DROP CONSTRAINT journal_entry_source_type_chk;
ALTER TABLE journal_entry ADD CONSTRAINT journal_entry_source_type_chk
  CHECK (source_type IN ('manual','sales_document','purchase_document','treasury_movement','treasury_opening','stock_opening','stock_variation','payroll_run','year_closing','formation','fixed_asset','pos_session','reversal','year_end_adjustment','year_end_reversal','tax_return'));

CREATE TABLE tax_return (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('vat', 'payroll_tax')),
  period      text NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  amount      numeric(18,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  credit      numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  details     jsonb NOT NULL,
  entry_id    uuid,
  reference   text CHECK (length(reference) <= 60),
  filed_on    date,
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, kind, period),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry (company_id, id)
);
ALTER TABLE tax_return ENABLE ROW LEVEL SECURITY;
ALTER TABLE tax_return FORCE ROW LEVEL SECURITY;
CREATE POLICY tax_return_tenant ON tax_return FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON tax_return TO kora_app;

-- La console éditeur sait si les déclarations ont servi (la fonctionnalité ne se désactive plus), sans lire la comptabilité.
CREATE FUNCTION tax_returns_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM tax_return WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION tax_returns_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tax_returns_in_use(uuid) TO kora_platform;
