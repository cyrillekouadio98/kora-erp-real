-- =====================================================================
-- Kora ERP — Migration 0071 : pièces justificatives des écritures (fonctionnalité « entry_attachments », désactivée par défaut)
-- Photo ou PDF (5 Mo au plus) joint à une écriture, brouillon ou validée : facture, reçu, relevé, contrat…
-- La pièce ne modifie pas l'écriture ; elle se retire tant que la période de l'écriture n'est pas clôturée.
-- =====================================================================

CREATE TABLE journal_attachment (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  entry_id    uuid NOT NULL,
  file_name   text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 160),
  mime        text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  size        integer NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  data        bytea NOT NULL,
  uploaded_by uuid REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry (company_id, id) ON DELETE CASCADE
);
CREATE INDEX journal_attachment_entry_idx ON journal_attachment (company_id, entry_id);

ALTER TABLE journal_attachment ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_attachment FORCE ROW LEVEL SECURITY;
CREATE POLICY journal_attachment_tenant ON journal_attachment FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON journal_attachment TO kora_app;

CREATE FUNCTION entry_attachments_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM journal_attachment WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION entry_attachments_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION entry_attachments_in_use(uuid) TO kora_platform;
