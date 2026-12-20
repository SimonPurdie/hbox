import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createHttpServer } from "../dist/server/http-app.js";
import { launchEnvironment } from "../dist/server/native-app.js";

import assert from "node:assert/strict";
import { readEntryMetadata } from "../dist/server/metadata.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionManager } from "../dist/server/session-manager.js";
import { SessionStore } from "../dist/server/session-store.js";

const definition = {
  id: "dev-server",
  type: "process",
  label: "Development server",
  command: ["npm", "run", "dev"],
  stopCommand: null,
  readyUrl: "http://127.0.0.1:5173/",
  openUrl: "http://127.0.0.1:5173/",
  singleInstance: true,
};

const entry = {
  id: "5f1801d8-039e-4d66-8691-b01cbe293fdd",
  location: {
    kind: "wsl",
    distribution: "Ubuntu",
    path: "/home/simon/project",
  },
  lastKnown: {
    name: "Web Project",
    tags: ["web"],
    defaultAction: "start-app",
    actions: [{ id: "start-app", label: "Start app" }],
    hasCustomIcon: false,
  },
};

class FakeRuntime {
  inspections = new Map();
  starts = [];
  stops = [];
  cleanups = [];

  async start(session) {
    this.starts.push(session.id);
    this.inspections.set(session.id, { kind: "pending" });
  }

  async inspect(session) {
    return this.inspections.get(session.id) ?? { kind: "pending" };
  }

  async stop(session, force) {
    this.stops.push({ id: session.id, force });
    return true;
  }

  async cleanup(session) {
    this.cleanups.push(session.id);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, message, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

test("starts, reconciles, persists, and cleanly stops a WSL Session", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = new FakeRuntime();
  const opened = [];
  const options = {
    pollIntervalMs: 0,
    probeUrl: async () => true,
  };
  const manager = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async (url) => opened.push(url) },
    options,
  );
  await manager.initialize();

  const started = await manager.startSession(entry, definition);
  assert.equal(started.status, "starting");
  assert.deepEqual(runtime.starts, [started.id]);

  runtime.inspections.set(started.id, { kind: "alive", pid: 123 });
  await manager.reconcileNow();
  assert.deepEqual(opened, ["http://127.0.0.1:5173/"]);
  assert.deepEqual(
    (await manager.listSessions()).map(
      ({ status, canOpen, canStop, canRestart }) => ({
        status,
        canOpen,
        canStop,
        canRestart,
      }),
    ),
    [
      {
        status: "running",
        canOpen: true,
        canStop: true,
        canRestart: true,
      },
    ],
  );

  const replacement = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async (url) => opened.push(url) },
    options,
  );
  await replacement.initialize();
  assert.equal((await replacement.listSessions())[0].status, "running");
  assert.equal(opened.length, 1);

  await replacement.stopSession(started.id);
  assert.equal((await replacement.listSessions())[0].status, "stopping");
  assert.deepEqual(runtime.stops, [{ id: started.id, force: false }]);
  runtime.inspections.set(started.id, { kind: "exited", exitCode: 143 });
  await replacement.reconcileNow();
  assert.deepEqual(await replacement.listSessions(), []);
  assert.deepEqual(runtime.cleanups, [started.id]);
});

test("removes a Session that exits successfully without a stop request", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = new FakeRuntime();
  const store = new SessionStore(root);
  const manager = new SessionManager(
    store,
    runtime,
    { openUrl: async () => {} },
    { pollIntervalMs: 0, probeUrl: async () => true },
  );
  await manager.initialize();

  const started = await manager.startSession(entry, definition);
  runtime.inspections.set(started.id, { kind: "exited", exitCode: 0 });
  await manager.reconcileNow();

  assert.deepEqual(await manager.listSessions(), []);
  assert.deepEqual(runtime.cleanups, [started.id]);
  assert.deepEqual(await store.load(), []);
});

test("retains failures and disables destructive actions when identity is uncertain", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = new FakeRuntime();
  const manager = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async () => {} },
    { pollIntervalMs: 0, probeUrl: async () => true },
  );
  await manager.initialize();

  const started = await manager.startSession(entry, definition);
  runtime.inspections.set(started.id, {
    kind: "disconnected",
    reason: "The WSL environment restarted.",
  });
  await manager.reconcileNow();

  const [disconnected] = await manager.listSessions();
  assert.equal(disconnected.status, "disconnected");
  assert.equal(disconnected.canStop, false);
  assert.equal(disconnected.canRestart, false);
  assert.equal(disconnected.canForget, true);
  assert.equal(disconnected.canRecheck, true);
  await assert.rejects(
    manager.stopSession(started.id),
    /cannot be stopped/i,
  );

  runtime.inspections.set(started.id, { kind: "alive", pid: 321 });
  await manager.recheckSession(started.id);
  assert.equal((await manager.listSessions())[0].status, "running");

  runtime.inspections.set(started.id, { kind: "exited", exitCode: 1 });
  await manager.reconcileNow();
  const [failed] = await manager.listSessions();
  assert.equal(failed.status, "failed");
  assert.equal(failed.canRestart, true);
  assert.equal(failed.canForget, true);
  assert.match(failed.message, /code 1/);
});

test("reuses a running single-instance Session instead of starting a duplicate", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = new FakeRuntime();
  const opened = [];
  const manager = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async (url) => opened.push(url) },
    { pollIntervalMs: 0, probeUrl: async () => true },
  );
  await manager.initialize();

  const first = await manager.startSession(entry, definition);
  runtime.inspections.set(first.id, { kind: "alive", pid: 123 });
  await manager.reconcileNow();
  await manager.startSession(entry, definition);

  assert.equal(runtime.starts.length, 1);
  assert.equal((await manager.listSessions()).length, 1);
  assert.deepEqual(opened, [
    "http://127.0.0.1:5173/",
    "http://127.0.0.1:5173/",
  ]);
});

test("accepts a Windows Entry through the shared Session lifecycle", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = new FakeRuntime();
  const manager = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async () => {} },
    { pollIntervalMs: 0, probeUrl: async () => true },
  );
  await manager.initialize();

  const started = await manager.startSession(
    {
      ...entry,
      location: { kind: "windows", path: String.raw`E:\Project` },
    },
    definition,
  );
  assert.equal(started.status, "starting");
  assert.deepEqual(runtime.starts, [started.id]);
});

test("does not queue automatic reconciliation while a probe is slow", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = new FakeRuntime();
  const probe = deferred();
  let probeCalls = 0;
  const manager = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async () => {} },
    {
      pollIntervalMs: 5,
      probeUrl: async () => {
        probeCalls += 1;
        return await probe.promise;
      },
    },
  );
  t.after(() => manager.close());
  await manager.initialize();
  const started = await manager.startSession(entry, definition);
  runtime.inspections.set(started.id, { kind: "alive", pid: 123 });

  await waitFor(
    () => probeCalls === 1,
    "The automatic readiness probe did not start.",
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(probeCalls, 1);

  manager.close();
  probe.resolve(true);
  await manager.reconcileNow();
  assert.equal((await manager.listSessions())[0].status, "running");
});

test("a slow Session does not delay an action on another Session", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const slowInspection = deferred();
  const slowInspectionStarted = deferred();
  const stopped = deferred();
  let slowSessionId;
  const runtime = {
    async start() {},
    async inspect(session) {
      if (session.id === slowSessionId) {
        slowInspectionStarted.resolve();
        return await slowInspection.promise;
      }
      return { kind: "alive", pid: 456 };
    },
    async stop(session, force) {
      stopped.resolve({ id: session.id, force });
      return true;
    },
    async cleanup() {},
  };
  const manager = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async () => {} },
    {
      pollIntervalMs: 0,
      reconcileConcurrency: 1,
      probeUrl: async () => true,
    },
  );
  await manager.initialize();
  const first = await manager.startSession(
    entry,
    { ...definition, singleInstance: false },
  );
  slowSessionId = first.id;
  const second = await manager.startSession(
    {
      ...entry,
      id: "9d65c13b-32db-46c5-a537-6196bc36a8b4",
      lastKnown: { ...entry.lastKnown, name: "Other Project" },
    },
    { ...definition, singleInstance: false },
  );

  const reconciliation = manager.reconcileNow();
  await slowInspectionStarted.promise;
  const stop = manager.stopSession(second.id);
  const stopResult = await Promise.race([
    stopped.promise,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("The unrelated stop action was delayed.")),
        250,
      ),
    ),
  ]);
  assert.deepEqual(stopResult, { id: second.id, force: false });
  await stop;

  slowInspection.resolve({ kind: "alive", pid: 123 });
  await reconciliation;
  assert.equal(
    (await manager.listSessions()).find(({ id }) => id === second.id).status,
    "stopping",
  );
});

test("a stale inspection cannot overwrite a newer Session action", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const staleInspection = deferred();
  const inspectionStarted = deferred();
  let inspectionCalls = 0;
  const runtime = {
    async start() {},
    async inspect() {
      inspectionCalls += 1;
      if (inspectionCalls === 1) {
        inspectionStarted.resolve();
        return await staleInspection.promise;
      }
      return { kind: "alive", pid: 456 };
    },
    async stop() {
      return true;
    },
    async cleanup() {},
  };
  const manager = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async () => {} },
    { pollIntervalMs: 0, probeUrl: async () => true },
  );
  await manager.initialize();
  const started = await manager.startSession(entry, definition);

  const reconciliation = manager.reconcileNow();
  await inspectionStarted.promise;
  await manager.stopSession(started.id);
  staleInspection.resolve({ kind: "alive", pid: 123 });
  await reconciliation;

  const [session] = await manager.listSessions();
  assert.equal(session.status, "stopping");
  assert.equal(inspectionCalls, 2);
});

test("reconciles Sessions with bounded concurrency and persists every result", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let activeInspections = 0;
  let maximumInspections = 0;
  const runtime = {
    async start() {},
    async inspect() {
      activeInspections += 1;
      maximumInspections = Math.max(maximumInspections, activeInspections);
      await new Promise((resolve) => setImmediate(resolve));
      activeInspections -= 1;
      return { kind: "alive", pid: 123 };
    },
    async stop() {
      return true;
    },
    async cleanup() {},
  };
  const manager = new SessionManager(
    new SessionStore(root),
    runtime,
    { openUrl: async () => {} },
    {
      pollIntervalMs: 0,
      reconcileConcurrency: 3,
      probeUrl: async () => true,
    },
  );
  await manager.initialize();
  for (let index = 0; index < 7; index += 1) {
    await manager.startSession(
      {
        ...entry,
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      },
      { ...definition, singleInstance: false },
    );
  }

  await manager.reconcileNow();

  assert.equal(maximumInspections, 3);
  assert.deepEqual(
    (await manager.listSessions()).map(({ status }) => status),
    Array(7).fill("running"),
  );
  assert.deepEqual(
    (await new SessionStore(root).load()).map(({ status }) => status),
    Array(7).fill("running"),
  );
});

test("migrates version 1 WSL Session records", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { stopCommand: _stopCommand, ...legacyDefinition } = definition;
  await writeFile(
    path.join(root, "sessions.json"),
    JSON.stringify({
      version: 1,
      sessions: [
        {
          id: "88e1ff42-e6da-4b7c-a7f5-28583a25c7e0",
          entryId: entry.id,
          entryName: entry.lastKnown.name,
          definitionId: definition.id,
          definition: legacyDefinition,
          location: entry.location,
          status: "running",
          startedAt: "2026-01-01T00:00:00.000Z",
          readyAt: "2026-01-01T00:00:01.000Z",
          message: null,
          openPending: false,
          stopRequestedAt: null,
          restartPending: false,
        },
      ],
    }),
  );

  const [migrated] = await new SessionStore(root).load();
  assert.equal(migrated.definition.stopCommand, null);
  assert.equal(migrated.location.kind, "wsl");
});
async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

async function nativeFixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-native-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = new FakeRuntime();
  const opened = [];
  const makeManager = () => new SessionManager(new SessionStore(root), runtime,
    { openUrl: async url => opened.push(url) }, { pollIntervalMs: 0, ...options });
  const manager = makeManager();
  await manager.initialize();
  const app = { id: "example", instance: randomUUID(), posts: [], ready: true };
  const server = createServer((req, res) => {
    if (req.method === "POST") {
      app.posts.push(req.headers["hbox-instance-id"]);
      if (req.headers["hbox-action"] !== "stop" ||
          req.headers["hbox-app-id"] !== app.id ||
          req.headers["hbox-instance-id"] !== app.instance) {
        res.writeHead(409).end();
        return;
      }
      res.writeHead(202).end();
      if (!app.ignoreStop) server.close();
      return;
    }
    res.writeHead(app.ready ? 200 : 503, {
      "HBOX-App-Id": app.id, "HBOX-Instance-Id": app.instance,
    }).end();
  });
  const readyUrl = await listen(t, server);
  const native = { ...definition, appId: app.id, readyUrl, openUrl: readyUrl };
  return { app, server, manager, makeManager, runtime, native, opened };
}

test("attaches, recovers after HBOX restart and stops only the identified app", async t => {
  const { app, manager, makeManager, runtime, native, opened } = await nativeFixture(t);
  const session = await manager.startSession(entry, native);
  assert.equal(session.status, "running");
  assert.deepEqual(opened, [native.openUrl]);
  manager.close();
  const restored = makeManager();
  await restored.initialize();
  assert.equal((await restored.listSessions())[0].canStop, true);
  await restored.stopSession(session.id);
  await restored.reconcileNow();
  assert.deepEqual(app.posts, [app.instance]);
  assert.deepEqual(await restored.listSessions(), []);
  assert.deepEqual([runtime.starts, runtime.stops, runtime.cleanups], [[], [], []]);
});

test("an attached restart waits for shutdown before launching a fresh session", async t => {
  const { manager, native, runtime } = await nativeFixture(t);
  const session = await manager.startSession(entry, native);
  await manager.restartSession(session.id);
  assert.equal(runtime.starts.length, 0);
  await manager.reconcileNow();
  assert.equal(runtime.starts.length, 1);
  assert.notEqual(runtime.starts[0], session.id);
});

test("a replacement instance exiting cannot complete an earlier Restart", async t => {
  const { manager, makeManager, app, server, native, runtime } = await nativeFixture(t);
  app.ignoreStop = true;
  const session = await manager.startSession(entry, native);
  await manager.restartSession(session.id);

  app.instance = randomUUID();
  await manager.reconcileNow();
  assert.equal((await manager.listSessions())[0].status, "disconnected");
  manager.close();

  await new Promise(resolve => server.close(resolve));
  const restored = makeManager();
  await restored.initialize();
  assert.deepEqual(runtime.starts, []);
  assert.deepEqual(await restored.listSessions(), []);
});

test("Stop refuses a replacement instance", async t => {
  const { manager, app, native } = await nativeFixture(t);
  const session = await manager.startSession(entry, native);
  app.instance = randomUUID();
  await assert.rejects(manager.openSession(session.id));
  await assert.rejects(manager.stopSession(session.id));
  assert.deepEqual(app.posts, []);
  assert.equal((await manager.listSessions())[0].canStop, false);
});

test("a different app returning 200 cannot trigger launch or open", async t => {
  const { manager, app, native, opened, runtime } = await nativeFixture(t);
  app.id = "other";
  assert.equal((await manager.startSession(entry, native)).status, "failed");
  assert.deepEqual([runtime.starts, opened], [[], []]);
});

test("callback checks only its launch, verifies readiness and opens once", async t => {
  const { manager, app, server, native, opened, runtime } = await nativeFixture(t);
  await new Promise(resolve => server.close(resolve));
  const session = await manager.startSession(entry, native);
  runtime.inspections.set(session.id, { kind: "alive", pid: 42 });
  server.listen(Number(new URL(native.readyUrl).port), "127.0.0.1");
  await once(server, "listening");
  const base = await listen(t, createHttpServer({}, ".", undefined, undefined,
    undefined, "test", manager));
  const env = launchEnvironment(session.id);
  const notify = (token = env.HBOX_READY_TOKEN) => fetch(
    base + new URL(env.HBOX_READY_URL).pathname,
    { method: "POST", headers: { Origin: base, Authorization: "Bearer " + token } });
  assert.equal((await notify("wrong")).status, 403);
  assert.equal((await notify()).status, 202);
  assert.deepEqual(opened, []);
  app.instance = env.HBOX_INSTANCE_ID;
  await Promise.all([notify(), notify()]);
  assert.deepEqual(opened, [native.openUrl]);
});

test("the integration parser only accepts single-instance loopback native apps", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hbox-metadata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".hbox"));
  const session = { type: "process", label: "Example", command: ["node", "app.js"],
    appId: "example", readyUrl: "http://127.0.0.1:4321/health" };
  await writeFile(path.join(root, ".hbox", "entry.json"), JSON.stringify({
    sessions: {
      valid: session,
      multi: { ...session, singleInstance: false },
      remote: { ...session, readyUrl: "https://example.org/" },
      missing: { ...session, readyUrl: undefined },
    },
  }));
  const metadata = await readEntryMetadata({ kind: "windows", path: root }, () => {});
  assert.deepEqual(metadata.sessionDefinitions.map(s => s.appId), ["example"]);
  assert.deepEqual(metadata.diagnostics.map(d => d.code), Array(3).fill("invalid_app_id"));
});

test("without a notification normal monitoring opens a ready native app", async t => {
  const { manager, app, native, opened, runtime } = await nativeFixture(t);
  app.ready = false;
  const session = await manager.startSession(entry, native);
  assert.equal(session.status, "starting");
  assert.deepEqual(runtime.starts, []);
  app.ready = true;
  await manager.reconcileNow();
  assert.deepEqual(opened, [native.openUrl]);
});

test("attached shutdown timeout never force-kills a process", async t => {
  let now = Date.now();
  const { manager, app, native, runtime } = await nativeFixture(t, { now: () => new Date(now) });
  app.ignoreStop = true;
  const session = await manager.startSession(entry, native);
  await manager.stopSession(session.id);
  now += 9000;
  await manager.reconcileNow();
  assert.equal((await manager.listSessions())[0].canStop, true);
  assert.deepEqual(runtime.stops, []);
});
