-- =====================================================================
-- Kora ERP — Migration 0095 : additions ouvertes au point de vente
-- Une table ou un client garde son addition ouverte : on y ajoute des articles au fil de la soirée, puis on
-- l'encaisse en une vente. L'addition encaissée garde le ticket qui l'a soldée ; une addition annulée garde son motif.
-- =====================================================================
CREATE TABLE pos_tab (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  site_id      uuid NOT NULL,
  config_id    uuid NOT NULL,
  name         text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
  contact_id   uuid,
  lines        jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_ttc    numeric(18,2) NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','cancelled')),
  order_id     uuid,
  reason       text,
  opened_by    uuid NOT NULL REFERENCES user_account(id),
  opened_at    timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid REFERENCES user_account(id),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  closed_by    uuid REFERENCES user_account(id),
  closed_at    timestamptz,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, config_id) REFERENCES pos_config(company_id, id)
);
CREATE INDEX pos_tab_open ON pos_tab (company_id, config_id) WHERE status = 'open';
CREATE UNIQUE INDEX pos_tab_order ON pos_tab (company_id, order_id) WHERE order_id IS NOT NULL;
ALTER TABLE pos_tab ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_tab FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_tab_tenant ON pos_tab FOR ALL TO kora_app
  USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
CREATE POLICY pos_tab_site ON pos_tab AS RESTRICTIVE FOR ALL TO kora_app
  USING (app_site_ids() IS NULL OR site_id = ANY (app_site_ids())) WITH CHECK (app_site_ids() IS NULL OR site_id = ANY (app_site_ids()));
GRANT SELECT, INSERT, UPDATE ON pos_tab TO kora_app;
