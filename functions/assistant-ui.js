"use strict";

// MCP Apps inline chat cards (B-series): single-file HTML resources served under ui:// with
// mimeType "text/html;profile=mcp-app". Clients that don't support MCP Apps ignore _meta.ui
// and render the normal plain-text tool response.

const fs = require("node:fs");
const path = require("node:path");

const MCP_APP_MIME = "text/html;profile=mcp-app";
const UI_DIR = path.join(__dirname, "assistant-ui");

const load = (file) => fs.readFileSync(path.join(UI_DIR, file), "utf8");

const UI_RESOURCES = [
  {
    name: "always-on-time-events",
    title: "Your events",
    uri: "ui://always-on-time/events.html",
    description: "Upcoming calendar events and alarms from Always On Time.",
    html: load("events.html"),
  },
  {
    name: "always-on-time-change",
    title: "Alarm change receipt",
    uri: "ui://always-on-time/change.html",
    description: "Alarm change receipt with timeline, delivery status, rule preview and Undo.",
    html: load("change.html"),
  },
  {
    name: "always-on-time-doctor",
    title: "Connection diagnostics",
    uri: "ui://always-on-time/doctor.html",
    description: "Phone connection health check and fix steps.",
    html: load("doctor.html"),
  },
];

const UI_BY_TOOL = {
  list_upcoming_alarms: "ui://always-on-time/events.html",
  find_events: "ui://always-on-time/events.html",
  set_event_alarms: "ui://always-on-time/change.html",
  set_series_alarms: "ui://always-on-time/change.html",
  preview_rule: "ui://always-on-time/change.html",
  apply_rule: "ui://always-on-time/change.html",
  undo: "ui://always-on-time/change.html",
  get_status: "ui://always-on-time/doctor.html",
  test_connection: "ui://always-on-time/doctor.html",
};

function toolUiMeta(toolName) {
  const resourceUri = UI_BY_TOOL[toolName];
  return resourceUri ? { ui: { resourceUri } } : undefined;
}

module.exports = { MCP_APP_MIME, UI_BY_TOOL, UI_RESOURCES, toolUiMeta };
