-- =====================================================================
-- Kora ERP — Migration 0079 : contrats et abonnements clients (fonctionnalité « contracts », désactivée par défaut)
-- Un contrat facture des lignes fixes à intervalle régulier (mensuel, trimestriel, semestriel, annuel), à échoir :
-- au début de chaque période, Kora prépare la facture en brouillon, que l'entreprise vérifie puis émet.
-- Chaque facture garde le contrat et la période couverte ; une période n'est jamais facturée deux fois.
-- =====================================================================

CREATE TABLE sales_contract (
  company_id     uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  number         text NOT NULL,
  contact_id     uuid NOT NULL,
  site_id        uuid,
  title          text NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 120),
  periodicity    text NOT NULL CHECK (periodicity IN ('monthly', 'quarterly', 'semiannual', 'yearly')),
  start_date     date NOT NULL,
  end_date       date CHECK (end_date IS NULL OR end_date >= start_date),
  -- Nombre de périodes déjà préparées ; la prochaine commence à start_date + periods_billed × durée.
  periods_billed integer NOT NULL DEFAULT 0 CHECK (periods_billed >= 0),
  next_date      date NOT NULL,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'ended')),
  notes          text CHECK (length(notes) <= 2000),
  created_by     uuid REFERENCES user_account(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, contact_id) REFERENCES contact (company_id, id),
  FOREIGN KEY (company_id, site_id) REFERENCES site (company_id, id)
);
CREATE INDEX sales_contract_due_idx ON sales_contract (company_id, next_date) WHERE status = 'active';

CREATE TABLE sales_contract_line (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  contract_id  uuid NOT NULL,
  position     integer NOT NULL,
  product_id   uuid,
  description  text NOT NULL CHECK (length(trim(description)) > 0),
  quantity     numeric(18,3) NOT NULL CHECK (quantity > 0),
  unit_price   numeric(18,2) NOT NULL CHECK (unit_price >= 0),
  discount_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_pct >= 0 AND discount_pct <= 100),
  vat_rate     numeric(5,2) NOT NULL,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, contract_id) REFERENCES sales_contract (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, product_id) REFERENCES product (company_id, id)
);
CREATE INDEX sales_contract_line_contract_idx ON sales_contract_line (company_id, contract_id, position);

ALTER TABLE sales_document
  ADD COLUMN contract_id  uuid,
  ADD COLUMN period_start date,
  ADD COLUMN period_end   date;
ALTER TABLE sales_document ADD CONSTRAINT sales_document_contract_fk FOREIGN KEY (company_id, contract_id) REFERENCES sales_contract (company_id, id);
CREATE UNIQUE INDEX sales_document_contract_period_idx ON sales_document (company_id, contract_id, period_start) WHERE contract_id IS NOT NULL;

ALTER TABLE sales_contract ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_contract FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_contract_tenant ON sales_contract FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON sales_contract TO kora_app;

ALTER TABLE sales_contract_line ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_contract_line FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_contract_line_tenant ON sales_contract_line FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON sales_contract_line TO kora_app;

-- Tournée quotidienne : entreprises ayant des contrats actifs arrivés à échéance (lecture plateforme).
GRANT SELECT ON sales_contract TO kora_platform;
CREATE POLICY sales_contract_platform ON sales_contract FOR SELECT TO kora_platform USING (true);

CREATE FUNCTION contracts_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM sales_contract WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION contracts_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION contracts_in_use(uuid) TO kora_platform;
