// The fixture replaces this constant only in its temporary extension copy.
const fixtureOrigin = null;
export function fixture(raw) {
  return (
    fixtureOrigin !== null &&
    [fixtureOrigin, fixtureOrigin.replace("127.0.0.1", "localhost")].includes(new URL(raw).origin)
  );
}
export function publicAddress(ip) {
  const host = ip.includes(":") ? "[" + ip.replace(/^\[|\]$/g, "") + "]" : ip;
  return webURL("http://" + host);
}
export function webURL(raw) {
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return false;
    if (fixture(u)) return true;
    const h = u.hostname.replace(/\.+$/, "");
    if (h.startsWith("["))
      return /^\[[23][\da-f]{3}:/.test(h) && !/^\[(2001:(0:|:|db8:)|2002:)/.test(h);
    if (
      !h.includes(".") ||
      /\.(localhost|local|localdomain|internal|home|lan|arpa|test|invalid|onion)$/.test(h)
    )
      return false;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(h)) return true;
    const [a, b, c] = h.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  } catch {
    return false;
  }
}

const utf8 = new TextEncoder();
export const random = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
export const token = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const keyFor = (secret) =>
  crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
export async function proof(key, transcript, role) {
  const bytes = await crypto.subtle.sign(
    "HMAC",
    key,
    utf8.encode(JSON.stringify([transcript, role])),
  );
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
export async function verify(key, transcript, role, signature) {
  if (typeof signature !== "string" || signature.length !== 44) return false;
  return crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.from(atob(signature), (c) => c.charCodeAt(0)),
    utf8.encode(JSON.stringify([transcript, role])),
  );
}
// Bind every message to this handshake, direction and sequence, including control messages.
export function channel(ws, key, transcript, role) {
  let sent = 0,
    received = 0,
    queue = Promise.resolve();
  return {
    send(message) {
      const body = JSON.stringify(message),
        index = ++sent;
      queue = queue
        .then(async () => {
          const mac = await proof(key, transcript, [role, index, body]);
          if (ws.readyState === 1) ws.send(JSON.stringify({ body, mac }));
        })
        .catch(() => ws.close());
      return queue;
    },
    async read({ body, mac }) {
      const other = role === "relay" ? "browser" : "relay";
      if (
        typeof body !== "string" ||
        !(await verify(key, transcript, [other, ++received, body], mac))
      )
        throw Error("Invalid authenticated message");
      return JSON.parse(body);
    },
  };
}
