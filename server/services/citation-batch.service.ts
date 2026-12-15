import pool from "../db/db.js";
import AppError from "../errors/AppError.js";

type CreateCitationBatchInput = {
	clerkId: string;
	projectId: number;
	idempotencyKey: string;
};

export async function createCitationBatch({
	clerkId,
	projectId,
	idempotencyKey,
}: CreateCitationBatchInput): Promise<number> {
	if (!idempotencyKey.trim()) {
		throw new AppError("Idempotency key is required", 400);
	}

	const client = await pool.connect();
	try {
		await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");

		const project = await client.query(
			`SELECT p.id
			 FROM caseforge.projects p
			 JOIN caseforge.users u ON u.id = p.user_id
			 WHERE p.id = $1 AND u.clerk_id = $2
			 FOR SHARE OF p, u`,
			[projectId, clerkId],
		);
		if (!project.rowCount) {
			throw new AppError("Project not found", 404);
		}

		const {
			rows: [created],
		} = await client.query<{ id: number }>(
			`INSERT INTO caseforge.citation_batches (project_id, idempotency_key)
			 VALUES ($1, $2)
			 ON CONFLICT (project_id, idempotency_key) DO NOTHING
			 RETURNING id`,
			[projectId, idempotencyKey],
		);

		let batchId: number;
		if (created) {
			batchId = created.id;
			const tasks = await client.query(
				`WITH new_tasks AS (
				INSERT INTO caseforge.citation_tasks (batch_id, publication_id)
				SELECT $1, id
				FROM caseforge.publications
				WHERE project_id = $2
				AND NULLIF(BTRIM(openalex_id), '') IS NOT NULL
				RETURNING id
			)
			INSERT INTO caseforge.citation_outbox (task_id)
			SELECT id FROM new_tasks;`,
				[batchId, projectId],
			);
			if (!tasks.rowCount) {
				throw new AppError("No publications with OpenAlex IDs found", 409);
			}
		} else {
			// A separate statement can see the batch committed by a concurrent request.
			const {
				rows: [existing],
			} = await client.query<{ id: number }>(
				`SELECT id FROM caseforge.citation_batches
				 WHERE project_id = $1 AND idempotency_key = $2`,
				[projectId, idempotencyKey],
			);
			if (!existing) {
				throw new AppError("Citation batch no longer exists", 409);
			}
			batchId = existing.id;
		}

		await client.query("COMMIT");
		return batchId;
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	} finally {
		client.release();
	}
}
