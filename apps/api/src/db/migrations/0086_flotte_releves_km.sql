-- Flotte : relevés de compteur kilométrique, indépendants des dépenses.
-- Le kilométrage d'un véhicule est le plus élevé des relevés, des compteurs saisis sur les dépenses et du compteur à la mise en flotte.
CREATE TABLE fleet_odometer (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  vehicle_id  uuid NOT NULL,
  date        date NOT NULL,
  odometer    integer NOT NULL CHECK (odometer >= 0),
  note        text CHECK (length(note) <= 200),
  created_by  uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, vehicle_id) REFERENCES fleet_vehicle (company_id, id) ON DELETE CASCADE
);
CREATE INDEX fleet_odometer_vehicle_idx ON fleet_odometer (company_id, vehicle_id, date);

ALTER TABLE fleet_odometer ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_odometer FORCE ROW LEVEL SECURITY;
CREATE POLICY fleet_odometer_tenant ON fleet_odometer FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON fleet_odometer TO kora_app;
