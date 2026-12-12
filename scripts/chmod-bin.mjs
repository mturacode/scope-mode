// Make the built CLI executable; tsc does not preserve file modes.
import { chmodSync } from "node:fs";
chmodSync(new URL("../dist/cli.js", import.meta.url), 0o755);
