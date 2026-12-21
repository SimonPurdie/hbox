import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runStartupActions } from "../dist/server/startup.js";

test("startup is optional and isolates invalid and unavailable Entries", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hbox-startup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "startup.json");
  const missing = "10000000-0000-4000-8000-000000000001";
  const valid = "10000000-0000-4000-8000-000000000002";
  const calls = [];
  const warnings = [];
  const run = () => runStartupActions(directory, {
    async performAction(id, action) {
      calls.push([id, action]);
      if (id === missing) throw new Error("Entry unavailable");
    },
  }, (message) => warnings.push(message));

  await run();
  assert.deepEqual(warnings, []);
  await writeFile(file, "{");
  await run();
  assert.equal(warnings.length, 1);
  await writeFile(file, JSON.stringify({
    invalid: "terminal",
    [missing]: "folder",
    [valid]: "start",
  }));
  await run();
  assert.deepEqual(calls, [[missing, "folder"], [valid, "start"]]);
  assert.equal(warnings.length, 3);
});

test("each distinct action runs once, even when a sibling fails", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hbox-startup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const id = "10000000-0000-4000-8000-000000000001";
  await writeFile(path.join(directory, "startup.json"), JSON.stringify({
    [id]: ["start", "start", "terminal"],
  }));
  const calls = [];
  await runStartupActions(directory, {
    async performAction(entryId, action) {
      calls.push([entryId, action]);
      if (action === "start") throw new Error("Unavailable");
    },
  }, () => {});
  assert.deepEqual(calls, [[id, "start"], [id, "terminal"]]);
});
