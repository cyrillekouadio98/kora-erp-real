-- =====================================================================
-- Kora ERP — Migration 0064 : nouveau point de vente (caisse)
-- Le ticket n'est plus une facture : c'est une vente de caisse (pos_order) rattachée à une session.
-- Pendant la session, les tickets s'accumulent sans toucher au stock ni à la comptabilité ; la clôture
-- sort le stock vendu et passe une écriture récapitulative (journal CA) : 70x ventes, 4431 TVA, et
-- un compte de trésorerie par moyen de paiement (571 caisse, 521 banque, 552 monnaie électronique).
-- Tickets, lignes, paiements et mouvements de caisse ne se modifient jamais : une erreur se corrige par
-- un retour (avoir) lié au ticket d'origine. Une session clôturée est figée.
-- Le plan de salle, l'envoi en cuisine et les fiches techniques sont retirés.
-- =====================================================================

-- ---------------------------------------------------------------- retrait du restaurant
DROP TABLE IF EXISTS kitchen_ticket, table_order_line, table_order, dining_table, dining_area, product_recipe CASCADE;
ALTER TABLE product DROP COLUMN IF EXISTS prep_station;
DELETE FROM company_feature WHERE feature IN ('restaurant_tables', 'recipes');

-- Catégorie d'article : les onglets de la grille de la caisse (Boissons, Épicerie…).
ALTER TABLE product ADD COLUMN category text CHECK (category IS NULL OR length(trim(category)) BETWEEN 1 AND 40);
CREATE INDEX product_category_idx ON product (company_id, category) WHERE category IS NOT NULL;

-- ---------------------------------------------------------------- caisses (pos_config)
ALTER TABLE pos_register RENAME TO pos_config;
ALTER POLICY pos_register_tenant ON pos_config RENAME TO pos_config_tenant;
ALTER POLICY pos_register_site ON pos_config RENAME TO pos_config_site;
ALTER TRIGGER pos_register_touch ON pos_config RENAME TO pos_config_touch;
-- Le client est facultatif : plus de « Client comptoir » imposé.
ALTER TABLE pos_config DROP COLUMN customer_id;
ALTER TABLE pos_config
  -- Préfixe des tickets (C1-000123) et dernier numéro attribué : les tickets se suivent par caisse.
  ADD COLUMN ticket_prefix text,
  ADD COLUMN last_ticket_seq integer NOT NULL DEFAULT 0 CHECK (last_ticket_seq >= 0),
  -- Remise accordée par le caissier sans validation d'un responsable (pourcentage du prix catalogue).
  ADD COLUMN max_discount_pct numeric(5,2) NOT NULL DEFAULT 10 CHECK (max_discount_pct BETWEEN 0 AND 100),
  ADD COLUMN printer_width integer NOT NULL DEFAULT 80 CHECK (printer_width IN (58, 80)),
  ADD COLUMN auto_print boolean NOT NULL DEFAULT false,
  ADD COLUMN receipt_header text CHECK (receipt_header IS NULL OR length(receipt_header) <= 300),
  ADD COLUMN receipt_footer text CHECK (receipt_footer IS NULL OR length(receipt_footer) <= 300);
UPDATE pos_config c SET ticket_prefix = 'C' || x.k
  FROM (SELECT company_id, id, row_number() OVER (PARTITION BY company_id ORDER BY created_at, id) AS k FROM pos_config) x
 WHERE x.company_id = c.company_id AND x.id = c.id;
ALTER TABLE pos_config ALTER COLUMN ticket_prefix SET NOT NULL,
  ADD CONSTRAINT pos_config_prefix_chk CHECK (ticket_prefix ~ '^[A-Z0-9]{1,6}$'),
  ADD CONSTRAINT pos_config_prefix_uq UNIQUE (company_id, ticket_prefix);

-- ---------------------------------------------------------------- moyens de paiement
CREATE TABLE payment_method (
  company_id          uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  name                text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 40),
  type                text NOT NULL CHECK (type IN ('cash', 'card', 'mobile_money', 'bank_transfer')),
  operator            text CHECK (operator IN ('orange', 'mtn', 'moov', 'wave')),
  -- Compte de trésorerie (et donc compte comptable) qui reçoit les encaissements. Les espèces vont sur la
  -- caisse de chaque caisse enregistreuse : le moyen « espèces » n'a pas de compte propre.
  treasury_account_id uuid,
  position            integer NOT NULL DEFAULT 0,
  archived_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, name),
  FOREIGN KEY (company_id, treasury_account_id) REFERENCES treasury_account (company_id, id),
  CONSTRAINT payment_method_operator_chk CHECK ((type = 'mobile_money') = (operator IS NOT NULL)),
  CONSTRAINT payment_method_account_chk CHECK (type = 'cash' OR archived_at IS NOT NULL OR treasury_account_id IS NOT NULL)
);
-- Une seule méthode « espèces » par entreprise.
CREATE UNIQUE INDEX payment_method_cash_uq ON payment_method (company_id) WHERE type = 'cash';

CREATE TABLE pos_config_payment_method (
  company_id        uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  config_id         uuid NOT NULL,
  payment_method_id uuid NOT NULL,
  PRIMARY KEY (company_id, config_id, payment_method_id),
  FOREIGN KEY (company_id, config_id) REFERENCES pos_config (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, payment_method_id) REFERENCES payment_method (company_id, id)
);

-- ---------------------------------------------------------------- sessions
ALTER TABLE pos_session RENAME COLUMN register_id TO config_id;
ALTER INDEX pos_session_register_idx RENAME TO pos_session_config_idx;
ALTER TABLE pos_session RENAME CONSTRAINT pos_session_company_id_register_id_fkey TO pos_session_company_id_config_id_fkey;
-- Sessions de l'ancien point de vente : leurs tickets sont des factures (Ventes), sans vente de caisse.
ALTER TABLE pos_session ADD COLUMN legacy boolean NOT NULL DEFAULT false;
UPDATE pos_session SET legacy = true;
-- Une session restée ouverte est clôturée sans écart (espèces attendues = comptées).
UPDATE pos_session x SET status = 'closed', closed_at = now(), closed_by = x.opened_by, expected_cash = e.v, counted_cash = e.v, difference = 0,
  closing_note = 'Clôturée automatiquement au passage au nouveau point de vente.'
  FROM (SELECT s.company_id, s.id, s.opening_float + coalesce((SELECT sum(p.amount) FROM sales_payment p JOIN sales_document d ON d.company_id = p.company_id AND d.id = p.document_id
                                               WHERE d.company_id = s.company_id AND d.pos_session_id = s.id AND p.method = 'cash'), 0) AS v FROM pos_session s) e
 WHERE e.company_id = x.company_id AND e.id = x.id AND x.status = 'open';

ALTER TABLE pos_session DROP CONSTRAINT pos_session_status_check, DROP CONSTRAINT pos_session_closed_chk;
ALTER TABLE pos_session
  -- open : on vend ; closing : le caissier a compté son tiroir, la vente est bloquée, un responsable valide ;
  -- closed : stock sorti, écriture passée, plus rien ne bouge.
  ADD CONSTRAINT pos_session_status_check CHECK (status IN ('open', 'closing', 'closed')),
  ADD COLUMN counted_by uuid REFERENCES user_account(id),
  ADD COLUMN counted_at timestamptz,
  ADD COLUMN entry_id uuid,
  ADD CONSTRAINT pos_session_entry_fk FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry (company_id, id),
  ADD CONSTRAINT pos_session_counted_chk CHECK (status = 'open' OR counted_cash IS NOT NULL),
  ADD CONSTRAINT pos_session_closed_chk CHECK (status <> 'closed' OR closed_at IS NOT NULL);
-- Une seule session non clôturée par caisse (ouverte ou en clôture).
DROP INDEX pos_session_open_uq;
CREATE UNIQUE INDEX pos_session_open_uq ON pos_session (company_id, config_id) WHERE status <> 'closed';

-- Une session clôturée ne se modifie ni ne se supprime.
CREATE OR REPLACE FUNCTION pos_session_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Une session de caisse ne se supprime pas' USING ERRCODE = 'check_violation'; END IF;
  IF OLD.status = 'closed' THEN RAISE EXCEPTION 'La session % est clôturée : elle ne se modifie plus', OLD.number USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pos_session_lock BEFORE UPDATE OR DELETE ON pos_session FOR EACH ROW EXECUTE FUNCTION pos_session_lock();

-- ---------------------------------------------------------------- tickets
CREATE TABLE pos_order (
  company_id      uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  -- Identifiant créé par l'appareil : une vente rejouée (hors ligne, réseau coupé) n'est jamais comptée deux fois.
  client_uuid     uuid NOT NULL,
  site_id         uuid NOT NULL,
  config_id       uuid NOT NULL,
  session_id      uuid NOT NULL,
  seq             integer NOT NULL CHECK (seq > 0),
  number          text NOT NULL,
  type            text NOT NULL CHECK (type IN ('sale', 'refund')),
  origin_order_id uuid,
  contact_id      uuid,
  cashier_id      uuid NOT NULL REFERENCES user_account(id),
  -- Responsable qui a validé une remise au-delà du plafond de la caisse.
  approved_by     uuid REFERENCES user_account(id),
  -- Retour : motif, et remise en stock de la marchandise rendue.
  reason          text CHECK (reason IS NULL OR length(reason) <= 300),
  restock         boolean NOT NULL DEFAULT true,
  total_discount  numeric(18,2) NOT NULL DEFAULT 0 CHECK (total_discount >= 0),
  total_ht        numeric(18,2) NOT NULL CHECK (total_ht >= 0),
  total_vat       numeric(18,2) NOT NULL CHECK (total_vat >= 0),
  total_ttc       numeric(18,2) NOT NULL CHECK (total_ttc >= 0),
  change_given    numeric(18,2) NOT NULL DEFAULT 0 CHECK (change_given >= 0),
  -- Lien de consultation du ticket (envoi par e-mail ou WhatsApp).
  public_token    text NOT NULL,
  sold_at         timestamptz NOT NULL,
  offline         boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, client_uuid),
  UNIQUE (company_id, config_id, seq),
  UNIQUE (company_id, number),
  UNIQUE (public_token),
  FOREIGN KEY (company_id, site_id) REFERENCES site (company_id, id),
  FOREIGN KEY (company_id, config_id) REFERENCES pos_config (company_id, id),
  FOREIGN KEY (company_id, session_id) REFERENCES pos_session (company_id, id),
  FOREIGN KEY (company_id, origin_order_id) REFERENCES pos_order (company_id, id),
  FOREIGN KEY (company_id, contact_id) REFERENCES contact (company_id, id),
  CONSTRAINT pos_order_totals_chk CHECK (total_ttc = total_ht + total_vat),
  CONSTRAINT pos_order_origin_chk CHECK ((type = 'refund') = (origin_order_id IS NOT NULL))
);
CREATE INDEX pos_order_session_idx ON pos_order (company_id, session_id, seq);
CREATE INDEX pos_order_sold_idx ON pos_order (company_id, sold_at DESC);
CREATE INDEX pos_order_origin_idx ON pos_order (company_id, origin_order_id) WHERE origin_order_id IS NOT NULL;

CREATE TABLE pos_order_line (
  company_id     uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id       uuid NOT NULL,
  position       integer NOT NULL,
  product_id     uuid NOT NULL,
  -- Bien ou service au moment de la vente : choisit le compte 701 ou 706 à la clôture.
  product_kind   text NOT NULL CHECK (product_kind IN ('good', 'service')),
  description    text NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
  unit           text,
  quantity       numeric(18,3) NOT NULL CHECK (quantity > 0),
  -- Prix TTC du catalogue, prix TTC pratiqué, remise TTC de la ligne (prix baissé compris).
  list_price     numeric(18,2) NOT NULL CHECK (list_price >= 0),
  unit_price     numeric(18,2) NOT NULL CHECK (unit_price >= 0),
  discount_pct   numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_pct BETWEEN 0 AND 100),
  discount_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  vat_rate       numeric(5,2) NOT NULL CHECK (vat_rate BETWEEN 0 AND 100),
  total_ht       numeric(18,2) NOT NULL CHECK (total_ht >= 0),
  total_vat      numeric(18,2) NOT NULL CHECK (total_vat >= 0),
  total_ttc      numeric(18,2) NOT NULL CHECK (total_ttc >= 0),
  origin_line_id uuid,
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, order_id, position),
  FOREIGN KEY (company_id, order_id) REFERENCES pos_order (company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES product (company_id, id),
  FOREIGN KEY (company_id, origin_line_id) REFERENCES pos_order_line (company_id, id),
  CONSTRAINT pos_order_line_totals_chk CHECK (total_ttc = total_ht + total_vat)
);
CREATE INDEX pos_order_line_product_idx ON pos_order_line (company_id, product_id);
CREATE INDEX pos_order_line_origin_idx ON pos_order_line (company_id, origin_line_id) WHERE origin_line_id IS NOT NULL;

CREATE TABLE pos_payment (
  company_id        uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id          uuid NOT NULL,
  payment_method_id uuid NOT NULL,
  -- Montant gardé (vente) ou rendu (retour) ; pour les espèces, tendered est ce que le client a donné.
  amount            numeric(18,2) NOT NULL CHECK (amount > 0),
  tendered          numeric(18,2) CHECK (tendered IS NULL OR tendered >= amount),
  reference         text CHECK (reference IS NULL OR length(reference) <= 100),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, order_id) REFERENCES pos_order (company_id, id),
  FOREIGN KEY (company_id, payment_method_id) REFERENCES payment_method (company_id, id)
);
CREATE INDEX pos_payment_order_idx ON pos_payment (company_id, order_id);

-- ---------------------------------------------------------------- mouvements de caisse
CREATE TABLE pos_cash_move (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL,
  session_id  uuid NOT NULL,
  direction   text NOT NULL CHECK (direction IN ('in', 'out')),
  -- Catégorie de trésorerie (contrepartie comptable) : apport ou dépôt (585 virements de fonds), dépense…
  category    text NOT NULL,
  amount      numeric(18,2) NOT NULL CHECK (amount > 0),
  reason      text NOT NULL CHECK (length(trim(reason)) BETWEEN 2 AND 200),
  created_by  uuid NOT NULL REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, site_id) REFERENCES site (company_id, id),
  FOREIGN KEY (company_id, session_id) REFERENCES pos_session (company_id, id)
);
CREATE INDEX pos_cash_move_session_idx ON pos_cash_move (company_id, session_id);

-- Tickets, lignes, paiements et mouvements : insertion seulement (correction par avoir).
CREATE OR REPLACE FUNCTION pos_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Les tickets et mouvements de caisse ne se modifient pas : faites un retour' USING ERRCODE = 'check_violation';
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_order','pos_order_line','pos_payment','pos_cash_move']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION pos_immutable()', t || '_immutable', t);
  END LOOP;
END $$;
-- Un ticket ne s'ajoute qu'à une session ouverte.
CREATE OR REPLACE FUNCTION pos_order_session_open() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pos_session s WHERE s.company_id = NEW.company_id AND s.id = NEW.session_id AND s.status = 'open') THEN
    RAISE EXCEPTION 'La session de caisse n''est pas ouverte' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pos_order_session_open BEFORE INSERT ON pos_order FOR EACH ROW EXECUTE FUNCTION pos_order_session_open();
CREATE TRIGGER pos_cash_move_session_open BEFORE INSERT ON pos_cash_move FOR EACH ROW EXECUTE FUNCTION pos_order_session_open();

-- ---------------------------------------------------------------- code responsable (remises)
CREATE TABLE pos_pin (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,
  pin_hash     text NOT NULL,
  failures     integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, user_id)
);

-- ---------------------------------------------------------------- sécurité
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_method','pos_config_payment_method','pos_order','pos_order_line','pos_payment','pos_cash_move','pos_pin']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id())', t || '_tenant', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['pos_order','pos_cash_move']
  LOOP
    EXECUTE format('CREATE POLICY %I ON %I AS RESTRICTIVE FOR ALL TO kora_app USING (app_site_ids() IS NULL OR site_id = ANY (app_site_ids())) WITH CHECK (app_site_ids() IS NULL OR site_id = ANY (app_site_ids()))', t || '_site', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON payment_method, pos_pin TO kora_app;
GRANT SELECT, INSERT, DELETE ON pos_config_payment_method TO kora_app;
GRANT SELECT, INSERT ON pos_order, pos_order_line, pos_payment, pos_cash_move TO kora_app;

-- ---------------------------------------------------------------- comptabilité et trésorerie
ALTER TABLE journal_entry DROP CONSTRAINT journal_entry_source_type_chk;
ALTER TABLE journal_entry ADD CONSTRAINT journal_entry_source_type_chk
  CHECK (source_type IN ('manual','sales_document','purchase_document','treasury_movement','treasury_opening','stock_opening','stock_variation','payroll_run','year_closing','formation','fixed_asset','pos_session','reversal'));
ALTER TABLE treasury_movement DROP CONSTRAINT treasury_movement_source_type_chk;
ALTER TABLE treasury_movement ADD CONSTRAINT treasury_movement_source_type_chk
  CHECK (source_type IN ('sales_payment','purchase_payment','sales_refund','payroll','expense','income','transfer','cash_count','stock_purchase','formation','pos_session','reversal'));

-- Journal des caisses, pour les entreprises existantes et les nouvelles.
INSERT INTO journal (company_id, code, name) SELECT DISTINCT company_id, 'CA', 'Caisses' FROM journal ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION seed_accounting_extra(p_company uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO ledger_account (company_id, code, name, is_system) VALUES (p_company, '438000', 'Autres organismes sociaux (CMU)', true) ON CONFLICT DO NOTHING;
  SELECT seed_accounting_formation(p_company);
  SELECT seed_accounting_assets(p_company);
  INSERT INTO journal (company_id, code, name) VALUES (p_company, 'CA', 'Caisses') ON CONFLICT DO NOTHING;
$$;

-- ---------------------------------------------------------------- permissions
-- pos.create → pos.sell ; pos.validate → retours, remises hors plafond, validation de clôture ; pos.export disparaît.
UPDATE role SET permissions = (
  SELECT coalesce(array_agg(DISTINCT p ORDER BY p), '{}') FROM (
    SELECT CASE WHEN x = 'pos.create' THEN 'pos.sell' ELSE x END AS p FROM unnest(permissions) x WHERE x NOT IN ('pos.validate', 'pos.export')
    UNION SELECT unnest(ARRAY['pos.refund', 'pos.discount_override', 'pos.session_close']) WHERE 'pos.validate' = ANY (permissions)
  ) s), updated_at = now()
 WHERE permissions && ARRAY['pos.create', 'pos.validate', 'pos.export'];
UPDATE role SET permissions = (SELECT array_agg(DISTINCT p ORDER BY p) FROM unnest(permissions || ARRAY['pos.read','pos.sell','pos.refund','pos.discount_override','pos.session_close','pos.admin']) p), updated_at = now()
 WHERE is_system AND key = 'owner';
