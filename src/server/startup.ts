import { readFile } from "node:fs/promises";
import path from "node:path";
import type { EntryService } from "./entry-service.js";
import { isRecord, isUuid } from "./validation.js";

export async function runStartupActions(
  dataDirectory: string,
  service: Pick<EntryService, "performAction">,
  warn = console.warn,
): Promise<void> {
  let actions: unknown;
  try {
    actions = JSON.parse(await readFile(path.join(dataDirectory, "startup.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      warn("Cannot read startup.json", error);
    }
    return;
  }
  if (!isRecord(actions)) {
    warn("Expected an object mapping Entry IDs to action IDs in startup.json");
    return;
  }

  await Promise.all(Object.entries(actions).map(async ([entryId, action]) => {
    if (!isUuid(entryId) || typeof action !== "string" || !action.trim()) {
      warn(`Invalid startup action for Entry ${entryId}`);
      return;
    }
    try {
      await service.performAction(entryId, action);
    } catch (error) {
      warn(`Startup action ${action} failed for Entry ${entryId}`, error);
    }
  }));
}
