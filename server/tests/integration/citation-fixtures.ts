import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export async function seedProjectWithPublication(db: Pool) {
    const fixtureId = randomUUID();
    const clerkId = `user_caseforge_test_${fixtureId}`;
    const email = `caseforge-test+${fixtureId}@example.invalid`;
    const client = await db.connect();

    try {
        await client.query("BEGIN");

        const { rows: users } = await client.query<{ id: number }>(
            `INSERT INTO caseforge.users (email, clerk_id)
             VALUES ($1, $2)
             RETURNING id`,
            [email, clerkId],
        );
        const userId = users[0].id;

        const { rows: projects } = await client.query<{ id: number }>(
            `INSERT INTO caseforge.projects
                 (user_id, project_name, first_name, last_name)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [userId, "Citation integration test", "Test", "Researcher"],
        );
        const projectId = projects[0].id;

        const { rows: publications } = await client.query<{ id: number }>(
            `INSERT INTO caseforge.publications (project_id, title, openalex_id)
             VALUES ($1, $2, $3)
             RETURNING id`,
            [projectId, "Test publication", "W1001"],
        );

        await client.query("COMMIT");
        return { userId, clerkId, projectId, publicationId: publications[0].id };
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

export async function readCitationIds(db: Pool, publicationId: number) {
    const { rows } = await db.query<{ openalex_id: string | null }>(
        `SELECT openalex_id
         FROM caseforge.citation_records
         WHERE publication_id = $1
         ORDER BY openalex_id`,
        [publicationId],
    );

    return rows.map(({ openalex_id }) => openalex_id);
}
