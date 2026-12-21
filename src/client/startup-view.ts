import type { StartupActions } from "../shared/wire.js";
import type { ApiClient } from "./api-client.js";
import { requiredElement } from "./dom.js";
import { createFolder } from "./entries-view.js";
import { matchesEntry, type ClientEntry } from "./model.js";

function actionsFor(entry: ClientEntry) {
  return [
    ...entry.actions,
    { id: "folder", label: "Open folder" },
    { id: "terminal", label: "Open terminal" },
  ];
}

function button(label: string, click: () => void) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.onclick = click;
  return element;
}

function addEntryLabel(row: HTMLElement, entry: ClientEntry | undefined, name: string) {
  if (entry) {
    row.classList.toggle("has-default-action", !!entry.defaultAction);
    row.append(createFolder(entry));
  }
  const label = document.createElement("span");
  label.className = "startup-label";
  label.textContent = name;
  row.append(label);
  return label;
}

export class StartupView {
  readonly dialog = requiredElement<HTMLDialogElement>("startup-dialog");
  private readonly title = requiredElement("startup-title");
  private readonly rows = requiredElement("startup-rows");
  private readonly footer = requiredElement("startup-footer");
  private readonly back = requiredElement<HTMLButtonElement>("startup-back");
  private entries: readonly ClientEntry[] = [];
  private selected: StartupActions = {};
  private saving = false;
  private search = "";
  private request = 0;

  constructor(private readonly api: ApiClient) {
    requiredElement("startup-close").onclick = () => this.dialog.close();
    requiredElement("startup-add").onclick = () => this.pickEntry();
    this.dialog.onclick = (event) => {
      if (event.target === this.dialog) this.dialog.close();
    };
    this.dialog.oncancel = (event) => {
      if (!this.back.hidden) {
        event.preventDefault();
        this.back.click();
      }
    };
  }

  async open(currentEntries: readonly ClientEntry[]): Promise<void> {
    if (this.saving) {
      this.dialog.showModal();
      return;
    }
    const request = ++this.request;
    this.page("Startup");
    this.footer.hidden = true;
    this.rows.textContent = "Loading…";
    this.dialog.showModal();
    try {
      const [entries, selected] = await Promise.all([
        currentEntries.length ? currentEntries : this.api.entries(),
        this.api.startup(),
      ]);
      if (request !== this.request) return;
      this.entries = entries;
      this.selected = selected;
      this.list();
    } catch (error) {
      console.error(error);
      if (request === this.request) this.rows.textContent = "Could not load startup actions.";
    }
  }

  private page(title: string, back?: () => void): void {
    this.title.textContent = title;
    this.back.hidden = !back;
    this.back.onclick = back ?? null;
    this.footer.hidden = !!back;
    this.rows.replaceChildren();
    this.rows.scrollTop = 0;
  }

  private list(): void {
    this.page("Startup");
    this.search = "";
    for (const [id, actions] of Object.entries(this.selected)) {
      const entry = this.entries.find((item) => item.id === id);
      for (const action of actions) {
        const row = document.createElement("div");
        row.className = "startup-row";
        const name = entry?.name ?? id;
        const label = addEntryLabel(row, entry, name);
        const detail = document.createElement("small");
        const definition = entry && actionsFor(entry).find((item) => item.id === action);
        detail.textContent = definition?.label ?? action;
        label.append(detail);
        const remove = button("−", () => void this.update(id, action, false));
        remove.className = "close-details";
        remove.title = `Remove ${detail.textContent} for ${name} from startup`;
        remove.setAttribute("aria-label", remove.title);
        row.append(remove);
        this.rows.append(row);
      }
    }
    if (!this.rows.childElementCount) this.message("No startup actions");
  }

  private message(text: string) {
    const message = document.createElement("p");
    message.textContent = text;
    this.rows.append(message);
    return message;
  }

  private available(entry: ClientEntry) {
    return actionsFor(entry).filter(({ id }) => !this.selected[entry.id]?.includes(id));
  }

  private pickEntry(): void {
    this.page("Add action", () => this.list());
    const input = document.createElement("input");
    input.placeholder = "Find an Entry";
    input.setAttribute("aria-label", input.placeholder);
    input.value = this.search;
    this.rows.append(input);
    const choices: { entry: ClientEntry; row: HTMLButtonElement }[] = [];
    for (const entry of this.entries) {
      if (!entry.available || !this.available(entry).length) continue;
      const row = button("", () => this.pickAction(entry));
      row.className = "startup-row";
      addEntryLabel(row, entry, entry.name);
      row.append("›");
      this.rows.append(row);
      choices.push({ entry, row });
    }
    const empty = this.message(choices.length ? "No matching Entries" : "No more actions available");
    const filter = () => {
      this.search = input.value;
      for (const { entry, row } of choices) row.hidden = !matchesEntry(entry, this.search);
      empty.hidden = choices.some(({ row }) => !row.hidden);
    };
    input.oninput = filter;
    filter();
    input.focus();
  }

  private pickAction(entry: ClientEntry): void {
    this.page(entry.name, () => this.pickEntry());
    for (const action of this.available(entry)) {
      const row = button(action.label, () => void this.update(entry.id, action.id, true));
      row.className = "startup-row";
      row.append(Object.assign(document.createElement("span"), { textContent: "＋" }));
      this.rows.append(row);
    }
    this.rows.querySelector("button")?.focus();
  }

  private async update(id: string, action: string, enabled: boolean): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    this.rows.inert = this.footer.inert = this.back.disabled = true;
    try {
      this.selected = await this.api.setStartupAction(id, action, enabled);
      this.list();
    } catch (error) {
      console.error(error);
      window.alert("Could not save startup actions. Reopen Startup and try again.");
    } finally {
      this.saving = false;
      this.rows.inert = this.footer.inert = this.back.disabled = false;
    }
  }
}
