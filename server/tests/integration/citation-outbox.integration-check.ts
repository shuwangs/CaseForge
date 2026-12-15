import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { seedProjectWithPublication } from "./citation-fixtures.js";

const databaseUrl =
    "postgresql://caseforge_test:caseforge_test@127.0.0.1:55432/caseforge_test?sslmode=disable";

let db: typeof import("../../db/db.js").default;
let createCitationBatch:
    typeof import("../../services/citation-batch.service.js").createCitationBatch;
let publishNextCitationTask:
    typeof import("../../services/citation-outbox.service.js").publishNextCitationTask;

beforeAll(async () => {
    // 先设置环境变量，再导入会创建数据库连接池的模块。
    vi.stubEnv("DATABASE_URL", databaseUrl);
    ({ default: db } = await import("../../db/db.js"));
    ({ createCitationBatch } = await import("../../services/citation-batch.service.js"));
    ({ publishNextCitationTask } = await import("../../services/citation-outbox.service.js"));
});

afterAll(async () => {
    try {
        await db?.end();
    } finally {
        vi.unstubAllEnvs();
    }
});

it("publishes a pending citation task to BullMQ", async ({ onTestFinished }) => {
    // 发布器会取最早的待发送记录。这个用例需要空的待发送队列。
    const pending = await db.query(
        "SELECT task_id FROM caseforge.citation_outbox WHERE published_at IS NULL",
    );
    expect(pending.rows).toEqual([]);

    const { userId, clerkId, projectId } = await seedProjectWithPublication(db);
    onTestFinished(async () => {
        await db.query("DELETE FROM caseforge.users WHERE id = $1", [userId]);
    });

    const batchId = await createCitationBatch({
        clerkId,
        projectId,
        idempotencyKey: "publish-one-task",
    });

    const { rows } = await db.query(
        `SELECT o.task_id, o.published_at
         FROM caseforge.citation_outbox o
         JOIN caseforge.citation_tasks t ON t.id = o.task_id
         WHERE t.batch_id = $1`,
        [batchId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].published_at).toBeNull();

    const taskId = rows[0].task_id;
    const expectedJobId = `citation-task-${taskId}`;

    const queue = new Queue("citation", {
        prefix: `outbox-test-${randomUUID()}`,
        connection: {
            host: "127.0.0.1",
            port: 56379,
            db: 1,
            maxRetriesPerRequest: 0,
            connectTimeout: 2000,
            commandTimeout: 2000,
        },
    });
    onTestFinished(async () => {
        try {
            const job = await queue.getJob(expectedJobId);
            await job?.remove();
        } finally {
            await queue.close();
        }
    });

    expect(await publishNextCitationTask(queue)).toBe(expectedJobId);

    const job = await queue.getJob(expectedJobId);
    expect(job?.data).toMatchObject({
        taskId,
        projectId,
        publicationOpenAlexId: "W1001",
    });

    const result = await db.query(
        "SELECT published_at FROM caseforge.citation_outbox WHERE task_id = $1",
        [taskId],
    );
    expect(result.rows[0].published_at).toBeInstanceOf(Date);

    expect(await publishNextCitationTask(queue)).toBeNull();
    expect(await queue.getWaitingCount()).toBe(1);
});