-- =====================================================================
-- Kora ERP — Migration 0084 : gestion de flotte (fonctionnalité « fleet », désactivée par défaut)
-- Véhicules de l'entreprise, échéances administratives (assurance, visite technique, vignette…) avec alerte
-- avant expiration, et dépenses par véhicule (carburant, entretien, réparations…) : une dépense payée depuis
-- la caisse, la banque ou le mobile money crée la dépense de trésorerie (et donc son écriture comptable).
-- =====================================================================

CREATE TABLE fleet_vehicle (
  company_id          uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  plate               text NOT NULL CHECK (length(trim(plate)) BETWEEN 2 AND 20),
  kind                text NOT NULL DEFAULT 'car' CHECK (kind IN ('car', 'pickup', 'van', 'truck', 'motorbike', 'machine', 'other')),
  make                text CHECK (length(make) <= 60),
  model               text CHECK (length(model) <= 60),
  fuel                text NOT NULL DEFAULT 'diesel' CHECK (fuel IN ('diesel', 'petrol', 'electric', 'hybrid', 'other')),
  year                integer CHECK (year BETWEEN 1950 AND 2100),
  site_id             uuid NOT NULL,
  driver_id           uuid,
  fixed_asset_id      uuid,
  -- Compteur saisi à la création ; le kilométrage courant est le plus élevé entre lui et les relevés des dépenses.
  initial_odometer    integer NOT NULL DEFAULT 0 CHECK (initial_odometer >= 0),
  -- Vidange / révision : tous les N km, à partir du dernier entretien enregistré (ou du compteur initial).
  service_interval_km integer CHECK (service_interval_km IS NULL OR service_interval_km BETWEEN 500 AND 200000),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'repair', 'retired')),
  notes               text CHECK (length(notes) <= 2000),
  created_by          uuid REFERENCES user_account(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, site_id) REFERENCES site (company_id, id),
  FOREIGN KEY (company_id, driver_id) REFERENCES employee (company_id, id),
  FOREIGN KEY (company_id, fixed_asset_id) REFERENCES fixed_asset (company_id, id)
);
-- Une immatriculation par entreprise (sans tenir compte des espaces ni de la casse).
CREATE UNIQUE INDEX fleet_vehicle_plate_idx ON fleet_vehicle (company_id, upper(regexp_replace(plate, '\s', '', 'g')));
CREATE TRIGGER fleet_vehicle_site BEFORE INSERT ON fleet_vehicle FOR EACH ROW EXECUTE FUNCTION assign_site();

-- Échéances : chaque renouvellement est une nouvelle ligne ; la plus récente de chaque nature fait foi.
CREATE TABLE fleet_document (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  vehicle_id  uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('insurance', 'inspection', 'vignette', 'transport_permit', 'parking', 'other')),
  label       text CHECK (length(label) <= 120),
  reference   text CHECK (length(reference) <= 60),
  start_date  date,
  expires_on  date NOT NULL CHECK (start_date IS NULL OR expires_on >= start_date),
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, vehicle_id) REFERENCES fleet_vehicle (company_id, id) ON DELETE CASCADE
);
CREATE INDEX fleet_document_vehicle_idx ON fleet_document (company_id, vehicle_id, kind, expires_on);

CREATE TABLE fleet_cost (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  vehicle_id  uuid NOT NULL,
  date        date NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('fuel', 'service', 'repair', 'tires', 'insurance', 'tax', 'fine', 'toll', 'other')),
  label       text NOT NULL CHECK (length(trim(label)) BETWEEN 2 AND 200),
  amount      numeric(18,2) NOT NULL CHECK (amount > 0),
  liters      numeric(10,2) CHECK (liters IS NULL OR liters > 0),
  odometer    integer CHECK (odometer IS NULL OR odometer >= 0),
  supplier    text CHECK (length(supplier) <= 120),
  -- Dépense de trésorerie créée quand la dépense est payée depuis un compte de Kora.
  movement_id uuid,
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, vehicle_id) REFERENCES fleet_vehicle (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, movement_id) REFERENCES treasury_movement (company_id, id)
);
CREATE INDEX fleet_cost_vehicle_idx ON fleet_cost (company_id, vehicle_id, date);
CREATE INDEX fleet_cost_date_idx ON fleet_cost (company_id, date);

ALTER TABLE fleet_vehicle ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_vehicle FORCE ROW LEVEL SECURITY;
CREATE POLICY fleet_vehicle_tenant ON fleet_vehicle FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON fleet_vehicle TO kora_app;

ALTER TABLE fleet_document ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_document FORCE ROW LEVEL SECURITY;
CREATE POLICY fleet_document_tenant ON fleet_document FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON fleet_document TO kora_app;

ALTER TABLE fleet_cost ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_cost FORCE ROW LEVEL SECURITY;
CREATE POLICY fleet_cost_tenant ON fleet_cost FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON fleet_cost TO kora_app;

CREATE FUNCTION fleet_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM fleet_vehicle WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION fleet_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleet_in_use(uuid) TO kora_platform;
