#!/usr/local/bin/node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const input = readline.createInterface({ input: process.stdin });
const threadId = "fixture-thread";
const turnId = "fixture-turn";
const error = { codexErrorInfo: "usageLimitExceeded" };

function emit(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

input.on("line", (line) => {
  const message = JSON.parse(line);
  const reply = (result) => emit({ id: message.id, result });
  switch (message.method) {
    case "initialize":
      reply({});
      break;
    case "initialized":
      break;
    case "account/read":
      reply({ account: { type: "chatgpt" } });
      break;
    case "command/exec":
      reply({ exitCode: 0 });
      break;
    case "thread/start":
      reply({ thread: { id: threadId, modelProvider: "openai" }, modelProvider: "openai", sandbox: { type: "workspaceWrite" }, activePermissionProfile: { id: message.params.permissions } });
      break;
    case "turn/start": {
      const fixture = path.join(process.cwd(), "docs", "neon-poc");
      const status = path.join(fixture, "status.md");
      const content = fs.readFileSync(status, "utf8");
      if (!content.includes("Status: Pending")) throw new Error("Quota fixture requires a seeded status");
      fs.writeFileSync(status, content.replace("Status: Pending", "Status: Ready"));
      fs.writeFileSync(path.join(fixture, "handoff.md"), "# Quota fixture\n\nPartial change from the Codex quota fixture.\n", { flag: "wx" });
      reply({ turn: { id: turnId } });
      emit({ method: "error", params: { threadId, turnId, willRetry: false, error } });
      emit({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error } } });
      break;
    }
    case "account/rateLimits/read":
      reply({ rateLimits: { primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
      break;
    default:
      if (message.id !== undefined) emit({ id: message.id, error: { code: -32601, message: "Unsupported fixture method" } });
  }
});
