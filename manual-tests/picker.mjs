import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PowerShellFolderPicker } from "../dist/server/picker.js";

const CHILD_FLAG = "HBOX_PICKER_TEST_CHILD";

if (process.env[CHILD_FLAG] === "1") {
  await new PowerShellFolderPicker().pick();
} else {
  test(
    "the folder picker becomes the foreground window",
    { skip: process.platform !== "win32" },
    async (t) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        env: { ...process.env, [CHILD_FLAG]: "1" },
        stdio: "ignore",
        windowsHide: true,
      });
      t.after(() => child.kill());

      const probe = spawnSync(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          fileURLToPath(new URL("picker-window-probe.ps1", import.meta.url)),
          "-PickerParentId",
          String(child.pid),
        ],
        { encoding: "utf8", windowsHide: true },
      );

      assert.equal(probe.status, 0, probe.stderr);
      const result = JSON.parse(probe.stdout);
      assert.equal(result.PickerName, "Browse For Folder");
      assert.equal(
        result.PickerHandle,
        result.ForegroundHandle,
        `the picker opened behind another application: ${probe.stdout}`,
      );
    },
  );
}
