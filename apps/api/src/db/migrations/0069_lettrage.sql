-- =====================================================================
-- Kora ERP — Migration 0069 : lettrage des comptes de tiers (fonctionnalité « lettering », désactivée par défaut)
-- Un lettrage rapproche des lignes d'écritures validées d'un même compte et d'un même tiers dont les débits égalent
-- les crédits (une facture et son règlement, une facture et son avoir…). Il reçoit un code par compte (AA, AB…).
-- Les lignes validées étant verrouillées, le lettrage vit dans ses propres tables : les écritures ne sont pas modifiées.
-- =====================================================================

CREATE TABLE lettering (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  account_code text NOT NULL,
  contact_id   uuid,
  code         text NOT NULL CHECK (code ~ '^[A-Z]{2,4}$'),
  amount       numeric(18,2) NOT NULL CHECK (amount > 0),
  auto         boolean NOT NULL DEFAULT false,
  created_by   uuid REFERENCES user_account(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, account_code, code),
  FOREIGN KEY (company_id, account_code) REFERENCES ledger_account (company_id, code),
  FOREIGN KEY (company_id, contact_id) REFERENCES contact (company_id, id)
);
CREATE INDEX lettering_party_idx ON lettering (company_id, account_code, contact_id);

-- Une ligne d'écriture appartient au plus à un lettrage.
CREATE TABLE lettering_line (
  company_id   uuid NOT NULL,
  line_id      uuid NOT NULL,
  lettering_id uuid NOT NULL,
  PRIMARY KEY (company_id, line_id),
  FOREIGN KEY (company_id, line_id) REFERENCES journal_line (company_id, id),
  FOREIGN KEY (company_id, lettering_id) REFERENCES lettering (company_id, id) ON DELETE CASCADE
);
CREATE INDEX lettering_line_lettering_idx ON lettering_line (company_id, lettering_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['lettering', 'lettering_line']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id())', t || '_tenant', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, DELETE ON lettering, lettering_line TO kora_app;

-- La console éditeur sait si le lettrage a servi (la fonctionnalité ne se désactive plus), sans lire la comptabilité.
CREATE FUNCTION lettering_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM lettering WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION lettering_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lettering_in_use(uuid) TO kora_platform;
