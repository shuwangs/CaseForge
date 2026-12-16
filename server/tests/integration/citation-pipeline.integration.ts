import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { Queue, Worker } from "bullmq";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it, type TestContext, vi } from "vitest";
import {
	readCitationIds,
	seedProjectWithPublication,
} from "./citation-fixtures.js";
import { startOpenAlexStub } from "./openalex-stub.js";

const databaseUrl =
	"postgresql://caseforge_test:caseforge_test@127.0.0.1:55432/caseforge_test?sslmode=disable";
const connection = {
	host: "127.0.0.1",
	port: 56379,
	db: 1,
	maxRetriesPerRequest: null,
};
let db: typeof import("../../db/db.js").default;
let publish: typeof import("../../services/citation-outbox.service.js").publishNextCitationTask;
let processTask: typeof import("../../services/citation-task.service.js").processCitationTask;
let routes: typeof import("../../routes/project.publication.route.js").default;
let errorHandler: typeof import("../../middleware/errorHandler.js").default;
const queue = new Queue("citation", { connection });

beforeAll(async () => {
	vi.stubEnv("DATABASE_URL", databaseUrl);
	({ default: db } = await import("../../db/db.js"));
	({ publishNextCitationTask: publish } = await import(
		"../../services/citation-outbox.service.js"
	));
	({ processCitationTask: processTask } = await import(
		"../../services/citation-task.service.js"
	));
	({ default: routes } = await import(
		"../../routes/project.publication.route.js"
	));
	({ default: errorHandler } = await import(
		"../../middleware/errorHandler.js"
	));
});
afterAll(async () => {
	await queue.close();
	await db?.end();
	vi.unstubAllEnvs();
});

async function setup(onTestFinished: TestContext["onTestFinished"]) {
	const fixture = await seedProjectWithPublication(db);
	const appFor = (clerkId: string) => {
		const app = express();
		app.use((req, _res, next) => {
			req.clerkId = clerkId;
			next();
		});
		app.use("/api/projects", routes);
		app.use(errorHandler);
		return app;
	};
	onTestFinished(async () => {
		const { rows } = await db.query(
			`SELECT t.id FROM caseforge.citation_tasks t JOIN caseforge.citation_batches b ON b.id = t.batch_id WHERE b.project_id = $1`,
			[fixture.projectId],
		);
		for (const row of rows)
			await (await queue.getJob(`citation-task-${row.id}`))?.remove();
		await db.query("DELETE FROM caseforge.users WHERE id = $1", [
			fixture.userId,
		]);
	});
	const endpoint = `/api/projects/${fixture.projectId}/citations`;
	const app = appFor(fixture.clerkId);
	const submit = (key = "submission") =>
		request(app).post(`${endpoint}/jobs`).set("Idempotency-Key", key);
	const status = (batchId?: number) =>
		request(app).get(
			`${endpoint}/status${batchId ? `?batchId=${batchId}` : ""}`,
		);
	const tasks = async () =>
		(
			await db.query(
				`SELECT t.*, o.published_at FROM caseforge.citation_tasks t JOIN caseforge.citation_batches b ON b.id = t.batch_id JOIN caseforge.citation_outbox o ON o.task_id = t.id WHERE b.project_id = $1 ORDER BY t.id`,
				[fixture.projectId],
			)
		).rows;
	return { ...fixture, app, appFor, endpoint, submit, status, tasks };
}

it("accepts concurrent identical API submissions once and permits a new collection", async ({
	onTestFinished,
}) => {
	const f = await setup(onTestFinished);
	await db.query(
		"INSERT INTO caseforge.publications (project_id, title, openalex_id) VALUES ($1, 'Second', 'W1002'), ($1, 'Ineligible', NULL)",
		[f.projectId],
	);
	const responses = await Promise.all([f.submit(), f.submit(), f.submit()]);
	expect(responses.map((r) => r.status)).toEqual([202, 202, 202]);
	expect(new Set(responses.map((r) => r.body.batchId)).size).toBe(1);
	expect(await f.tasks()).toHaveLength(2);
	const again = await f.submit("collect-again");
	expect(again.status).toBe(202);
	expect(again.body.batchId).not.toBe(responses[0].body.batchId);
	expect(await f.tasks()).toHaveLength(4);
	expect((await f.status()).body.data).toMatchObject({
		batchId: again.body.batchId,
		pending: 2,
		running: 0,
		completed: 0,
		failed: 0,
		total: 2,
	});
});

it("validates keys and prevents submitting or reading another user's project or batch", async ({
	onTestFinished,
}) => {
	const f = await setup(onTestFinished);
	expect((await request(f.app).post(`${f.endpoint}/jobs`)).status).toBe(400);
	const response = await f.submit();
	const stranger = f.appFor("user_not_the_owner");
	expect(
		(
			await request(stranger)
				.post(`${f.endpoint}/jobs`)
				.set("Idempotency-Key", "stolen")
		).status,
	).toBe(404);
	expect(
		(
			await request(stranger).get(
				`${f.endpoint}/status?batchId=${response.body.batchId}`,
			)
		).status,
	).toBe(404);
	expect((await f.status(2147483647)).status).toBe(404);
	expect(await f.tasks()).toHaveLength(1);
});

it("persists submissions while Redis is unavailable and publishes on recovery", async ({
	onTestFinished,
}) => {
	const f = await setup(onTestFinished);
	const unavailable = new Queue("citation", {
		connection: {
			host: "127.0.0.1",
			port: 56380,
			maxRetriesPerRequest: 0,
			retryStrategy: () => null,
			connectTimeout: 100,
			enableOfflineQueue: false,
		},
	});
	unavailable.on("error", () => {});
	try {
		expect((await f.submit()).status).toBe(202);
		await expect(publish(unavailable)).rejects.toThrow();
		expect((await f.tasks())[0]).toMatchObject({
			status: "pending",
			published_at: null,
		});
		expect((await f.status()).body.data.pending).toBe(1);
		expect(await publish(queue)).toBe(
			`citation-task-${(await f.tasks())[0].id}`,
		);
		expect((await f.tasks())[0].published_at).toBeInstanceOf(Date);
	} finally {
		await unavailable.close();
	}
});

it("the publisher process resumes dispatch after its Redis connection recovers", async ({
	onTestFinished,
}) => {
	const f = await setup(onTestFinished);
	let online = false;
	let refused = 0;
	const sockets = new Set<Socket>();
	const proxy = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		if (!online) {
			refused++;
			socket.destroy();
			return;
		}
		const upstream = connect(56379, "127.0.0.1");
		sockets.add(upstream);
		upstream.on("close", () => sockets.delete(upstream));
		socket.on("error", () => upstream.destroy());
		upstream.on("error", () => socket.destroy());
		socket.pipe(upstream);
		upstream.pipe(socket);
		socket.on("close", () => upstream.destroy());
	});
	proxy.listen(0, "127.0.0.1");
	await once(proxy, "listening");
	const address = proxy.address();
	if (!address || typeof address === "string")
		throw new Error("Proxy failed to listen");
	const publisher = spawn(
		process.execPath,
		["--import", "tsx", "workers/citation-outbox.worker.ts"],
		{
			env: {
				...process.env,
				DATABASE_URL: databaseUrl,
				REDIS_URL: `redis://127.0.0.1:${address.port}/1`,
			},
			stdio: "ignore",
		},
	);
	try {
		await once(publisher, "spawn");
		await vi.waitFor(() => expect(refused).toBeGreaterThan(0), {
			timeout: 5000,
		});
		expect((await f.submit()).status).toBe(202);
		expect((await f.tasks())[0].published_at).toBeNull();
		online = true;
		await vi.waitFor(
			async () =>
				expect((await f.tasks())[0].published_at).toBeInstanceOf(Date),
			{ timeout: 10000 },
		);
		expect(
			await queue.getJob(`citation-task-${(await f.tasks())[0].id}`),
		).toBeTruthy();
	} finally {
		if (publisher.exitCode === null && publisher.signalCode === null) {
			const exited = once(publisher, "exit");
			publisher.kill("SIGTERM");
			await exited;
		}
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => proxy.close(() => resolve()));
	}
}, 20000);

it("replays a lost publish acknowledgement, follows pages, and skips completed task replays", async ({
	onTestFinished,
}) => {
	const f = await setup(onTestFinished);
	const response = await f.submit();
	const [task] = await f.tasks();
	const jobId = `citation-task-${task.id}`;
	// Simulate process death after Redis accepted the job but before PostgreSQL acknowledged it.
	await queue.add(
		"fetch-citation",
		{ taskId: task.id },
		{ jobId, attempts: 2 },
	);
	await publish(queue);
	expect((await queue.getWaiting()).filter((j) => j.id === jobId)).toHaveLength(
		1,
	);
	const stub = await startOpenAlexStub({ paginated: true });
	vi.stubEnv("OPENALEX_URL", stub.url);
	const worker = new Worker("citation", processTask, { connection });
	try {
		await vi.waitFor(
			async () => {
				expect(
					(await f.status(response.body.batchId)).body.data.completed,
				).toBe(1);
			},
			{ timeout: 10000 },
		);
		expect(stub.requestedCursors).toEqual(["*", "page-2"]);
		expect(await readCitationIds(db, f.publicationId)).toEqual([
			"W2001",
			"W2002",
			"W2003",
		]);
		await vi.waitFor(async () =>
			expect(await queue.getJobState(jobId)).toBe("completed"),
		);
		await (await queue.getJob(jobId))?.remove();
		await db.query(
			"UPDATE caseforge.citation_outbox SET published_at = NULL WHERE task_id = $1",
			[task.id],
		);
		await publish(queue);
		await vi.waitFor(async () =>
			expect(await queue.getJobState(jobId)).toBe("completed"),
		);
		expect(stub.requestedCursors).toHaveLength(2);
		expect(await readCitationIds(db, f.publicationId)).toHaveLength(3);
		expect((await f.status()).body.data).toMatchObject({
			completed: 1,
			pending: 0,
			running: 0,
			failed: 0,
		});
	} finally {
		await worker.close();
		await stub.close();
	}
}, 20000);

it("reports running work, retryable pending work, and permanent failures from PostgreSQL", async ({
	onTestFinished,
}) => {
	const f = await setup(onTestFinished);
	await f.submit();
	const [task] = await f.tasks();
	const stub = await startOpenAlexStub({ delay: 200, fail: true });
	vi.stubEnv("OPENALEX_URL", stub.url);
	await queue.add(
		"fetch-citation",
		{ taskId: task.id },
		{
			jobId: `citation-task-${task.id}`,
			attempts: 2,
			backoff: { type: "fixed", delay: 500 },
		},
	);
	const worker = new Worker("citation", processTask, { connection });
	try {
		await vi.waitFor(async () =>
			expect((await f.status()).body.data.running).toBe(1),
		);
		await vi.waitFor(async () => {
			expect(stub.requestedCursors).toHaveLength(1);
			expect((await f.status()).body.data.pending).toBe(1);
		});
		await vi.waitFor(
			async () => expect((await f.status()).body.data.failed).toBe(1),
			{ timeout: 5000 },
		);
		expect((await f.status()).body.data).toMatchObject({
			completed: 0,
			pending: 0,
			running: 0,
		});
	} finally {
		await worker.close();
		await stub.close();
	}
});
