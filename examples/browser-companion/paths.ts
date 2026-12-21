import { homedir } from "node:os";
import { join } from "node:path";
export const directory = join(homedir(), ".browser-companion");
export const socketPath = join(directory, "agent.sock");
