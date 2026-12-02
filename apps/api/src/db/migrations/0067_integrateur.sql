-- =====================================================================
-- Kora ERP — Migration 0067 : rôle plateforme « intégrateur »
-- L'intégrateur de l'éditeur entre dans n'importe quelle entreprise depuis la console, sans demande
-- d'accord, avec le rôle « Propriétaire / administrateur ». Son adhésion est marquée (is_integrator) :
-- elle apparaît dans la liste des utilisateurs du client, ne compte pas dans le quota d'utilisateurs,
-- et chaque entrée est inscrite au journal d'audit de l'entreprise.
-- =====================================================================

ALTER TABLE platform_role_assignment DROP CONSTRAINT platform_role_assignment_role_check;
ALTER TABLE platform_role_assignment ADD CONSTRAINT platform_role_assignment_role_check
  CHECK (role IN ('super_admin','sales_admin','support','billing','integrator'));

ALTER TABLE company_membership ADD COLUMN is_integrator boolean NOT NULL DEFAULT false;

-- Entrée de l'intégrateur : crée ou réactive son adhésion et lui donne le rôle système « owner ».
-- Une adhésion ordinaire déjà existante (le même compte invité par le client) n'est pas modifiée.
CREATE FUNCTION integrator_enter(p_user uuid, p_company uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m company_membership%ROWTYPE;
  owner_role uuid;
  existing boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM platform_role_assignment WHERE user_id = p_user AND role = 'integrator') THEN
    RAISE EXCEPTION 'not_integrator';
  END IF;
  SELECT * INTO m FROM company_membership WHERE company_id = p_company AND user_id = p_user FOR UPDATE;
  existing := FOUND;
  IF existing AND NOT m.is_integrator THEN
    RETURN m.id;
  END IF;
  SELECT id INTO owner_role FROM role WHERE company_id = p_company AND key = 'owner' AND is_system;
  IF owner_role IS NULL THEN RAISE EXCEPTION 'no_owner_role'; END IF;
  IF existing THEN
    UPDATE company_membership SET status = 'active', valid_until = NULL, site_ids = NULL WHERE company_id = p_company AND id = m.id;
  ELSE
    INSERT INTO company_membership (company_id, user_id, status, is_owner, is_integrator)
      VALUES (p_company, p_user, 'active', false, true) RETURNING * INTO m;
  END IF;
  INSERT INTO membership_role (company_id, membership_id, role_id) VALUES (p_company, m.id, owner_role) ON CONFLICT DO NOTHING;
  RETURN m.id;
END $$;
REVOKE ALL ON FUNCTION integrator_enter(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integrator_enter(uuid, uuid) TO kora_platform;
