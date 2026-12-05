-- =====================================================================
-- Kora ERP — Migration 0080 : acceptation des devis en ligne (fonctionnalité « quote_acceptance », désactivée par défaut)
-- Depuis le lien de consultation reçu par e-mail, le client accepte (« Bon pour accord ») ou refuse un devis envoyé
-- et encore valable. Le nom saisi, la date et le commentaire éventuel sont conservés sur le devis.
-- =====================================================================

ALTER TABLE sales_document
  ADD COLUMN online_decision_at      timestamptz,
  ADD COLUMN online_decision_name    text CHECK (length(online_decision_name) <= 120),
  ADD COLUMN online_decision_comment text CHECK (length(online_decision_comment) <= 1000);

CREATE FUNCTION quote_acceptance_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM sales_document WHERE company_id = p_company AND online_decision_at IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION quote_acceptance_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION quote_acceptance_in_use(uuid) TO kora_platform;
