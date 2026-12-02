-- =====================================================================
-- Kora ERP — Migration 0068 : tâches (fonctionnalité « todo », désactivée par défaut)
-- Chaque utilisateur tient sa liste de tâches et peut en confier une à un collègue de l'entreprise :
-- échéance, priorité, sous-tâches à cocher et fil de commentaires. Une tâche n'est visible que de son
-- créateur et de la personne à qui elle est confiée (contrôle dans l'API, l'isolation entre entreprises par RLS).
-- =====================================================================

CREATE TABLE task (
  company_id   uuid NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  title        text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  notes        text CHECK (notes IS NULL OR length(notes) <= 4000),
  priority     text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  due_date     date,
  created_by   uuid NOT NULL REFERENCES user_account(id),
  assignee_id  uuid NOT NULL REFERENCES user_account(id),
  done_at      timestamptz,
  done_by      uuid REFERENCES user_account(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id)
);
CREATE INDEX task_assignee_idx ON task (company_id, assignee_id) WHERE done_at IS NULL;
CREATE INDEX task_creator_idx ON task (company_id, created_by);
CREATE TRIGGER task_touch BEFORE UPDATE ON task FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE task_item (
  company_id uuid NOT NULL,
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id    uuid NOT NULL,
  label      text NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 200),
  done       boolean NOT NULL DEFAULT false,
  position   integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES task (company_id, id) ON DELETE CASCADE
);
CREATE INDEX task_item_task_idx ON task_item (company_id, task_id);

CREATE TABLE task_comment (
  company_id uuid NOT NULL,
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id    uuid NOT NULL,
  author_id  uuid NOT NULL REFERENCES user_account(id),
  body       text NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES task (company_id, id) ON DELETE CASCADE
);
CREATE INDEX task_comment_task_idx ON task_comment (company_id, task_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['task', 'task_item', 'task_comment']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO kora_app USING (company_id = app_company_id()) WITH CHECK (company_id = app_company_id())', t || '_tenant', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON task, task_item TO kora_app;
GRANT SELECT, INSERT ON task_comment TO kora_app;

-- La console éditeur sait si les tâches ont servi (la fonctionnalité ne se désactive plus), sans pouvoir les lire.
CREATE FUNCTION tasks_in_use(p_company uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM task WHERE company_id = p_company)
$$;
REVOKE ALL ON FUNCTION tasks_in_use(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tasks_in_use(uuid) TO kora_platform;
