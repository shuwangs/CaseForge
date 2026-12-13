import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it, type TestContext, vi } from "vitest";
import { readCitationIds, seedProjectWithPublication } from "./citation-fixtures.js";
import { startOpenAlexStub } from "./openalex-stub.js";

const databaseUrl =
    "postgresql://caseforge_test:caseforge_test@127.0.0.1:55432/caseforge_test?sslmode=disable";
const redisUrl = "redis://127.0.0.1:56379/1";

const publicationOpenAlexId = "W1001";
const expectedCitationIds = ["W2001", "W2002"];

async function startCitationWorker(openAlexUrl: string) {
    const worker = spawn(
        process.execPath,
        ["--import", "tsx", "workers/citation.worker.ts"],
        {
            cwd: fileURLToPath(new URL("../../", import.meta.url)),
            env: {
                ...process.env,
                DATABASE_URL: databaseUrl,
                REDIS_URL: redisUrl,
                OPENALEX_URL: openAlexUrl,
            },
            stdio: "inherit",
        },
    );
    await once(worker, "spawn");

    return async () => {
        if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
            const exited = once(worker, "exit");
            worker.kill("SIGTERM");
            await exited;
        }
    };
}

async function loadPipeline() {
    vi.stubEnv("DATABASE_URL", databaseUrl);
    vi.stubEnv("REDIS_URL", redisUrl);

    const { default: db } = await import("../../db/db.js");
    const { redisConnection } = await import("../../queues/redis.connection.js");
    const { citationsQueue } = await import("../../queues/citation.queue.js");
    const { default: projectRoutes } = await import("../../routes/project.publication.route.js");
    const { default: errorHandler } = await import("../../middleware/errorHandler.js");
    return { db, redisConnection, citationsQueue, projectRoutes, errorHandler };
}

let pipeline: Awaited<ReturnType<typeof loadPipeline>>;

beforeAll(async () => {
    pipeline = await loadPipeline();
});

afterAll(async () => {
    try {
        await pipeline?.citationsQueue.close();
    } finally {
        pipeline?.redisConnection.disconnect();
        await pipeline?.db.end();
        vi.unstubAllEnvs();
    }
});

async function prepareCitationTest(onTestFinished: TestContext["onTestFinished"]) {
    const { db, citationsQueue, projectRoutes, errorHandler } = pipeline;
    const { userId, clerkId, projectId, publicationId } =
        await seedProjectWithPublication(db);
    onTestFinished(async () => {
        await db.query("DELETE FROM caseforge.users WHERE id = $1", [userId]);
    });

    const jobId = `jobId-${clerkId}-${projectId}-${publicationOpenAlexId}`;
    onTestFinished(async () => {
        const job = await citationsQueue.getJob(jobId);
        await job?.remove();
    });

    const app = express();
    app.use((req, _res, next) => {
        req.clerkId = clerkId;
        next();
    });
    app.use("/api/projects", projectRoutes);
    app.use(errorHandler);

    const endpoint = `/api/projects/${projectId}/citations/jobs`;

    return { app, endpoint, jobId, clerkId, projectId, publicationId };
}

it("deduplicates API submissions and keeps citations unique on replay", async ({ onTestFinished }) => {
    const { db, citationsQueue } = pipeline;
    const { app, endpoint, jobId, clerkId, projectId, publicationId } =
        await prepareCitationTest(onTestFinished);
    const replayJobId = `${jobId}-replay`;
    onTestFinished(async () => {
        const job = await citationsQueue.getJob(replayJobId);
        await job?.remove();
    });

    // Check the waiting queue before the Worker can consume either submission.
    const first = await request(app).post(endpoint);
    const second = await request(app).post(endpoint);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const waiting = await citationsQueue.getWaiting();
    const projectJobs = waiting.filter((job) => job.data.projectId === String(projectId));

    expect(projectJobs.map((job) => job.id)).toEqual([jobId]);

    const stub = await startOpenAlexStub();
    onTestFinished(() => stub.close());
    const stopWorker = await startCitationWorker(stub.url);
    onTestFinished(stopWorker);

    async function expectCollectedCitations(id: string, timeout = 5_000) {
        await vi.waitFor(
            async () => {
                expect(await citationsQueue.getJobState(id)).toBe("completed");
            },
            { timeout, interval: 100 },
        );
        expect(await readCitationIds(db, publicationId)).toEqual(expectedCitationIds);
    }

    await expectCollectedCitations(jobId, 10_000);

    await citationsQueue.add(
        "fetch-citation",
        { clerkId, projectId, publicationOpenAlexId },
        { jobId: replayJobId },
    );
    await expectCollectedCitations(replayJobId);
}, 20_000);

it("follows the OpenAlex cursor and persists citations from both pages", async ({ onTestFinished }) => {
    const { db, citationsQueue } = pipeline;
    const { app, endpoint, jobId, publicationId } =
        await prepareCitationTest(onTestFinished);
    const stub = await startOpenAlexStub({ paginated: true });
    onTestFinished(() => stub.close());
    onTestFinished(await startCitationWorker(stub.url));

    expect((await request(app).post(endpoint)).status).toBe(200);
    await vi.waitFor(async () => {
        expect(await citationsQueue.getJobState(jobId)).toBe("completed");
    }, { timeout: 10_000, interval: 100 });

    expect(stub.requestedCursors).toEqual(["*", "page-2"]);
    expect(await readCitationIds(db, publicationId)).toEqual([
        ...expectedCitationIds,
        "W2003",
    ]);
}, 15_000);

it("leaves the first citation job queued when the second enqueue fails", async ({ onTestFinished }) => {
    const { db, citationsQueue } = pipeline;
    const { app, endpoint, projectId } = await prepareCitationTest(onTestFinished);
    const secondPublicationId = "W1002";
    await db.query(
        `INSERT INTO caseforge.publications (project_id, title, openalex_id)
         VALUES ($1, $2, $3)`,
        [projectId, "Second test publication", secondPublicationId],
    );

    const addToRedis = citationsQueue.add.bind(citationsQueue);
    const addSpy = vi.spyOn(citationsQueue, "add")
        .mockImplementationOnce((...args) => addToRedis(...args))
        .mockRejectedValueOnce(new Error("Injected failure on second enqueue"));

    onTestFinished(async () => {
        const attemptedJobs = addSpy.mock.calls.slice();
        addSpy.mockRestore();
        for (const [, , options] of attemptedJobs) {
            if (options?.jobId) {
                const job = await citationsQueue.getJob(options.jobId);
                await job?.remove();
            }
        }
    });

    const response = await request(app).post(endpoint);

    expect(response.status).toBe(500);
    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(addSpy.mock.calls.map(([, data]) => data.publicationOpenAlexId).sort())
        .toEqual([publicationOpenAlexId, secondPublicationId]);

    const firstJob = await addSpy.mock.results[0].value;
    const waiting = await citationsQueue.getWaiting();
    const projectJobs = waiting.filter((job) => job.data.projectId === String(projectId));
    expect(projectJobs.map((job) => job.id)).toEqual([firstJob.id]);
});
