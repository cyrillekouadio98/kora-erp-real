-- =====================================================================
-- Kora ERP — Migration 0065 : catégories d'articles, photo, fournisseur habituel, disponible en caisse
-- Une catégorie donne ses valeurs par défaut aux articles qu'on y crée : nature (bien ou service), TVA,
-- unité, compte de vente et compte d'achat SYSCOHADA. Factures et clôtures de caisse passent les ventes
-- sur le compte de la catégorie de l'article (701, 702, 706 ou 707) ; sans catégorie, la règle reste
-- 701 pour un bien et 706 pour un service.
-- =====================================================================

CREATE TABLE product_category (
  company_id       uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  name             text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 40),
  kind             text NOT NULL DEFAULT 'good' CHECK (kind IN ('good', 'service')),
  vat_rate         numeric(5,2) NOT NULL DEFAULT 18 CHECK (vat_rate IN (0, 9, 18)),
  unit             text NOT NULL DEFAULT 'Unité' CHECK (length(trim(unit)) BETWEEN 1 AND 20),
  sales_account    text NOT NULL DEFAULT '701000' CHECK (sales_account IN ('701000', '702000', '706000', '707000')),
  purchase_account text NOT NULL DEFAULT '601000' CHECK (purchase_account IN ('601000', '602000', '604000', '605000')),
  position         integer NOT NULL DEFAULT 0,
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id)
);
-- Un nom de catégorie par entreprise, sans tenir compte des majuscules.
CREATE UNIQUE INDEX product_category_name_uq ON product_category (company_id, lower(trim(name)));

-- Catégories saisies en texte libre (migration 0064) : une ligne par nom distinct, valeurs par défaut.
INSERT INTO product_category (company_id, name, position)
SELECT company_id, min(trim(category)), (row_number() OVER (PARTITION BY company_id ORDER BY lower(trim(category))))::int
  FROM product WHERE category IS NOT NULL AND trim(category) <> '' GROUP BY company_id, lower(trim(category));
ALTER TABLE product ADD COLUMN category_id uuid;
UPDATE product p SET category_id = c.id FROM product_category c WHERE c.company_id = p.company_id AND lower(trim(c.name)) = lower(trim(p.category));
DROP INDEX IF EXISTS product_category_idx;
ALTER TABLE product DROP COLUMN category;
ALTER TABLE product ADD CONSTRAINT product_category_fk FOREIGN KEY (company_id, category_id) REFERENCES product_category (company_id, id);
CREATE INDEX product_category_id_idx ON product (company_id, category_id) WHERE category_id IS NOT NULL;

-- Fournisseur habituel (réapprovisionnement), et article proposé ou non à la caisse.
ALTER TABLE product ADD COLUMN supplier_id uuid,
  ADD CONSTRAINT product_supplier_fk FOREIGN KEY (company_id, supplier_id) REFERENCES contact (company_id, id),
  ADD COLUMN pos_available boolean NOT NULL DEFAULT true;

-- Photo de l'article (réduite par le téléphone avant l'envoi).
CREATE TABLE product_photo (
  company_id uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  mime       text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  data       bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, product_id),
  FOREIGN KEY (company_id, product_id) REFERENCES product (company_id, id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['product_category','product_photo']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id())', t || '_tenant', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON product_category TO kora_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON product_photo TO kora_app;
