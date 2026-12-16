import "dotenv/config";
import pool from "../../db/db.js";
import { createCitationBatch } from "../../services/citation-batch.service.js";

// Use a real project owned by CLERK_ID; the publisher dispatches the saved tasks.
try {
	const batchId = await createCitationBatch({
		clerkId: process.env.CLERK_ID,
		projectId: Number(process.env.PROJECT_ID),
		idempotencyKey: process.env.IDEMPOTENCY_KEY || crypto.randomUUID(),
	});
	console.log("Citation batch accepted:", batchId);
} finally {
	await pool.end();
}
