-- =====================================================================
-- Kora ERP — Migration 0073 : budgets (fonctionnalité « budgets », désactivée par défaut)
-- Un budget annuel (exercice civil) de charges et de produits, par compte ou racine de compte (622 couvre 622100…),
-- montants mensuels ; il peut porter sur une section analytique. Le suivi compare au réalisé des écritures validées.
-- =====================================================================

CREATE TABLE budget (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  year        int NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  axis_id     uuid,
  section_id  uuid,
  archived_at timestamptz,
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  CHECK ((axis_id IS NULL) = (section_id IS NULL)),
  FOREIGN KEY (company_id, axis_id) REFERENCES analytic_axis (company_id, id),
  FOREIGN KEY (company_id, section_id) REFERENCES analytic_section (company_id, id)
);
CREATE UNIQUE INDEX budget_name_uq ON budget (company_id, year, lower(name));

CREATE TABLE budget_line (
  company_id  uuid NOT NULL,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  budget_id   uuid NOT NULL,
  position    int NOT NULL DEFAULT 0,
  account     text NOT NULL CHECK (account ~ '^[678][0-9]{1,5}$'),
  months      numeric(18,2)[] NOT NULL CHECK (array_length(months, 1) = 12 AND 0 <= ALL (months)),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, budget_id, account),
  FOREIGN KEY (company_id, budget_id) REFERENCES budget (company_id, id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['budget', 'budget_line']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id())', t || '_tenant', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON budget TO kora_app;
GRANT SELECT, INSERT, DELETE ON budget_line TO kora_app;

-- La console éditeur sait si les budgets ont servi (la fonctionnalité ne se désactive plus), sans lire la comptabilité.
CREATE FUNCTION budgets_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM budget_line WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION budgets_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION budgets_in_use(uuid) TO kora_platform;
