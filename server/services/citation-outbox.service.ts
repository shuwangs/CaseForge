import type { Queue } from "bullmq";
import pool from "../db/db.js";

type PendingCitationtask = {
    task_id: string;
    project_id: string;
    openalex_id: string;
}

export async function publishNextCitationTask(queue: Queue) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");

        const { rows: [task] } = await client.query<PendingCitationtask>(`
            SELECT o.task_id, b.project_id, p.openalex_id
            FROM caseforge.citation_outbox o
            JOIN caseforge.citation_tasks t ON t.id = o.task_id
            JOIN caseforge.citation_batches b ON b.id = t.batch_id
            JOIN caseforge.publications p ON p.id = t.publication_id
            WHERE o.published_at IS NULL
            ORDER BY o.task_id
            LIMIT 1
            FOR UPDATE OF o SKIP LOCKED
        `);

        if (!task) {
            await client.query("COMMIT");
            return null;
        }

        const jobId = `citation-task-${task.task_id}`;
        await queue.add(
            "fetch-citation",
            {
                taskId: task.task_id,
                projectId: task.project_id,
                publicationOpenAlexId: task.openalex_id,
            },
            {
                jobId,
                attempts: 5,
                backoff: { type: "exponential", delay: 1000 },
                removeOnComplete: 500,
                removeOnFail: 500,
            },
        );

        await client.query(
            `UPDATE caseforge.citation_outbox
             SET published_at = now()
             WHERE task_id = $1`,
            [task.task_id],
        );

        await client.query("COMMIT");
        return jobId;

    } catch (error) {
        await client.query("ROLLBACK");
        throw error;


    } finally {
        client.release();
    }
}