-- =====================================================================
-- Kora ERP — Migration 0066 : messagerie interne (fonctionnalité « internal_messages », désactivée par défaut)
-- Moyen de communication entre tous les employés qui ont un espace Kora :
--  - messages directs entre deux employés ;
--  - groupes créés par n'importe quel employé (le créateur les administre) ;
--  - canaux : toute l'entreprise et par service (créés par les RH ou la direction), par équipe (automatique :
--    un responsable et toute sa branche). Les membres d'un canal sont calculés à chaque accès d'après la fiche
--    employé (service, responsable) : arrivées, départs et mutations suivent sans intervention ;
--  - annonces d'un responsable à toute sa branche, avec suivi des lectures ;
--  - pièces jointes photo ou PDF, 5 Mo au plus.
-- Seuls les membres lisent une conversation : ni le propriétaire ni les RH ne lisent celles des autres.
-- =====================================================================

ALTER TABLE employee ADD COLUMN manager_id uuid,
  ADD CONSTRAINT employee_manager_fk FOREIGN KEY (company_id, manager_id) REFERENCES employee (company_id, id) ON DELETE SET NULL (manager_id),
  ADD CONSTRAINT employee_manager_not_self CHECK (manager_id IS NULL OR manager_id <> id);
CREATE INDEX employee_manager_idx ON employee (company_id, manager_id) WHERE manager_id IS NOT NULL;

-- Conversation : directe (une seule par paire d'employés), groupe ou canal (un seul par portée).
CREATE TABLE conversation (
  company_id             uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id                     uuid NOT NULL DEFAULT gen_random_uuid(),
  kind                   text NOT NULL CHECK (kind IN ('direct', 'group', 'channel')),
  title                  text CHECK (title IS NULL OR length(trim(title)) BETWEEN 1 AND 80),
  scope                  text CHECK (scope IN ('company', 'department', 'team')),
  scope_value            text,
  direct_key             text,
  created_by_employee_id uuid,
  last_message_at        timestamptz,
  archived_at            timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, created_by_employee_id) REFERENCES employee (company_id, id) ON DELETE SET NULL (created_by_employee_id),
  CHECK ((kind = 'direct') = (direct_key IS NOT NULL)),
  CHECK ((kind = 'channel') = (scope IS NOT NULL)),
  CHECK (kind <> 'group' OR title IS NOT NULL),
  CHECK (scope IS NULL OR (scope = 'company') = (scope_value IS NULL))
);
CREATE UNIQUE INDEX conversation_direct_uq ON conversation (company_id, direct_key) WHERE kind = 'direct';
CREATE UNIQUE INDEX conversation_channel_uq ON conversation (company_id, scope, lower(coalesce(scope_value, ''))) WHERE kind = 'channel' AND archived_at IS NULL;

-- Membres des directs et des groupes ; pour un canal, seulement l'état de lecture de ceux qui y ont accès.
CREATE TABLE conversation_member (
  company_id      uuid NOT NULL,
  conversation_id uuid NOT NULL,
  employee_id     uuid NOT NULL,
  role            text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  joined_at       timestamptz NOT NULL DEFAULT now(),
  left_at         timestamptz,
  last_read_at    timestamptz,
  PRIMARY KEY (company_id, conversation_id, employee_id),
  FOREIGN KEY (company_id, conversation_id) REFERENCES conversation (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, employee_id) REFERENCES employee (company_id, id) ON DELETE CASCADE
);
CREATE INDEX conversation_member_employee_idx ON conversation_member (company_id, employee_id) WHERE left_at IS NULL;

CREATE TABLE conversation_message (
  company_id         uuid NOT NULL,
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  conversation_id    uuid NOT NULL,
  sender_employee_id uuid NOT NULL,
  sender_user_id     uuid REFERENCES user_account(id),
  body               text NOT NULL DEFAULT '' CHECK (length(body) <= 4000),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, conversation_id) REFERENCES conversation (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, sender_employee_id) REFERENCES employee (company_id, id) ON DELETE CASCADE
);
CREATE INDEX conversation_message_idx ON conversation_message (company_id, conversation_id, created_at);

CREATE TABLE announcement (
  company_id         uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  author_employee_id uuid NOT NULL,
  author_user_id     uuid REFERENCES user_account(id),
  title              text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 160),
  body               text NOT NULL CHECK (length(body) <= 8000),
  archived_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, author_employee_id) REFERENCES employee (company_id, id) ON DELETE CASCADE
);
CREATE INDEX announcement_author_idx ON announcement (company_id, author_employee_id, created_at);

CREATE TABLE announcement_recipient (
  company_id      uuid NOT NULL,
  announcement_id uuid NOT NULL,
  employee_id     uuid NOT NULL,
  read_at         timestamptz,
  PRIMARY KEY (company_id, announcement_id, employee_id),
  FOREIGN KEY (company_id, announcement_id) REFERENCES announcement (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, employee_id) REFERENCES employee (company_id, id) ON DELETE CASCADE
);
CREATE INDEX announcement_recipient_employee_idx ON announcement_recipient (company_id, employee_id);

-- Pièce jointe d'un message ou d'une annonce (exactement l'un des deux).
CREATE TABLE message_attachment (
  company_id      uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  message_id      uuid,
  announcement_id uuid,
  file_name       text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 160),
  mime            text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  size            integer NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  data            bytea NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  CHECK ((message_id IS NULL) <> (announcement_id IS NULL)),
  FOREIGN KEY (company_id, message_id) REFERENCES conversation_message (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, announcement_id) REFERENCES announcement (company_id, id) ON DELETE CASCADE
);
CREATE INDEX message_attachment_message_idx ON message_attachment (company_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX message_attachment_announcement_idx ON message_attachment (company_id, announcement_id) WHERE announcement_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['conversation','conversation_member','conversation_message','announcement','announcement_recipient','message_attachment']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id())', t || '_tenant', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON conversation, conversation_member, conversation_message, announcement, announcement_recipient TO kora_app;
GRANT SELECT, INSERT ON message_attachment TO kora_app;

-- La console éditeur sait si la messagerie a servi (elle ne se désactive plus), sans pouvoir lire les messages.
CREATE FUNCTION messages_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM conversation_message WHERE company_id = p_company) OR EXISTS (SELECT 1 FROM announcement WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION messages_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION messages_in_use(uuid) TO kora_platform;

-- Droit « messages.self » pour les rôles standard existants, sauf l'auditeur.
CREATE OR REPLACE FUNCTION pg_temp.grant_to_role(role_key text, perms text[]) RETURNS void LANGUAGE sql AS $$
  UPDATE role SET permissions = (SELECT array_agg(DISTINCT p ORDER BY p) FROM unnest(permissions || perms) p)
   WHERE is_system AND key = role_key;
$$;
SELECT pg_temp.grant_to_role(k, ARRAY['messages.self'])
  FROM unnest(ARRAY['owner','director','accountant','finance_manager','cashier','sales_rep','storekeeper','hr_manager','payroll_manager','employee']) k;
SELECT pg_temp.grant_to_role(k, ARRAY['messages.admin']) FROM unnest(ARRAY['owner','director','hr_manager']) k;
