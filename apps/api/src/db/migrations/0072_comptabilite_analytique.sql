-- =====================================================================
-- Kora ERP — Migration 0072 : comptabilité analytique (fonctionnalité « analytics », désactivée par défaut)
-- Des axes (Activité, Projet, Site…) découpés en sections ; chaque ligne de charge ou de produit validée se ventile
-- sur une ou plusieurs sections de chaque axe. Les lignes validées étant verrouillées, la ventilation vit dans ses
-- propres tables. Des règles par compte ventilent automatiquement les lignes qui ne le sont pas encore.
-- =====================================================================

CREATE TABLE analytic_axis (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id)
);
CREATE UNIQUE INDEX analytic_axis_name_uq ON analytic_axis (company_id, lower(name));

CREATE TABLE analytic_section (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  axis_id     uuid NOT NULL,
  code        text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,19}$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, axis_id, code),
  FOREIGN KEY (company_id, axis_id) REFERENCES analytic_axis (company_id, id)
);

-- Part d'une ligne d'écriture validée portée par une section (montant positif, au plus le montant de la ligne par axe).
CREATE TABLE analytic_allocation (
  company_id  uuid NOT NULL,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  line_id     uuid NOT NULL,
  axis_id     uuid NOT NULL,
  section_id  uuid NOT NULL,
  amount      numeric(18,2) NOT NULL CHECK (amount > 0),
  auto        boolean NOT NULL DEFAULT false,
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, line_id, axis_id, section_id),
  FOREIGN KEY (company_id, line_id) REFERENCES journal_line (company_id, id),
  FOREIGN KEY (company_id, axis_id) REFERENCES analytic_axis (company_id, id),
  FOREIGN KEY (company_id, section_id) REFERENCES analytic_section (company_id, id)
);
CREATE INDEX analytic_allocation_line_idx ON analytic_allocation (company_id, axis_id, line_id);
CREATE INDEX analytic_allocation_section_idx ON analytic_allocation (company_id, section_id);

-- Règle : les lignes d'un compte (ou d'une racine : 622 couvre 622100…) vont à une section de l'axe.
CREATE TABLE analytic_rule (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  axis_id      uuid NOT NULL,
  account      text NOT NULL CHECK (account ~ '^[678][0-9]{1,5}$'),
  section_id   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, axis_id, account),
  FOREIGN KEY (company_id, axis_id) REFERENCES analytic_axis (company_id, id),
  FOREIGN KEY (company_id, section_id) REFERENCES analytic_section (company_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['analytic_axis', 'analytic_section', 'analytic_allocation', 'analytic_rule']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id())', t || '_tenant', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON analytic_axis, analytic_section TO kora_app;
GRANT SELECT, INSERT, DELETE ON analytic_allocation, analytic_rule TO kora_app;

-- La console éditeur sait si l'analytique a servi (la fonctionnalité ne se désactive plus), sans lire la comptabilité.
CREATE FUNCTION analytics_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM analytic_allocation WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION analytics_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics_in_use(uuid) TO kora_platform;
