-- =====================================================================
-- Kora ERP — Migration 0076 : chargement des factures fournisseurs (fonctionnalité « supplier_invoice_capture », désactivée par défaut)
-- Le PDF (ou la photo) de la facture reçue est lu dans le navigateur ; Kora prépare le brouillon de facture
-- fournisseur (fournisseur, référence, dates, lignes, TVA) et garde le fichier joint au document.
-- =====================================================================

CREATE TABLE purchase_attachment (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL,
  file_name   text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 160),
  mime        text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  size        integer NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  data        bytea NOT NULL,
  uploaded_by uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, document_id) REFERENCES purchase_document (company_id, id) ON DELETE CASCADE
);
CREATE INDEX purchase_attachment_document_idx ON purchase_attachment (company_id, document_id);

ALTER TABLE purchase_attachment ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_attachment FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_attachment_tenant ON purchase_attachment FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON purchase_attachment TO kora_app;

CREATE FUNCTION supplier_invoice_capture_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM purchase_attachment WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION supplier_invoice_capture_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION supplier_invoice_capture_in_use(uuid) TO kora_platform;
