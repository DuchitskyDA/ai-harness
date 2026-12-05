import path from "node:path";

import { main } from "../cli.mjs";

process.exitCode = await main(process.argv.slice(2), {
  projectsDir: path.join(import.meta.dirname, "projects"),
});
