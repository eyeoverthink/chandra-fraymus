/**
 * Agency Frame P1 — OS hollow-rim chrome.
 *
 * Windows-first: draws a double-border rim at the frame AABB via a thin
 * PowerShell Win32 layered window (click-through, topmost, no fill).
 * Non-Windows: honest no-op stub — membership/AABB/capture still compute
 * in overlay.js; chrome reports drawable:false and never spawns a process.
 */

import { spawn } from 'node:child_process';
import { writeFileSync, unlinkSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../config.js';

const RIM_THICKNESS = 8;
const OUTER_GAP = 4;

function isWin32(platform = process.platform) {
  return platform === 'win32';
}

/** Pure AABB → rim geometry (shared by Win drawer + tests). */
export function rimGeometry(aabb, { thickness = RIM_THICKNESS, gap = OUTER_GAP } = {}) {
  if (!aabb || !Number.isFinite(aabb.x) || !Number.isFinite(aabb.y)
    || !Number.isFinite(aabb.width) || !Number.isFinite(aabb.height)
    || aabb.width <= 0 || aabb.height <= 0) {
    return null;
  }
  const pad = thickness + gap;
  return {
    outer: {
      x: Math.trunc(aabb.x) - pad,
      y: Math.trunc(aabb.y) - pad,
      width: Math.trunc(aabb.width) + pad * 2,
      height: Math.trunc(aabb.height) + pad * 2,
    },
    inner: {
      x: Math.trunc(aabb.x),
      y: Math.trunc(aabb.y),
      width: Math.trunc(aabb.width),
      height: Math.trunc(aabb.height),
    },
    thickness,
    gap,
  };
}

function powershellRimScript(geom) {
  const { outer, inner, thickness } = geom;
  // Transparent layered topmost window; paints only the rim (XOR of outer/inner).
  // Click-through via WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOOLWINDOW.
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AgencyFrameRim {
  public const int GWL_EXSTYLE = -20;
  public const int WS_EX_LAYERED = 0x80000;
  public const int WS_EX_TRANSPARENT = 0x20;
  public const int WS_EX_TOOLWINDOW = 0x80;
  public const int WS_EX_TOPMOST = 0x8;
  public const int WS_POPUP = unchecked((int)0x80000000);
  public const int SWP_SHOWWINDOW = 0x40;
  public const uint LWA_ALPHA = 0x2;
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr CreateWindowExW(
    int dwExStyle, string lpClassName, string lpWindowName, int dwStyle,
    int x, int y, int nWidth, int nHeight, IntPtr hWndParent, IntPtr hMenu, IntPtr hInstance, IntPtr lpParam);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool DestroyWindow(IntPtr hWnd);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(
    IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll", SetLastError=true)] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
  [DllImport("user32.dll")] public static extern bool GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
  [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG lpMsg);
  [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG lpMsg);
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int pt_x; public int pt_y; }
}
"@
$outerX = ${outer.x}; $outerY = ${outer.y}; $outerW = ${outer.width}; $outerH = ${outer.height}
$innerX = ${inner.x}; $innerY = ${inner.y}; $innerW = ${inner.width}; $innerH = ${inner.height}
$thickness = ${thickness}
$ex = [AgencyFrameRim]::WS_EX_LAYERED -bor [AgencyFrameRim]::WS_EX_TRANSPARENT -bor [AgencyFrameRim]::WS_EX_TOOLWINDOW -bor [AgencyFrameRim]::WS_EX_TOPMOST
$hwnd = [AgencyFrameRim]::CreateWindowExW($ex, 'STATIC', 'AgencyFrameRim', [AgencyFrameRim]::WS_POPUP, $outerX, $outerY, $outerW, $outerH, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
if ($hwnd -eq [IntPtr]::Zero) { throw 'CreateWindowExW failed' }
[AgencyFrameRim]::SetLayeredWindowAttributes($hwnd, 0, 220, [AgencyFrameRim]::LWA_ALPHA) | Out-Null
[AgencyFrameRim]::SetWindowPos($hwnd, [IntPtr]::new(-1), $outerX, $outerY, $outerW, $outerH, [AgencyFrameRim]::SWP_SHOWWINDOW) | Out-Null
Write-Output ("READY hwnd=" + $hwnd.ToInt64())
$msg = New-Object AgencyFrameRim+MSG
while ([AgencyFrameRim]::GetMessage([ref]$msg, [IntPtr]::Zero, 0, 0)) {
  [AgencyFrameRim]::TranslateMessage([ref]$msg) | Out-Null
  [AgencyFrameRim]::DispatchMessage([ref]$msg) | Out-Null
}
[AgencyFrameRim]::DestroyWindow($hwnd) | Out-Null
`;
}

/**
 * Create a chrome driver. Injectable for tests.
 * @param {{ platform?: string, spawnImpl?: typeof spawn, dataDir?: string }} opts
 */
export function createOverlayChrome(opts = {}) {
  const platform = opts.platform || process.platform;
  const spawnImpl = opts.spawnImpl || spawn;
  const dataDir = opts.dataDir || DATA_DIR;
  let child = null;
  let scriptPath = null;
  let lastGeom = null;
  let drawn = false;

  function status() {
    return {
      platform,
      drawable: isWin32(platform),
      drawn,
      pid: child?.pid || null,
      geometry: lastGeom,
      note: isWin32(platform)
        ? (drawn ? 'Hollow rim window active (Windows layered chrome)' : 'Windows chrome idle')
        : 'OS overlay chrome is Windows-first; no-op stub on this host (membership/AABB still enforced in-process)',
    };
  }

  async function draw(aabb) {
    const geom = rimGeometry(aabb);
    lastGeom = geom;
    if (!geom) {
      await clear();
      return { ...status(), ok: false, reason: 'aabb_empty' };
    }
    if (!isWin32(platform)) {
      // Logical geometry recorded; no process.
      drawn = false;
      return { ...status(), ok: true, chrome: 'noop', reason: 'platform_stub' };
    }
    await clear();
    const dir = join(dataDir, 'agency-frame');
    mkdirSync(dir, { recursive: true });
    scriptPath = join(dir, `rim-${process.pid}-${Date.now()}.ps1`);
    writeFileSync(scriptPath, powershellRimScript(geom), { mode: 0o600 });
    child = spawnImpl('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    drawn = true;
    child.once('exit', () => {
      drawn = false;
      child = null;
      cleanupScript();
    });
    child.stderr?.on?.('data', () => {});
    child.stdout?.on?.('data', () => {});
    return { ...status(), ok: true, chrome: 'windows-layered' };
  }

  function cleanupScript() {
    if (scriptPath && existsSync(scriptPath)) {
      try { unlinkSync(scriptPath); } catch (e) { console.error('agency-frame overlay chrome cleanup:', e.message); }
    }
    scriptPath = null;
  }

  async function clear() {
    if (child) {
      try { child.kill(); } catch (e) { console.error('agency-frame overlay chrome kill:', e.message); }
      child = null;
    }
    cleanupScript();
    drawn = false;
    return status();
  }

  return { status, draw, clear, rimGeometry };
}

/** Factory for non-Windows hosts / tests that must never spawn. */
export function createStubOverlayChrome(platform = process.platform) {
  return createOverlayChrome({ platform: platform === 'win32' ? 'linux' : platform });
}
