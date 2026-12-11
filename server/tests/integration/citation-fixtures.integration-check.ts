import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { readCitationIds, seedProjectWithPublication } from "./citation-fixtures.js";

const db = new pg.Pool({
    host: "127.0.0.1",
    port: 55432,
    database: "caseforge_test",
    user: "caseforge_test",
    password: "caseforge_test",
    connectionTimeoutMillis: 3000,
});

afterAll(() => db.end());

it("seeds a user's publication and reads its citation IDs in order", async () => {
    const fixture = await seedProjectWithPublication(db);

    try {
        const { rows } = await db.query(
            `SELECT u.clerk_id
             FROM caseforge.publications p
             JOIN caseforge.projects pr ON pr.id = p.project_id
             JOIN caseforge.users u ON u.id = pr.user_id
             WHERE p.id = $1 AND pr.id = $2`,
            [fixture.publicationId, fixture.projectId],
        );
        expect(rows).toEqual([{ clerk_id: fixture.clerkId }]);
        expect(await readCitationIds(db, fixture.publicationId)).toEqual([]);

        await db.query(
            `INSERT INTO caseforge.citation_records (publication_id, openalex_id)
             VALUES ($1, 'W2002'), ($1, 'W2001')`,
            [fixture.publicationId],
        );
        expect(await readCitationIds(db, fixture.publicationId)).toEqual(["W2001", "W2002"]);
    } finally {
        await db.query(
            "DELETE FROM caseforge.users WHERE id = $1 AND clerk_id = $2",
            [fixture.userId, fixture.clerkId],
        );
    }
});
