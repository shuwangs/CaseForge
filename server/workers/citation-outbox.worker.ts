import "dotenv/config";
import { Queue } from "bullmq";
import Redis from "ioredis";
import pool from "../db/db.js";
import { publishNextCitationTask } from "../services/citation-outbox.service.js";

// Fail each publish promptly during an outage, rolling its transaction back.
const connection = new Redis(
	process.env.REDIS_URL ?? "redis://localhost:6379",
	{
		maxRetriesPerRequest: 1,
		enableOfflineQueue: false,
		connectTimeout: 2000,
		commandTimeout: 5000,
	},
);
const queue = new Queue("citation", { connection });
connection.on("error", (error) =>
	console.error("Publisher connection error", error.message),
);
queue.on("error", (error) =>
	console.error("Citation publisher Redis error", error.message),
);
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		stopping = true;
	});
}
try {
	while (!stopping) {
		try {
			if (await publishNextCitationTask(queue)) continue;
		} catch (error) {
			console.error("Citation publish failed; pending task will retry", error);
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
} finally {
	await queue.close();
	connection.disconnect();
	await pool.end();
}
