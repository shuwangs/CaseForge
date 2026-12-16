import type { Job } from "bullmq";
import pool from "../db/db.js";
import { normCitationList } from "../utitls/citation.helper.js";
import { fetchCitation, saveCitation } from "./citation.service.js";

export async function processCitationTask(job: Job) {
	const taskId = Number(job.data.taskId);
	if (!Number.isSafeInteger(taskId) || taskId <= 0)
		throw new Error("Missing citation task ID");
	const client = await pool.connect();
	let locked = false;
	try {
		// Session lock survives committed progress updates and is released on process death.
		const {
			rows: [lock],
		} = await client.query("SELECT pg_try_advisory_lock(45, $1) AS locked", [
			taskId,
		]);
		locked = lock.locked;
		if (!locked) throw new Error("Citation task is already running");
		const {
			rows: [task],
		} = await client.query(
			`SELECT t.status, b.project_id, p.openalex_id FROM caseforge.citation_tasks t
			 JOIN caseforge.citation_batches b ON b.id = t.batch_id
			 JOIN caseforge.publications p ON p.id = t.publication_id WHERE t.id = $1`,
			[taskId],
		);
		if (!task || task.status === "completed" || task.status === "failed")
			return { ok: true };
		await client.query(
			"UPDATE caseforge.citation_tasks SET status = 'running' WHERE id = $1",
			[taskId],
		);
		try {
			const citations = normCitationList(await fetchCitation(task.openalex_id));
			for (const citation of citations)
				await saveCitation(task.project_id, task.openalex_id, citation);
			await client.query(
				"UPDATE caseforge.citation_tasks SET status = 'completed' WHERE id = $1",
				[taskId],
			);
		} catch (error) {
			const exhausted = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
			await client.query(
				"UPDATE caseforge.citation_tasks SET status = $2 WHERE id = $1",
				[taskId, exhausted ? "failed" : "pending"],
			);
			throw error;
		}
		return { ok: true };
	} finally {
		try {
			if (locked)
				await client.query("SELECT pg_advisory_unlock(45, $1)", [taskId]);
		} finally {
			client.release();
		}
	}
}
