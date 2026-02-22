<#
.SYNOPSIS
    Captures Roblox Studio window using PrintWindow API (no focus stealing, no z-order issues).
.PARAMETER OutputPath
    Full path where the screenshot should be saved (including filename.png)
.EXAMPLE
    .\Capture-RobloxStudio.ps1 -OutputPath "screenshots\test.png"
#>
param(
    [Parameter(Mandatory=$true)]
    [string]$OutputPath
)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32Capture {
    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    // PW_RENDERFULLCONTENT = 0x2 — captures DX/composited content without focus
    public const uint PW_RENDERFULLCONTENT = 0x00000002;
    public const int SW_RESTORE = 9;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }
}
"@

# Find Roblox Studio window
$processes = Get-Process | Where-Object { $_.MainWindowTitle -like "*Roblox Studio*" -or $_.ProcessName -eq "RobloxStudioBeta" }

if ($processes.Count -eq 0) {
    Write-Error "Roblox Studio is not running"
    exit 1
}

$process = $processes[0]
$hwnd = $process.MainWindowHandle

if ($hwnd -eq [IntPtr]::Zero) {
    Write-Error "Could not get window handle for Roblox Studio"
    exit 1
}

# If minimized, restore it (PrintWindow can't capture minimized windows)
if ([Win32Capture]::IsIconic($hwnd)) {
    [Win32Capture]::ShowWindow($hwnd, [Win32Capture]::SW_RESTORE) | Out-Null
    Start-Sleep -Milliseconds 300
}

# Get window dimensions
$rect = New-Object Win32Capture+RECT
$success = [Win32Capture]::GetWindowRect($hwnd, [ref]$rect)

if (-not $success) {
    Write-Error "Failed to get window rectangle"
    exit 1
}

$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top

if ($width -lt 100 -or $height -lt 100) {
    Write-Error "Window too small or minimized: ${width}x${height}"
    exit 1
}

Write-Host "Capturing window via PrintWindow: ${width}x${height}"

# Create bitmap and capture via PrintWindow (NO focus steal, NO z-order issues)
$bitmap = New-Object System.Drawing.Bitmap($width, $height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$hdc = $graphics.GetHdc()

$captured = [Win32Capture]::PrintWindow($hwnd, $hdc, [Win32Capture]::PW_RENDERFULLCONTENT)

$graphics.ReleaseHdc($hdc)
$graphics.Dispose()

if (-not $captured) {
    $bitmap.Dispose()
    Write-Error "PrintWindow failed — Studio may be using an unsupported renderer"
    exit 1
}

# Ensure output directory exists
$fullPath = if ([System.IO.Path]::IsPathRooted($OutputPath)) {
    $OutputPath
} else {
    Join-Path (Get-Location) $OutputPath
}

$dir = Split-Path -Parent $fullPath
if ($dir -and !(Test-Path $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
}

# Save
$bitmap.Save($fullPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bitmap.Dispose()

$fileInfo = Get-Item $fullPath
Write-Output "Screenshot saved: $fullPath ($($fileInfo.Length) bytes)"
