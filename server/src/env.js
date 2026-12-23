import { config } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = dirname(fileURLToPath(import.meta.url));

config({ path: resolve(serverDir, "../../.env") });
config({ path: resolve(serverDir, "../.env") });
