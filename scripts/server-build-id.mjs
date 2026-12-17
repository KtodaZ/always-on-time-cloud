// Prints the connector's build id for the checked-out source, to compare with the "build" that
// get_status reports (functions/assistant-server-info.js).
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildId } = require("../functions/assistant-server-info.js");
console.log(buildId(new URL("../functions/", import.meta.url).pathname));
