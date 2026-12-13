BEGIN;

CREATE TABLE caseforge.citation_outbox (
    task_id INTEGER PRIMARY KEY
        REFERENCES caseforge.citation_tasks(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ
);

COMMIT;