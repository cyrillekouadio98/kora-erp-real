-- =====================================================================
-- Kora ERP — Migration 0081 : projets et suivi du temps (fonctionnalité « projects », désactivée par défaut)
-- Un projet (chantier, mission, prestation) est mené pour un client et facturé au choix :
--   · au forfait, par jalons exprimés en % du montant (acompte 30 %, situation 60 %, solde…) ;
--   · en régie, les heures passées × le taux horaire, facturées en fin de mois.
-- Les employés saisissent leurs heures ; le coût du projet réunit les heures × coût horaire, les factures
-- fournisseurs, les notes de frais et les sorties de stock rattachées, d'où la marge du projet.
-- =====================================================================

CREATE TABLE project (
  company_id    uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  number        text NOT NULL,
  contact_id    uuid NOT NULL,
  site_id       uuid,
  title         text NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 120),
  billing_mode  text NOT NULL CHECK (billing_mode IN ('fixed', 'time')),
  fixed_amount  numeric(18,2) CHECK (fixed_amount > 0),          -- forfait : montant HT
  hourly_rate   numeric(18,2) CHECK (hourly_rate > 0),           -- régie : taux horaire HT facturé
  vat_rate      numeric(5,2) NOT NULL DEFAULT 18 CHECK (vat_rate BETWEEN 0 AND 100),
  budget_hours  numeric(10,2) CHECK (budget_hours > 0),
  start_date    date NOT NULL,
  end_date      date CHECK (end_date IS NULL OR end_date >= start_date),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  notes         text CHECK (length(notes) <= 2000),
  created_by    uuid REFERENCES user_account(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, contact_id) REFERENCES contact (company_id, id),
  FOREIGN KEY (company_id, site_id) REFERENCES site (company_id, id),
  CONSTRAINT project_billing_chk CHECK (
       (billing_mode = 'fixed' AND fixed_amount IS NOT NULL)
    OR (billing_mode = 'time' AND hourly_rate IS NOT NULL))
);
CREATE INDEX project_status_idx ON project (company_id, status);
CREATE TRIGGER project_touch BEFORE UPDATE ON project FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Forfait : jalons de facturation, chacun en % du montant ; la facture préparée est gardée.
CREATE TABLE project_milestone (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL,
  position    integer NOT NULL,
  label       text NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 120),
  pct         numeric(5,2) NOT NULL CHECK (pct > 0 AND pct <= 100),
  invoice_id  uuid,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, project_id) REFERENCES project (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, invoice_id) REFERENCES sales_document (company_id, id) ON DELETE SET NULL (invoice_id)
);
CREATE INDEX project_milestone_project_idx ON project_milestone (company_id, project_id, position);

-- Coût horaire de chaque employé (charges comprises) ; à défaut, estimé d'après son dernier bulletin.
CREATE TABLE project_cost_rate (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL,
  hourly_cost numeric(18,2) NOT NULL CHECK (hourly_cost >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, employee_id),
  FOREIGN KEY (company_id, employee_id) REFERENCES employee (company_id, id) ON DELETE CASCADE
);

-- Temps passés : une ligne par employé, jour et projet ; une heure facturée en régie garde sa facture.
CREATE TABLE project_time_entry (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL,
  employee_id uuid NOT NULL,
  date        date NOT NULL,
  hours       numeric(5,2) NOT NULL CHECK (hours > 0 AND hours <= 24),
  note        text CHECK (length(note) <= 300),
  billable    boolean NOT NULL DEFAULT true,
  invoice_id  uuid,
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, project_id) REFERENCES project (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, employee_id) REFERENCES employee (company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES sales_document (company_id, id) ON DELETE SET NULL (invoice_id)
);
CREATE INDEX project_time_entry_project_idx ON project_time_entry (company_id, project_id, date);
CREATE INDEX project_time_entry_employee_idx ON project_time_entry (company_id, employee_id, date);

-- Rattachement des documents à un projet (comptabilité analytique : modifiable même après validation).
ALTER TABLE sales_document    ADD COLUMN project_id uuid;
ALTER TABLE purchase_document ADD COLUMN project_id uuid;
ALTER TABLE stock_document    ADD COLUMN project_id uuid;
ALTER TABLE expense_claim     ADD COLUMN project_id uuid;
ALTER TABLE sales_document    ADD CONSTRAINT sales_document_project_fk    FOREIGN KEY (company_id, project_id) REFERENCES project (company_id, id);
ALTER TABLE purchase_document ADD CONSTRAINT purchase_document_project_fk FOREIGN KEY (company_id, project_id) REFERENCES project (company_id, id);
ALTER TABLE stock_document    ADD CONSTRAINT stock_document_project_fk    FOREIGN KEY (company_id, project_id) REFERENCES project (company_id, id);
ALTER TABLE expense_claim     ADD CONSTRAINT expense_claim_project_fk     FOREIGN KEY (company_id, project_id) REFERENCES project (company_id, id);
CREATE INDEX sales_document_project_idx    ON sales_document (company_id, project_id)    WHERE project_id IS NOT NULL;
CREATE INDEX purchase_document_project_idx ON purchase_document (company_id, project_id) WHERE project_id IS NOT NULL;
CREATE INDEX stock_document_project_idx    ON stock_document (company_id, project_id)    WHERE project_id IS NOT NULL;
CREATE INDEX expense_claim_project_idx     ON expense_claim (company_id, project_id)     WHERE project_id IS NOT NULL;

ALTER TABLE project ENABLE ROW LEVEL SECURITY;
ALTER TABLE project FORCE ROW LEVEL SECURITY;
CREATE POLICY project_tenant ON project FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON project TO kora_app;

ALTER TABLE project_milestone ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_milestone FORCE ROW LEVEL SECURITY;
CREATE POLICY project_milestone_tenant ON project_milestone FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON project_milestone TO kora_app;

ALTER TABLE project_cost_rate ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_cost_rate FORCE ROW LEVEL SECURITY;
CREATE POLICY project_cost_rate_tenant ON project_cost_rate FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON project_cost_rate TO kora_app;

ALTER TABLE project_time_entry ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_time_entry FORCE ROW LEVEL SECURITY;
CREATE POLICY project_time_entry_tenant ON project_time_entry FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON project_time_entry TO kora_app;

CREATE FUNCTION projects_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM project WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION projects_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION projects_in_use(uuid) TO kora_platform;
