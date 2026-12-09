-- =====================================================================
-- Kora ERP — Migration 0090 : suppression d'une facture remise en brouillon
-- Une facture (ou un avoir) remise en brouillon garde son numéro. Supprimée, elle libère ce numéro :
-- s'il était le dernier de la séquence, la séquence recule d'un cran ; sinon il est mis de côté ici,
-- et la prochaine pièce émise la même année le reprend. La numérotation reste ainsi sans trou.
-- Les relances notées et les liens de partage de la pièce supprimée disparaissent avec elle.
-- =====================================================================
CREATE TABLE numbering_freed (
  company_id uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  doc_type   text NOT NULL,
  year       integer NOT NULL,
  value      bigint NOT NULL CHECK (value > 0),
  number     text NOT NULL,
  freed_by   uuid REFERENCES user_account(id),
  freed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, doc_type, year, value)
);
ALTER TABLE numbering_freed ENABLE ROW LEVEL SECURITY;
ALTER TABLE numbering_freed FORCE ROW LEVEL SECURITY;
CREATE POLICY numbering_freed_tenant ON numbering_freed FOR ALL TO kora_app
  USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON numbering_freed TO kora_app;   -- UPDATE : requis par le verrou FOR UPDATE

GRANT DELETE ON sales_reminder, document_share TO kora_app;
