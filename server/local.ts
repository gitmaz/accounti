import { createServer } from "http";
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import fs from "node:fs";
import path from "node:path";

process.env.DEMO_AUTH = process.env.DEMO_AUTH || "1";
// Local default: filesystem JSON (never DynamoDB unless forced on Lambda).
if ((process.env.STORE || "").toLowerCase() === "dynamo") {
  console.warn("[local] STORE=dynamo ignored for local server — using filesystem JSON");
}
process.env.STORE = "memory";
process.env.STORE_FILE = process.env.STORE_FILE || path.resolve("data/store.json");
fs.mkdirSync(path.dirname(process.env.STORE_FILE), { recursive: true });
process.env.MAIL_DISABLE_SEND = process.env.MAIL_DISABLE_SEND || "true";
delete process.env.STAGE;

const port = Number(process.env.PORT || 3061);

async function main() {
  const { handler } = await import("../lambda/api/index");
  console.log(`[local] Accounti API :${port}`);
  console.log(`[local] STORE_FILE=${process.env.STORE_FILE}`);
  const server = createServer(async (req, res) => {
    const host = req.headers.host || `localhost:${port}`;
    const url = new URL(req.url || "/", `http://${host}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const event = {
      rawPath: url.pathname,
      rawQueryString: url.searchParams.toString(),
      queryStringParameters: Object.fromEntries(url.searchParams.entries()),
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(",") : value || ""]),
      ),
      requestContext: { http: { method: req.method || "GET", path: url.pathname } },
      body: body || undefined,
      isBase64Encoded: false,
    } as APIGatewayProxyEventV2;
    try {
      const result = (await handler(event)) as APIGatewayProxyResultV2;
      if (typeof result === "string") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(result);
        return;
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(result.headers || {})) {
        if (value === undefined || value === false) continue;
        headers[key] = String(value);
      }
      res.writeHead(result.statusCode || 200, headers);
      const payload = result.isBase64Encoded && result.body ? Buffer.from(result.body, "base64") : result.body || "";
      res.end(payload);
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : "error" }));
    }
  });
  server.listen(port, () => console.log(`Accounti API http://localhost:${port}`));
}

void main();
