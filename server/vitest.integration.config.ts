import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		fileParallelism: false,
		globalSetup: ["./tests/integration/setup.ts"],
		include: [
			"tests/integration/**/*.integration-check.ts",
			"tests/integration/**/*.integration.ts",
		],
	},
});
