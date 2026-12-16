import { Worker } from "bullmq";
import pool from "../db/db.js";
import { redisConnection } from "../queues/redis.connection.js";
import { processCitationTask } from "../services/citation-task.service.js";

const citationWorker = new Worker("citation", processCitationTask, {
	connection: redisConnection,
	concurrency: 5,
});

citationWorker.on("completed", (job, err) => {
	console.log("Job completed: ", job?.id, err);
});

citationWorker.on("failed", async (job, err) => {
	// Also cover exhausted stalled jobs, whose processor never reaches its catch.
	if (
		job &&
		(job.attemptsMade >= (job.opts.attempts ?? 1) ||
			err.message.includes("stalled"))
	) {
		try {
			await pool.query(
				"UPDATE caseforge.citation_tasks SET status = 'failed' WHERE id = $1 AND status <> 'completed'",
				[job.data.taskId],
			);
		} catch (error) {
			console.error("Failed to record terminal task failure", error);
		}
	}
	console.log("Job failed: ", job?.id, err);
});

citationWorker.on("error", (error) =>
	console.error("Citation worker error", error),
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, async () => {
		await citationWorker.close();
		redisConnection.disconnect();
		await pool.end();
	});
}
export default citationWorker;
