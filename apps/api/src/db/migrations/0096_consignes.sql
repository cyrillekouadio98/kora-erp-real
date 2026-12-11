-- =====================================================================
-- Kora ERP — Migration 0096 : consignes d'emballages (casiers, bouteilles)
-- Types d'emballages consignés et leurs mouvements : reçus du fournisseur (consigne payée, compte 4094), rendus au
-- fournisseur, prêtés au client (consigne encaissée, compte 4194), rendus par le client. Les quantités donnent le parc
-- d'emballages ; l'argent passe par le tiroir d'une caisse (session ouverte) ou par un compte de trésorerie.
-- =====================================================================
CREATE TABLE deposit_item (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 80),
  unit_price  numeric(18,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id)
);
CREATE UNIQUE INDEX deposit_item_name ON deposit_item (company_id, lower(trim(name)));

CREATE TABLE deposit_move (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  date         date NOT NULL,
  side         text NOT NULL CHECK (side IN ('customer','supplier')),
  kind         text NOT NULL CHECK (kind IN ('out','return')),
  contact_id   uuid,
  item_id      uuid NOT NULL,
  quantity     integer NOT NULL CHECK (quantity > 0),
  unit_price   numeric(18,2) NOT NULL CHECK (unit_price >= 0),
  amount       numeric(18,2) NOT NULL CHECK (amount >= 0),
  account_id   uuid,
  treasury_movement_id uuid,
  pos_session_id uuid,
  pos_cash_move_id uuid,
  note         text,
  created_by   uuid REFERENCES user_account(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES user_account(id),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, item_id) REFERENCES deposit_item(company_id, id),
  CHECK (side = 'customer' OR contact_id IS NOT NULL)
);
CREATE INDEX deposit_move_item ON deposit_move (company_id, item_id) WHERE cancelled_at IS NULL;

ALTER TABLE deposit_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE deposit_item FORCE ROW LEVEL SECURITY;
CREATE POLICY deposit_item_tenant ON deposit_item FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
ALTER TABLE deposit_move ENABLE ROW LEVEL SECURITY;
ALTER TABLE deposit_move FORCE ROW LEVEL SECURITY;
CREATE POLICY deposit_move_tenant ON deposit_move FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE ON deposit_item, deposit_move TO kora_app;

ALTER TABLE treasury_movement DROP CONSTRAINT treasury_movement_source_type_chk;
ALTER TABLE treasury_movement ADD CONSTRAINT treasury_movement_source_type_chk
  CHECK (source_type IN ('sales_payment','purchase_payment','sales_refund','payroll','expense','income','transfer','cash_count','stock_purchase','formation','pos_session','reversal','deposit'));
