param(
    [Parameter(Mandatory = $true)]
    [int]$PickerParentId
)

Add-Type -AssemblyName UIAutomationClient
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class HboxPickerWindowProbe
{
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr window, int index);
}
"@

$pickerProcess = $null
$pickerWindow = $null
$deadline = [DateTime]::UtcNow.AddSeconds(3)
do {
    $pickerProcess = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object {
            $_.ParentProcessId -eq $PickerParentId -and
            $_.Name -eq "powershell.exe"
        } |
        Select-Object -First 1
    if ($null -ne $pickerProcess) {
        $condition = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
            [int]$pickerProcess.ProcessId
        )
        $pickerWindows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            $condition
        )
        $pickerWindow = @(
            $pickerWindows |
                Where-Object { $_.Current.ClassName -eq "#32770" }
        ) | Select-Object -First 1
    }
    if ($null -eq $pickerWindow) {
        Start-Sleep -Milliseconds 50
    }
} while ($null -eq $pickerWindow -and [DateTime]::UtcNow -lt $deadline)

try {
    if ($null -eq $pickerWindow) {
        throw "The picker did not create a top-level window."
    }
    [pscustomobject]@{
        ForegroundHandle = [HboxPickerWindowProbe]::GetForegroundWindow().ToInt64()
        PickerHandle = $pickerWindow.Current.NativeWindowHandle
        PickerIsTopmost = (
            [HboxPickerWindowProbe]::GetWindowLong(
                [IntPtr]$pickerWindow.Current.NativeWindowHandle,
                -20
            ) -band 0x8
        ) -ne 0
        PickerName = $pickerWindow.Current.Name
    } | ConvertTo-Json -Compress
} finally {
    if ($null -ne $pickerProcess) {
        Stop-Process -Id $pickerProcess.ProcessId -Force -ErrorAction SilentlyContinue
    }
}
