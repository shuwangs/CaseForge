import { expect, it, vi } from "vitest";
import { fetchCitation } from "../../services/citation.service.js";
import { normCitationList } from "../../utitls/citation.helper.js";
import { startOpenAlexStub } from "./openalex-stub.js";

it("fetches and normalizes two citations from the OpenAlex stub", async () => {
    const stub = await startOpenAlexStub();
    vi.stubEnv("OPENALEX_URL", stub.url);

    try {
        const results = await fetchCitation("W1001");
        const ids = normCitationList(results).map(({ normalized }) => normalized.openalex_id);
        expect(ids).toEqual(["W2001", "W2002"]);
    } finally {
        vi.unstubAllEnvs();
        await stub.close();
    }
});
