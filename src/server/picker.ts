import { spawn } from "node:child_process";

const PICKER_SCRIPT = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class HboxPickerActivator
{
    private delegate bool EnumWindowsCallback(IntPtr window, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder className, int capacity);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint attach, uint attachTo, bool value);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr window);

    [DllImport("user32.dll")]
    private static extern IntPtr SetFocus(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(
        IntPtr window,
        IntPtr insertAfter,
        int x,
        int y,
        int width,
        int height,
        uint flags
    );

    public static bool BringToFront()
    {
        IntPtr picker = IntPtr.Zero;
        uint currentProcessId = (uint)Process.GetCurrentProcess().Id;
        EnumWindows((window, parameter) =>
        {
            uint processId;
            GetWindowThreadProcessId(window, out processId);
            if (processId != currentProcessId)
            {
                return true;
            }

            var className = new StringBuilder(32);
            GetClassName(window, className, className.Capacity);
            if (className.ToString() != "#32770")
            {
                return true;
            }

            picker = window;
            return false;
        }, IntPtr.Zero);

        if (picker == IntPtr.Zero)
        {
            return false;
        }

        var topmost = new IntPtr(-1);
        const uint noMove = 0x0002;
        const uint noSize = 0x0001;
        const uint showWindow = 0x0040;
        IntPtr foreground = GetForegroundWindow();
        uint foregroundProcessId;
        uint foregroundThreadId = GetWindowThreadProcessId(
            foreground,
            out foregroundProcessId
        );
        uint currentThreadId = GetCurrentThreadId();
        bool attached = foregroundThreadId != 0 && foregroundThreadId != currentThreadId &&
            AttachThreadInput(currentThreadId, foregroundThreadId, true);
        try
        {
            SetWindowPos(picker, topmost, 0, 0, 0, 0, noMove | noSize | showWindow);
            BringWindowToTop(picker);
            SetForegroundWindow(picker);
            SetFocus(picker);
        }
        finally
        {
            if (attached)
            {
                AttachThreadInput(currentThreadId, foregroundThreadId, false);
            }
        }
        return GetForegroundWindow() == picker;
    }
}
'@
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Choose the folder for this HBOX Entry'
$dialog.ShowNewFolderButton = $false
$activationTimer = New-Object System.Windows.Forms.Timer
$activationTimer.Interval = 50
$activationTimer.Add_Tick({
  if ([HboxPickerActivator]::BringToFront()) {
    $activationTimer.Stop()
  }
})
$activationTimer.Start()
try {
  if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Write($dialog.SelectedPath)
  }
} finally {
  $activationTimer.Stop()
  $activationTimer.Dispose()
  $dialog.Dispose()
}
`;

export class PickerBusyError extends Error {
  constructor() {
    super("A folder picker is already open.");
  }
}

export interface FolderPicker {
  pick(): Promise<string | null>;
}

export class PowerShellFolderPicker implements FolderPicker {
  private active = false;

  async pick(): Promise<string | null> {
    if (this.active) {
      throw new PickerBusyError();
    }

    this.active = true;
    try {
      const output = await runPicker();
      const selectedPath = output.trim();
      return selectedPath || null;
    } finally {
      this.active = false;
    }
  }
}

async function runPicker(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        PICKER_SCRIPT,
      ],
      {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8"));
        return;
      }
      reject(
        new Error(
          Buffer.concat(stderr).toString("utf8").trim() ||
            `The folder picker exited with code ${code ?? "unknown"}.`,
        ),
      );
    });
  });
}
