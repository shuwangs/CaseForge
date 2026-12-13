import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { readCitationIds, seedProjectWithPublication } from "./citation-fixtures.js";
import { startOpenAlexStub } from "./openalex-stub.js";

const databaseUrl =
    "postgresql://caseforge_test:caseforge_test@127.0.0.1:55432/caseforge_test?sslmode=disable";
const redisUrl = "redis://127.0.0.1:56379/1";

it("collects two citations for the submitted publication", async ({ onTestFinished }) => {
    vi.stubEnv("DATABASE_URL", databaseUrl);
    vi.stubEnv("REDIS_URL", redisUrl);
    onTestFinished(() => vi.unstubAllEnvs());

    const { default: db } = await import("../../db/db.js");
    onTestFinished(() => db.end());
    const { redisConnection } = await import("../../queues/redis.connection.js");
    onTestFinished(() => redisConnection.disconnect());
    const { citationsQueue } = await import("../../queues/citation.queue.js");
    onTestFinished(() => citationsQueue.close());
    const { default: projectRoutes } = await import("../../routes/project.publication.route.js");
    const { default: errorHandler } = await import("../../middleware/errorHandler.js");

    const { userId, clerkId, projectId, publicationId } =
        await seedProjectWithPublication(db);
    onTestFinished(async () => {
        await db.query("DELETE FROM caseforge.users WHERE id = $1", [userId]);
    });

    const jobId = `jobId-${clerkId}-${projectId}-W1001`;
    onTestFinished(async () => {
        const job = await citationsQueue.getJob(jobId);
        await job?.remove();
    });

    const stub = await startOpenAlexStub();
    onTestFinished(() => stub.close());

    const worker = spawn(
        process.execPath,
        ["--import", "tsx", "workers/citation.worker.ts"],
        {
            cwd: fileURLToPath(new URL("../../", import.meta.url)),
            env: {
                ...process.env,
                DATABASE_URL: databaseUrl,
                REDIS_URL: redisUrl,
                OPENALEX_URL: stub.url,
            },
            stdio: "inherit",
        },
    );
    onTestFinished(async () => {
        if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
            const exited = once(worker, "exit");
            worker.kill("SIGTERM");
            await exited;
        }
    });
    await once(worker, "spawn");

    const app = express();
    app.use((req, _res, next) => {
        req.clerkId = clerkId;
        next();
    });
    app.use("/api/projects", projectRoutes);
    app.use(errorHandler);

    const response = await request(app).post(`/api/projects/${projectId}/citations/jobs`);
    expect(response.status).toBe(200);
    expect(response.body.jobsQueued).toBe(1);

    await vi.waitFor(async () => {
        expect(await citationsQueue.getJobState(jobId)).toBe("completed");
    }, { timeout: 10_000, interval: 100 });

    expect(await readCitationIds(db, publicationId)).toEqual(["W2001", "W2002"]);
}, 15_000);
