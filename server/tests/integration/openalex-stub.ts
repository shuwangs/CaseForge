import { once } from "node:events";
import { createServer } from "node:http";

const host = "127.0.0.1";

export async function startOpenAlexStub() {
    const results = [
        { id: "https://openalex.org/W2001", title: "First test citation" },
        { id: "https://openalex.org/W2002", title: "Second test citation" },
    ];

    const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", `http://${host}`);
        if (
            req.method !== "GET" ||
            url.pathname !== "/works" ||
            url.searchParams.get("filter") !== "cites:W1001"
        ) {
            res.writeHead(404).end();
            return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ results }));
    });

    const listening = once(server, "listening");
    server.listen(0, host);
    await listening;
    const address = server.address();
    if (!address || typeof address === "string") {
        server.close();
        throw new Error("OpenAlex stub did not bind to a TCP port");
    }

    return {
        url: `http://${host}:${address.port}/works?filter=cites:`,
        close: () =>
            new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
            }),
    };
}
