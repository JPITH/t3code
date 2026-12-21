import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { socketPath } from "./paths";
import { tools } from "./protocol";

const send = (reply: object) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...reply }) + "\n");
const relay = createConnection(socketPath);
relay.on("error", () => console.error("Start the browser companion relay first."));
relay.on("close", () => process.exit(1));
createInterface({ input: relay }).on("line", (line) => {
  const { id, result } = JSON.parse(line);
  const { image, ...rest } = result;
  const content: object[] = [{ type: "text", text: JSON.stringify(image ? rest : result) }];
  if (typeof image === "string" && image.startsWith("data:image/jpeg;base64,")) {
    content.push({ type: "image", mimeType: "image/jpeg", data: image.slice(23) });
  }
  send({ id, result: { content, isError: !!result.error } });
});
createInterface({ input: process.stdin })
  .on("close", () => relay.end())
  .on("line", (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: "Parse error" } });
    }
    const { method, id, params } = request ?? {};
    if (id === undefined) return;
    switch (method) {
      case "initialize":
        return send({
          id,
          result: {
            protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(
              params?.protocolVersion,
            )
              ? params.protocolVersion
              : "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "browser-companion", version: "0.1.0" },
          },
        });
      case "ping":
        return send({ id, result: {} });
      case "tools/list":
        return send({ id, result: { tools } });
      case "tools/call":
        if (params && tools.some((t) => t.name === params.name))
          return relay.write(
            JSON.stringify({ id, name: params.name, arguments: params.arguments }) + "\n",
          );
        return send({ id, error: { code: -32602, message: "Unknown tool" } });
      default:
        return send({ id, error: { code: -32601, message: "Method not found" } });
    }
  });
