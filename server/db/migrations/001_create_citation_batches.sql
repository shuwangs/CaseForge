BEGIN;

CREATE TABLE caseforge.citation_batches (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES caseforge.projects(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, idempotency_key)
);

CREATE TABLE caseforge.citation_tasks (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    batch_id INTEGER NOT NULL REFERENCES caseforge.citation_batches(id) ON DELETE CASCADE,
    publication_id INTEGER NOT NULL REFERENCES caseforge.publications(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending',
    UNIQUE (batch_id, publication_id)
);

COMMIT;