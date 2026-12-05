-- =====================================================================
-- Kora ERP — Migration 0083 : facture normalisée électronique (FNE) de la DGI (fonctionnalité « fne », désactivée par défaut)
-- Kora reste le logiciel de facturation : une facture (ou un avoir) émise est envoyée par API à la plateforme FNE,
-- qui la certifie et renvoie le « sticker » : numéro FNE (NCC + année + série), lien de vérification (QR code).
--   · paramètres par entreprise : environnement (test ou production), clé API chiffrée, code DGI du taux 0 % ;
--   · chaque site Kora est rattaché à un établissement et un point de vente déclarés dans l'espace FNE ;
--   · le tiers « administration publique » est facturé en B2G.
-- Une pièce certifiée ne revient plus en brouillon : elle se corrige par un avoir, lui aussi certifié.
-- =====================================================================

CREATE TABLE fne_settings (
  company_id     uuid PRIMARY KEY REFERENCES company(id) ON DELETE CASCADE,
  environment    text NOT NULL DEFAULT 'test' CHECK (environment IN ('test', 'prod')),
  api_key_enc    text,                                   -- clé API de l'espace FNE, chiffrée (AES-256-GCM)
  api_key_hint   text CHECK (length(api_key_hint) <= 8), -- 4 derniers caractères, pour reconnaître la clé
  zero_vat_code  text NOT NULL DEFAULT 'TVAD' CHECK (zero_vat_code IN ('TVAC', 'TVAD')),
  sticker_balance integer,                               -- solde de stickers renvoyé par la dernière certification
  sticker_warning boolean NOT NULL DEFAULT false,
  balance_at     timestamptz,
  updated_by     uuid REFERENCES user_account(id),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE fne_site (
  company_id    uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  site_id       uuid NOT NULL,
  establishment text NOT NULL CHECK (length(trim(establishment)) BETWEEN 1 AND 120),
  point_of_sale text NOT NULL CHECK (length(trim(point_of_sale)) BETWEEN 1 AND 120),
  PRIMARY KEY (company_id, site_id),
  FOREIGN KEY (company_id, site_id) REFERENCES site (company_id, id) ON DELETE CASCADE
);

ALTER TABLE contact ADD COLUMN public_body boolean NOT NULL DEFAULT false;

ALTER TABLE sales_document
  ADD COLUMN fne_reference      text,          -- numéro FNE, ex. 9606123E25000000019 (A… pour un avoir)
  ADD COLUMN fne_verify_url     text,          -- lien de vérification, à afficher en QR code
  ADD COLUMN fne_invoice_id     text,          -- identifiant de la facture sur la plateforme (pour ses avoirs)
  ADD COLUMN fne_items          jsonb,         -- facture : identifiants FNE des lignes ; avoir : lignes et quantités reprises
  ADD COLUMN fne_environment    text CHECK (fne_environment IN ('test', 'prod')),
  ADD COLUMN fne_template       text CHECK (fne_template IN ('B2B', 'B2C', 'B2G', 'B2F')),
  ADD COLUMN fne_payment_method text,
  ADD COLUMN fne_amount         numeric(18,2), -- total TTC calculé par la plateforme
  ADD COLUMN fne_certified_at   timestamptz,
  ADD COLUMN fne_certified_by   uuid REFERENCES user_account(id),
  ADD CONSTRAINT sales_document_fne_chk CHECK (fne_reference IS NULL OR (status <> 'draft' AND type IN ('invoice', 'credit_note')));
CREATE UNIQUE INDEX sales_document_fne_ref_idx ON sales_document (company_id, fne_reference) WHERE fne_reference IS NOT NULL;

-- Une pièce certifiée garde son sticker et ne revient pas en brouillon.
CREATE OR REPLACE FUNCTION sales_document_fne_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.fne_reference IS NOT NULL AND (NEW.fne_reference, NEW.fne_verify_url, NEW.fne_invoice_id, NEW.fne_items, NEW.fne_environment, NEW.fne_amount)
     IS DISTINCT FROM (OLD.fne_reference, OLD.fne_verify_url, OLD.fne_invoice_id, OLD.fne_items, OLD.fne_environment, OLD.fne_amount) THEN
    RAISE EXCEPTION 'pièce certifiée FNE : certification non modifiable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_document_fne_lock BEFORE UPDATE ON sales_document FOR EACH ROW EXECUTE FUNCTION sales_document_fne_lock();

ALTER TABLE fne_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE fne_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY fne_settings_tenant ON fne_settings FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON fne_settings TO kora_app;

ALTER TABLE fne_site ENABLE ROW LEVEL SECURITY;
ALTER TABLE fne_site FORCE ROW LEVEL SECURITY;
CREATE POLICY fne_site_tenant ON fne_site FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON fne_site TO kora_app;

CREATE FUNCTION fne_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM sales_document WHERE company_id = p_company AND fne_reference IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION fne_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fne_in_use(uuid) TO kora_platform;
