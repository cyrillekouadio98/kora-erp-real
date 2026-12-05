-- =====================================================================
-- Kora ERP — Migration 0077 : validation des achats (fonctionnalité « purchase_approvals », désactivée par défaut)
-- L'entreprise définit des paliers de montant TTC, chacun confié à un rôle. Un bon de commande ou une facture fournisseur
-- (hors facture issue d'une commande validée, à montant égal ou inférieur) qui atteint un palier doit être approuvé,
-- palier par palier, avant d'être validé. Chaque soumission, accord ou refus est conservé.
-- =====================================================================

CREATE TABLE purchase_approval_level (
  company_id uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  min_amount numeric(18,2) NOT NULL CHECK (min_amount > 0),
  role_id    uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, min_amount),
  FOREIGN KEY (company_id, role_id) REFERENCES role (company_id, id)
);

-- État de l'approbation du brouillon : null (pas demandée), en attente, approuvé ou refusé.
-- La « manche » change à chaque modification du brouillon : les accords d'une manche précédente ne comptent plus.
ALTER TABLE purchase_document
  ADD COLUMN approval_status text CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  ADD COLUMN approval_round  integer NOT NULL DEFAULT 0;

CREATE TABLE purchase_approval (
  company_id  uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL,
  round       integer NOT NULL,
  action      text NOT NULL CHECK (action IN ('submitted', 'approved', 'rejected')),
  -- Palier concerné (montant et rôle au moment de la décision) ; null pour une soumission.
  level_amount numeric(18,2),
  role_name   text,
  comment     text CHECK (length(comment) <= 1000),
  user_id     uuid NOT NULL REFERENCES user_account(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, document_id) REFERENCES purchase_document (company_id, id) ON DELETE CASCADE
);
CREATE INDEX purchase_approval_document_idx ON purchase_approval (company_id, document_id, created_at);
CREATE INDEX purchase_document_approval_idx ON purchase_document (company_id) WHERE approval_status = 'pending';

ALTER TABLE purchase_approval_level ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_approval_level FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_approval_level_tenant ON purchase_approval_level FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, DELETE ON purchase_approval_level TO kora_app;

ALTER TABLE purchase_approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_approval FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_approval_tenant ON purchase_approval FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT ON purchase_approval TO kora_app;

CREATE FUNCTION purchase_approvals_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM purchase_approval_level WHERE company_id = p_company)
      OR EXISTS (SELECT 1 FROM purchase_approval WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION purchase_approvals_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purchase_approvals_in_use(uuid) TO kora_platform;
