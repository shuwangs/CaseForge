import { readFile } from "node:fs/promises";
import { Pool } from "pg";

// Initialize migrations before any test file, regardless of Vitest's file order.
export default async function setup() {
	const db = new Pool({
		connectionString:
			"postgresql://caseforge_test:caseforge_test@127.0.0.1:55432/caseforge_test?sslmode=disable",
		connectionTimeoutMillis: 3000,
	});
	try {
		for (const [table, file] of [
			["citation_batches", "001_create_citation_batches.sql"],
			["citation_outbox", "002_create_citation_outbox.sql"],
		]) {
			const {
				rows: [row],
			} = await db.query("SELECT to_regclass($1) AS name", [
				`caseforge.${table}`,
			]);
			if (!row.name)
				await db.query(
					await readFile(
						new URL(`../../db/migrations/${file}`, import.meta.url),
						"utf8",
					),
				);
		}
	} finally {
		await db.end();
	}
}
