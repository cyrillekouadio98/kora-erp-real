-- =====================================================================
-- Kora ERP — Migration 0078 : commissions des commerciaux (fonctionnalité « commissions », désactivée par défaut)
-- Un commercial est un employé doté d'un barème : un taux général et des taux particuliers par catégorie d'articles.
-- Le client porte son commercial attitré, repris sur les devis, commandes et factures (modifiable).
-- La commission se calcule sur l'encaissé du mois (part HT des règlements, remboursements déduits) ; l'état mensuel
-- approuvé est figé et reporté dans les primes du bulletin de paie du mois choisi.
-- =====================================================================

CREATE TABLE commission_plan (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL,
  rate        numeric(5,2) NOT NULL CHECK (rate >= 0 AND rate <= 100),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, employee_id),
  FOREIGN KEY (company_id, employee_id) REFERENCES employee (company_id, id)
);

CREATE TABLE commission_rate (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL,
  category_id uuid NOT NULL,
  rate        numeric(5,2) NOT NULL CHECK (rate >= 0 AND rate <= 100),
  PRIMARY KEY (company_id, employee_id, category_id),
  FOREIGN KEY (company_id, employee_id) REFERENCES commission_plan (company_id, employee_id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, category_id) REFERENCES product_category (company_id, id) ON DELETE CASCADE
);

-- État mensuel approuvé (figé) : période des encaissements, montant, détail par facture, mois de paie.
CREATE TABLE commission_statement (
  company_id     uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id    uuid NOT NULL,
  period         text NOT NULL CHECK (period ~ '^\d{4}-\d{2}$'),
  collected      numeric(18,2) NOT NULL,
  base           numeric(18,2) NOT NULL,
  amount         numeric(18,2) NOT NULL,
  lines          jsonb NOT NULL DEFAULT '[]',
  payroll_period text NOT NULL CHECK (payroll_period ~ '^\d{4}-\d{2}$'),
  approved_by    uuid NOT NULL REFERENCES user_account(id),
  approved_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, employee_id, period),
  FOREIGN KEY (company_id, employee_id) REFERENCES employee (company_id, id)
);
CREATE INDEX commission_statement_payroll_idx ON commission_statement (company_id, payroll_period);

ALTER TABLE contact ADD COLUMN salesperson_id uuid;
ALTER TABLE contact ADD CONSTRAINT contact_salesperson_fk FOREIGN KEY (company_id, salesperson_id) REFERENCES employee (company_id, id);
ALTER TABLE sales_document ADD COLUMN salesperson_id uuid;
ALTER TABLE sales_document ADD CONSTRAINT sales_document_salesperson_fk FOREIGN KEY (company_id, salesperson_id) REFERENCES employee (company_id, id);
CREATE INDEX sales_document_salesperson_idx ON sales_document (company_id, salesperson_id) WHERE salesperson_id IS NOT NULL;

ALTER TABLE commission_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_plan FORCE ROW LEVEL SECURITY;
CREATE POLICY commission_plan_tenant ON commission_plan FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON commission_plan TO kora_app;

ALTER TABLE commission_rate ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_rate FORCE ROW LEVEL SECURITY;
CREATE POLICY commission_rate_tenant ON commission_rate FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON commission_rate TO kora_app;

ALTER TABLE commission_statement ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_statement FORCE ROW LEVEL SECURITY;
CREATE POLICY commission_statement_tenant ON commission_statement FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON commission_statement TO kora_app;

CREATE FUNCTION commissions_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM commission_plan WHERE company_id = p_company)
      OR EXISTS (SELECT 1 FROM commission_statement WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION commissions_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commissions_in_use(uuid) TO kora_platform;
