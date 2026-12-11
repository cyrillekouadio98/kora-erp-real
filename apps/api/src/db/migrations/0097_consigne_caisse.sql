-- =====================================================================
-- Kora ERP — Migration 0097 : consigne des emballages à la caisse
-- Un article est lié à son emballage consigné (une bière 65 cl → une bouteille 65 cl). Une vente « à emporter »
-- ajoute la consigne au ticket : encaissée avec la vente, comptabilisée au 4194 à la clôture de la session.
-- =====================================================================
CREATE TABLE product_deposit (
  company_id uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  item_id    uuid NOT NULL,
  quantity   numeric(12,3) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, product_id),
  FOREIGN KEY (company_id, item_id) REFERENCES deposit_item(company_id, id)
);
ALTER TABLE product_deposit ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_deposit FORCE ROW LEVEL SECURITY;
CREATE POLICY product_deposit_tenant ON product_deposit FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON product_deposit TO kora_app;

ALTER TABLE pos_order ADD COLUMN deposit_total numeric(18,2) NOT NULL DEFAULT 0 CHECK (deposit_total >= 0);
ALTER TABLE deposit_move ADD COLUMN pos_order_id uuid;
CREATE INDEX deposit_move_order ON deposit_move (company_id, pos_order_id) WHERE pos_order_id IS NOT NULL;
