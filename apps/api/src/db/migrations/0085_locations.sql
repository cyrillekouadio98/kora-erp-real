-- =====================================================================
-- Kora ERP — Migration 0085 : gestion locative (fonctionnalité « rentals », désactivée par défaut)
-- L'entreprise loue ses propres biens : immeubles (ou terrains) découpés en lots (appartements, magasins,
-- bureaux…), baux signés avec des locataires (contacts). Chaque période du bail donne un appel de loyer :
-- une facture de vente (loyer + charges), préparée en brouillon puis émise. Une fois réglée, elle donne
-- la quittance. La caution encaissée est un dépôt reçu (compte 165), restituée à la sortie du locataire.
-- =====================================================================

CREATE TABLE rental_property (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 120),
  address     text CHECK (length(address) <= 200),
  city        text CHECK (length(city) <= 80),
  site_id     uuid NOT NULL,
  notes       text CHECK (length(notes) <= 2000),
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, site_id) REFERENCES site (company_id, id)
);
CREATE TRIGGER rental_property_site BEFORE INSERT ON rental_property FOR EACH ROW EXECUTE FUNCTION assign_site();

CREATE TABLE rental_unit (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL,
  name         text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  kind         text NOT NULL DEFAULT 'apartment' CHECK (kind IN ('apartment', 'house', 'studio', 'room', 'shop', 'office', 'warehouse', 'land', 'parking', 'other')),
  area         numeric(10,2) CHECK (area IS NULL OR area > 0),
  -- Loyer et charges proposés au prochain bail (mensuels, hors taxes).
  rent         numeric(18,2) CHECK (rent IS NULL OR rent >= 0),
  charges      numeric(18,2) CHECK (charges IS NULL OR charges >= 0),
  notes        text CHECK (length(notes) <= 1000),
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, property_id, name),
  FOREIGN KEY (company_id, property_id) REFERENCES rental_property (company_id, id)
);

CREATE TABLE rental_lease (
  company_id         uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  number             text NOT NULL,
  unit_id            uuid NOT NULL,
  contact_id         uuid NOT NULL,
  site_id            uuid NOT NULL,
  start_date         date NOT NULL,
  end_date           date CHECK (end_date IS NULL OR end_date >= start_date),
  periodicity        text NOT NULL DEFAULT 'monthly' CHECK (periodicity IN ('monthly', 'quarterly')),
  -- Montants mensuels hors taxes ; un trimestre est facturé 3 mois.
  rent               numeric(18,2) NOT NULL CHECK (rent > 0),
  charges            numeric(18,2) NOT NULL DEFAULT 0 CHECK (charges >= 0),
  vat_rate           numeric(5,2) NOT NULL DEFAULT 0 CHECK (vat_rate >= 0 AND vat_rate <= 100),
  -- Jours accordés pour payer après le début de la période (échéance de l'appel de loyer).
  payment_days       integer NOT NULL DEFAULT 5 CHECK (payment_days BETWEEN 0 AND 60),
  deposit            numeric(18,2) NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  deposit_movement_id uuid,
  deposit_refund_movement_id uuid,
  periods_billed     integer NOT NULL DEFAULT 0 CHECK (periods_billed >= 0),
  next_date          date NOT NULL,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  notes              text CHECK (length(notes) <= 2000),
  created_by         uuid REFERENCES user_account(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, number),
  FOREIGN KEY (company_id, unit_id) REFERENCES rental_unit (company_id, id),
  FOREIGN KEY (company_id, contact_id) REFERENCES contact (company_id, id),
  FOREIGN KEY (company_id, site_id) REFERENCES site (company_id, id),
  FOREIGN KEY (company_id, deposit_movement_id) REFERENCES treasury_movement (company_id, id),
  FOREIGN KEY (company_id, deposit_refund_movement_id) REFERENCES treasury_movement (company_id, id)
);
CREATE INDEX rental_lease_unit_idx ON rental_lease (company_id, unit_id, start_date);
CREATE INDEX rental_lease_due_idx ON rental_lease (company_id, next_date) WHERE status = 'active';

ALTER TABLE sales_document ADD COLUMN lease_id uuid;
ALTER TABLE sales_document ADD CONSTRAINT sales_document_lease_fk FOREIGN KEY (company_id, lease_id) REFERENCES rental_lease (company_id, id);
CREATE UNIQUE INDEX sales_document_lease_period_idx ON sales_document (company_id, lease_id, period_start) WHERE lease_id IS NOT NULL;

ALTER TABLE rental_property ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_property FORCE ROW LEVEL SECURITY;
CREATE POLICY rental_property_tenant ON rental_property FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON rental_property TO kora_app;

ALTER TABLE rental_unit ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_unit FORCE ROW LEVEL SECURITY;
CREATE POLICY rental_unit_tenant ON rental_unit FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON rental_unit TO kora_app;

ALTER TABLE rental_lease ENABLE ROW LEVEL SECURITY;
ALTER TABLE rental_lease FORCE ROW LEVEL SECURITY;
CREATE POLICY rental_lease_tenant ON rental_lease FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON rental_lease TO kora_app;

CREATE FUNCTION rentals_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM rental_property WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION rentals_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rentals_in_use(uuid) TO kora_platform;
