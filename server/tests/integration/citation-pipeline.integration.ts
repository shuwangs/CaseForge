import { it } from "vitest";
import { readCitationIds, seedProjectWithPublication } from "./citation-fixtures.js";

it("collects two citations for the submitted publication", async () => {
    const { clerkId, projectId, publicationId } =
        await seedProjectWithPublication(testDb);

    // beforeAll 启动 OpenAlex stub 和独立 Worker。
    // stub 固定返回 W2001 和 W2002 两条引用。

    const response = await request(createTestApp(clerkId))
        .post(`/api/projects/${projectId}/citations/jobs`);

    expect(response.status).toBe(200);
    expect(response.body.jobsQueued).toBe(1);

    await vi.waitFor(
        async () => {
            const ids = await readCitationIds(testDb, publicationId);
            expect(ids).toEqual(["W2001", "W2002"]);
        },
        { timeout: 10_000, interval: 100 },
    );
});
