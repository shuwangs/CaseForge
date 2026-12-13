import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: [
            "tests/integration/**/*.integration-check.ts",
            "tests/integration/**/*.integration.ts",
        ],
    },
});
