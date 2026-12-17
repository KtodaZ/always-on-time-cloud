"use strict";

// What get_status reports about the connector itself, separately from the phone's app version, so
// anyone can tell whether a connector update has reached an assistant:
// - version: bumped by hand when tools or instructions change in a way assistants should notice.
// - toolSchemaVersion: a hash of the instructions and every tool's name, description and input
//   schema, exactly as assistants receive them.
// - build: a hash of the deployed functions source (every top-level .js file here), so it matches
//   `node scripts/server-build-id.mjs` run at the commit that was deployed.
// - revision: Cloud Run's revision name, which changes with every deploy.
// The deploy commit itself isn't baked in: the deploy is signed only when its artifacts match the
// repository, so the source can't carry a value written at deploy time.

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const z = require("zod");

const SERVER_VERSION = "1.1.0";

const short = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** A hash of the functions source: every top-level .js file in this directory, by name. */
function buildId(dir = __dirname) {
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".js")).sort();
  const hash = createHash("sha256");
  for (const name of files) hash.update(`${name}\0`).update(fs.readFileSync(path.join(dir, name))).update("\0");
  return hash.digest("hex").slice(0, 12);
}

function schemaOf(shape) {
  try {
    return z.toJSONSchema(z.object(shape ?? {}));
  } catch {
    return Object.keys(shape ?? {}).sort();
  }
}

/** A hash of what assistants are given: the instructions and each tool's definition. */
function toolSchemaVersion(instructions, tools) {
  return short(JSON.stringify({
    instructions,
    tools: tools.map((tool) => ({ name: tool.name, title: tool.title, description: tool.description, input: schemaOf(tool.inputSchema) })),
  }));
}

let cached;
/** The connector's version facts; the instructions and tools are read lazily (assistant-tools requires this module's users). */
function serverInfo() {
  if (!cached) {
    const { INSTRUCTIONS: instructions, TOOLS: tools } = require("./assistant-tools");
    let build = null;
    try {
      build = buildId();
    } catch {
      // Unreadable source leaves the build unknown; nothing else depends on it.
    }
    cached = { version: SERVER_VERSION, toolSchemaVersion: toolSchemaVersion(instructions, tools), build };
  }
  return { ...cached, revision: process.env.K_REVISION || null };
}

module.exports = { SERVER_VERSION, buildId, serverInfo, toolSchemaVersion };
