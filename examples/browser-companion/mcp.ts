import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { socketPath } from "./paths";
import { tools } from "./protocol";

const send = (reply: object) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...reply }) + "\n");
const pending = new Set<string | number>();
let relay: ReturnType<typeof createConnection> | undefined;
function channel() {
  if (relay && !relay.destroyed) return relay;
  const connection = createConnection(socketPath);
  relay = connection;
  const fail = () => {
    if (relay !== connection) return;
    relay = undefined;
    for (const id of pending)
      send({
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Relais indisponible. Vérifiez le service Browser Companion et relancez la tâche.",
            },
          ],
        },
      });
    pending.clear();
  };
  connection.on("error", fail).on("close", fail);
  const lines = createInterface({ input: connection });
  lines.on("error", fail);
  lines.on("line", (line) => {
    if (connection !== relay) return;
    try {
      const { id, result } = JSON.parse(line);
      if (result == null) throw Error("Missing result");
      if (!pending.delete(id)) return;
      const { image, ...rest } = result;
      const content: object[] = [{ type: "text", text: JSON.stringify(image ? rest : result) }];
      if (typeof image === "string" && image.startsWith("data:image/jpeg;base64,")) {
        content.push({ type: "image", mimeType: "image/jpeg", data: image.slice(23) });
        // Some models answer on a 0–1000 scale unless each image says otherwise.
        const { width, height } = rest.results?.at(-1) ?? {};
        if (width && height)
          content.push({
            type: "text",
            text: `Coordinates on this image are pixels, not a 0–1000 scale: x from 0 to ${width - 1}, y from 0 to ${height - 1}, center ${width >> 1},${height >> 1}.`,
          });
      }
      send({ id, result: { content, isError: !!result.error } });
    } catch {
      connection.destroy();
      fail();
    }
  });
  return connection;
}
createInterface({ input: process.stdin })
  .on("close", () => relay?.end())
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
            serverInfo: { name: "browser-companion", version: "0.5.3" },
          },
        });
      case "ping":
        return send({ id, result: {} });
      case "tools/list":
        return send({ id, result: { tools } });
      case "tools/call":
        if (params && tools.some((t) => t.name === params.name)) {
          const conn = channel();
          pending.add(id);
          return conn.write(
            JSON.stringify({ id, name: params.name, arguments: params.arguments }) + "\n",
          );
        }
        return send({ id, error: { code: -32602, message: "Unknown tool" } });
      default:
        return send({ id, error: { code: -32601, message: "Method not found" } });
    }
  });
