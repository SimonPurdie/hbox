import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { StartupActions } from "../shared/wire.js";
import type { EntryService } from "./entry-service.js";
import { isRecord, isUuid } from "./validation.js";

export class StartupStore {
  private readonly file: string;
  private pending = Promise.resolve();

  constructor(dataDirectory: string) {
    this.file = path.join(dataDirectory, "startup.json");
  }

  async load(warn?: (message: string) => void): Promise<StartupActions> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    if (!isRecord(value)) throw new Error("Expected an object in startup.json");

    const actions: StartupActions = {};
    for (const [id, raw] of Object.entries(value)) {
      // The original file stored a single action ID per Entry.
      for (const action of Array.isArray(raw) ? raw : [raw]) {
        if (!isUuid(id) || typeof action !== "string" || !action.trim()) {
          const message = `Invalid startup action for Entry ${id}`;
          // Run valid siblings at boot, but never overwrite malformed settings.
          if (!warn) throw new Error(message);
          warn(message);
          continue;
        }
        const group = actions[id] ??= [];
        if (!group.includes(action)) group.push(action);
      }
    }
    return actions;
  }

  update(id: string, action: string | null, enabled: boolean): Promise<StartupActions> {
    const result = this.pending.then(async () => {
      const actions = await this.load();
      const group = new Set(actions[id]);
      if (action === null) group.clear();
      else if (enabled) group.add(action);
      else group.delete(action);

      if (group.size === (actions[id]?.length ?? 0)) return actions;
      if (group.size) actions[id] = [...group];
      else delete actions[id];
      const temporary = `${this.file}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(actions, null, 2) + "\n", "utf8");
      await rename(temporary, this.file);
      return actions;
    });
    this.pending = result.then(() => {}, () => {});
    return result;
  }
}

export async function runStartupActions(
  dataDirectory: string,
  service: Pick<EntryService, "performAction">,
  warn = console.warn,
): Promise<void> {
  let actions: StartupActions;
  try {
    actions = await new StartupStore(dataDirectory).load(warn);
  } catch (error) {
    warn("Cannot read startup.json", error);
    return;
  }
  await Promise.all(Object.entries(actions).flatMap(([entryId, group]) =>
    group.map(async (action) => {
      try {
        await service.performAction(entryId, action);
      } catch (error) {
        warn(`Startup action ${action} failed for Entry ${entryId}`, error);
      }
    }),
  ));
}
