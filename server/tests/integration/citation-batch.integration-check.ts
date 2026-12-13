import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { seedProjectWithPublication } from "./citation-fixtures.js";

const databaseUrl =
    "postgresql://caseforge_test:caseforge_test@127.0.0.1:55432/caseforge_test?sslmode=disable";

let db: typeof import("../../db/db.js").default;
let createCitationBatch: typeof import("../../services/citation-batch.service.js").createCitationBatch;
let fixture: Awaited<ReturnType<typeof seedProjectWithPublication>>;

beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", databaseUrl);
    ({ default: db } = await import("../../db/db.js"));
    ({ createCitationBatch } = await import("../../services/citation-batch.service.js"));

    const client = await db.connect();
    try {
        const { rows: [tables] } = await client.query(
            `SELECT to_regclass('caseforge.citation_batches') AS batches,
                    to_regclass('caseforge.citation_tasks') AS tasks,
                    to_regclass('caseforge.citation_outbox') AS outbox`,
        );
        if (Boolean(tables.batches) !== Boolean(tables.tasks)) {
            throw new Error("The citation batch migration is incomplete in the test database");
        }
        if (!tables.batches) {
            const migration = await readFile(
                new URL("../../db/migrations/001_create_citation_batches.sql", import.meta.url),
                "utf8",
            );
            await client.query(migration);
        }
        if (!tables.outbox) {
            const migration = await readFile(
                new URL("../../db/migrations/002_create_citation_outbox.sql", import.meta.url),
                "utf8",
            );
            await client.query(migration);
        }
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
});

afterAll(async () => {
    try {
        await db?.end();
    } finally {
        vi.unstubAllEnvs();
    }
});

beforeEach(async ({ onTestFinished }) => {
    fixture = await seedProjectWithPublication(db);
    const { userId } = fixture;
    onTestFinished(async () => {
        await db.query("DELETE FROM caseforge.users WHERE id = $1", [userId]);
    });
});

it("creates one batch and one pending task per eligible paper for concurrent submissions", async () => {
    const { clerkId, projectId } = fixture;
    await db.query(
        `INSERT INTO caseforge.publications (project_id, title, openalex_id)
         VALUES ($1, 'Second paper', 'W1002'), ($1, 'Paper without an OpenAlex ID', NULL)`,
        [projectId],
    );

    const input = { clerkId, projectId, idempotencyKey: "same-submission" };
    const [firstBatchId, secondBatchId] = await Promise.all([
        createCitationBatch(input),
        createCitationBatch(input),
    ]);

    expect(secondBatchId).toBe(firstBatchId);
    const { rows: batches } = await db.query(
        "SELECT id FROM caseforge.citation_batches WHERE project_id = $1",
        [projectId],
    );
    expect(batches).toEqual([{ id: firstBatchId }]);

    const { rows: tasks } = await db.query(
        `SELECT p.openalex_id, t.status
         FROM caseforge.citation_tasks t
         JOIN caseforge.publications p ON p.id = t.publication_id
         WHERE t.batch_id = $1
         ORDER BY p.openalex_id`,
        [firstBatchId],
    );
    expect(tasks).toEqual([
        { openalex_id: "W1001", status: "pending" },
        { openalex_id: "W1002", status: "pending" },
    ]);

    const { rows: outbox } = await db.query(
        `SELECT p.openalex_id, o.published_at
         FROM caseforge.citation_outbox o
         JOIN caseforge.citation_tasks t ON t.id = o.task_id
         JOIN caseforge.publications p ON p.id = t.publication_id
         WHERE t.batch_id = $1
         ORDER BY p.openalex_id`,
        [firstBatchId],
    );
    expect(outbox).toEqual([
        { openalex_id: "W1001", published_at: null },
        { openalex_id: "W1002", published_at: null },
    ]);
});

it("rejects a submission from a different user without creating a batch", async () => {
    const { projectId } = fixture;
    await expect(createCitationBatch({
        clerkId: "user_not_the_project_owner",
        projectId,
        idempotencyKey: "unauthorized-submission",
    })).rejects.toMatchObject({ statusCode: 404 });

    const result = await db.query(
        "SELECT id FROM caseforge.citation_batches WHERE project_id = $1",
        [projectId],
    );
    expect(result.rows).toEqual([]);
});

it("rolls back the batch when the project has no eligible papers", async () => {
    const { clerkId, projectId, publicationId } = fixture;
    await db.query("UPDATE caseforge.publications SET openalex_id = NULL WHERE id = $1", [publicationId]);

    await expect(createCitationBatch({
        clerkId,
        projectId,
        idempotencyKey: "empty-submission",
    })).rejects.toMatchObject({ statusCode: 409 });

    const result = await db.query(
        "SELECT id FROM caseforge.citation_batches WHERE project_id = $1",
        [projectId],
    );
    expect(result.rows).toEqual([]);
});
