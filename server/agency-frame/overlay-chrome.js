/**
 * Agency Frame P1 — OS hollow-rim chrome.
 *
 * Windows-first: draws a double-border rim at the frame AABB via a thin
 * PowerShell Win32 layered window. Interior is a transparent hole (Region Diff)
 * so only the rim is visible — not a filled translucent rectangle.
 * Non-Windows: honest no-op stub.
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
  const { outer, inner } = geom;
  // Hollow rim: CreateRectRgn(outer) − CreateRectRgn(inner) via CombineRgn(RGN_DIFF).
  // Click-through via WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_TOPMOST.
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AgencyFrameRim {
  public const int WS_EX_LAYERED = 0x80000;
  public const int WS_EX_TRANSPARENT = 0x20;
  public const int WS_EX_TOOLWINDOW = 0x80;
  public const int WS_EX_TOPMOST = 0x8;
  public const int WS_POPUP = unchecked((int)0x80000000);
  public const int SWP_SHOWWINDOW = 0x40;
  public const uint LWA_ALPHA = 0x2;
  public const int RGN_DIFF = 4;
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr CreateWindowExW(
    int dwExStyle, string lpClassName, string lpWindowName, int dwStyle,
    int x, int y, int nWidth, int nHeight, IntPtr hWndParent, IntPtr hMenu, IntPtr hInstance, IntPtr lpParam);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool DestroyWindow(IntPtr hWnd);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(
    IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
  [DllImport("user32.dll", SetLastError=true)] public static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);
  [DllImport("gdi32.dll", SetLastError=true)] public static extern IntPtr CreateRectRgn(int x1, int y1, int x2, int y2);
  [DllImport("gdi32.dll", SetLastError=true)] public static extern int CombineRgn(IntPtr hrgnDest, IntPtr hrgnSrc1, IntPtr hrgnSrc2, int fnCombineMode);
  [DllImport("gdi32.dll", SetLastError=true)] public static extern bool DeleteObject(IntPtr hObject);
  [DllImport("user32.dll")] public static extern bool GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
  [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG lpMsg);
  [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG lpMsg);
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int pt_x; public int pt_y; }
}
"@
$outerX = ${outer.x}; $outerY = ${outer.y}; $outerW = ${outer.width}; $outerH = ${outer.height}
$innerX = ${inner.x}; $innerY = ${inner.y}; $innerW = ${inner.width}; $innerH = ${inner.height}
$ex = [AgencyFrameRim]::WS_EX_LAYERED -bor [AgencyFrameRim]::WS_EX_TRANSPARENT -bor [AgencyFrameRim]::WS_EX_TOOLWINDOW -bor [AgencyFrameRim]::WS_EX_TOPMOST
$hwnd = [AgencyFrameRim]::CreateWindowExW($ex, 'STATIC', 'AgencyFrameRim', [AgencyFrameRim]::WS_POPUP, $outerX, $outerY, $outerW, $outerH, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
if ($hwnd -eq [IntPtr]::Zero) { throw 'CreateWindowExW failed' }
# Region coords are client-relative: outer origin is (0,0) in the window.
$outerRgn = [AgencyFrameRim]::CreateRectRgn(0, 0, $outerW, $outerH)
$innerRelX = $innerX - $outerX
$innerRelY = $innerY - $outerY
$innerRgn = [AgencyFrameRim]::CreateRectRgn($innerRelX, $innerRelY, ($innerRelX + $innerW), ($innerRelY + $innerH))
$rimRgn = [AgencyFrameRim]::CreateRectRgn(0, 0, 0, 0)
[void][AgencyFrameRim]::CombineRgn($rimRgn, $outerRgn, $innerRgn, [AgencyFrameRim]::RGN_DIFF)
[void][AgencyFrameRim]::SetWindowRgn($hwnd, $rimRgn, $true)
[void][AgencyFrameRim]::DeleteObject($outerRgn)
[void][AgencyFrameRim]::DeleteObject($innerRgn)
# rimRgn is owned by the window after SetWindowRgn
[AgencyFrameRim]::SetLayeredWindowAttributes($hwnd, 0, 220, [AgencyFrameRim]::LWA_ALPHA) | Out-Null
[AgencyFrameRim]::SetWindowPos($hwnd, [IntPtr]::new(-1), $outerX, $outerY, $outerW, $outerH, [AgencyFrameRim]::SWP_SHOWWINDOW) | Out-Null
Write-Output ("READY hwnd=" + $hwnd.ToInt64())
[Console]::Out.Flush()
$msg = New-Object AgencyFrameRim+MSG
while ([AgencyFrameRim]::GetMessage([ref]$msg, [IntPtr]::Zero, 0, 0)) {
  [AgencyFrameRim]::TranslateMessage([ref]$msg) | Out-Null
  [AgencyFrameRim]::DispatchMessage([ref]$msg) | Out-Null
}
[AgencyFrameRim]::DestroyWindow($hwnd) | Out-Null
`;
}

/**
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
  let lastFailure = null;
  let generation = 0;

  function status() {
    return {
      platform,
      drawable: isWin32(platform),
      drawn,
      pid: child?.pid || null,
      geometry: lastGeom,
      lastFailure,
      note: isWin32(platform)
        ? (drawn ? 'Hollow rim window active (Windows layered region chrome)' : 'Windows chrome idle')
        : 'OS overlay chrome is Windows-first; no-op stub on this host (membership/AABB still enforced in-process)',
    };
  }

  function cleanupScript(path) {
    if (path && existsSync(path)) {
      try { unlinkSync(path); } catch (e) { console.error('agency-frame overlay chrome cleanup:', e.message); }
    }
  }

  async function clear() {
    const dying = child;
    const dyingScript = scriptPath;
    const gen = generation;
    child = null;
    scriptPath = null;
    drawn = false;
    if (dying) {
      try { dying.kill(); } catch (e) { console.error('agency-frame overlay chrome kill:', e.message); }
    }
    cleanupScript(dyingScript);
    void gen;
    return status();
  }

  async function draw(aabb) {
    const geom = rimGeometry(aabb);
    lastGeom = geom;
    lastFailure = null;
    if (!geom) {
      await clear();
      return { ...status(), ok: false, reason: 'aabb_empty' };
    }
    if (!isWin32(platform)) {
      drawn = false;
      return { ...status(), ok: true, chrome: 'noop', reason: 'platform_stub' };
    }

    // Detach previous child without letting its exit handler clobber the next generation.
    const prev = child;
    const prevScript = scriptPath;
    const prevGen = generation;
    child = null;
    scriptPath = null;
    if (prev) {
      try { prev.kill(); } catch (e) { console.error('agency-frame overlay chrome kill:', e.message); }
    }
    cleanupScript(prevScript);
    void prevGen;

    generation += 1;
    const myGen = generation;
    const dir = join(dataDir, 'agency-frame');
    mkdirSync(dir, { recursive: true });
    const myScript = join(dir, `rim-${process.pid}-${Date.now()}-${myGen}.ps1`);
    writeFileSync(myScript, powershellRimScript(geom), { mode: 0o600 });
    scriptPath = myScript;

    let launched;
    try {
      launched = spawnImpl('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', myScript], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (e) {
      lastFailure = String(e.message || e).slice(0, 300);
      cleanupScript(myScript);
      if (scriptPath === myScript) scriptPath = null;
      drawn = false;
      console.error('agency-frame overlay chrome spawn:', lastFailure);
      return { ...status(), ok: false, reason: 'spawn_failed', chrome: 'windows-layered' };
    }

    child = launched;
    const owned = launched;
    let ready = false;
    const stderrChunks = [];
    const stdoutChunks = [];

    owned.on('error', (err) => {
      lastFailure = String(err?.message || err).slice(0, 300);
      console.error('agency-frame overlay chrome error:', lastFailure);
      if (child === owned && generation === myGen) {
        child = null;
        drawn = false;
        cleanupScript(myScript);
        if (scriptPath === myScript) scriptPath = null;
      }
    });

    owned.stderr?.on?.('data', (chunk) => {
      if (stderrChunks.length < 8) stderrChunks.push(Buffer.from(chunk).toString('utf8').slice(0, 200));
    });
    owned.stdout?.on?.('data', (chunk) => {
      const text = Buffer.from(chunk).toString('utf8');
      if (stdoutChunks.length < 8) stdoutChunks.push(text.slice(0, 200));
      if (/READY hwnd=/i.test(text)) ready = true;
    });

    owned.once('exit', (code) => {
      if (child === owned && generation === myGen) {
        child = null;
        drawn = false;
        if (!ready || code) {
          lastFailure = `powershell exited code=${code} stderr=${stderrChunks.join('').slice(0, 200)}`;
          console.error('agency-frame overlay chrome exit:', lastFailure);
        }
        cleanupScript(myScript);
        if (scriptPath === myScript) scriptPath = null;
      } else {
        // Stale child — only clean its own script file if still present.
        cleanupScript(myScript);
      }
    });

    // Brief wait for READY so we do not report success on a failed script compile.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 400);
      const onData = (chunk) => {
        if (/READY hwnd=/i.test(Buffer.from(chunk).toString('utf8'))) {
          clearTimeout(timer);
          resolve();
        }
      };
      owned.stdout?.on?.('data', onData);
      owned.once('exit', () => { clearTimeout(timer); resolve(); });
      owned.once('error', () => { clearTimeout(timer); resolve(); });
    });

    if (child !== owned || generation !== myGen) {
      return { ...status(), ok: false, reason: 'superseded' };
    }
    if (!ready) {
      lastFailure = `rim not ready: ${stderrChunks.join('').slice(0, 200) || stdoutChunks.join('').slice(0, 200) || 'no READY'}`;
      try { owned.kill(); } catch (e) { console.error('agency-frame overlay chrome kill:', e.message); }
      child = null;
      drawn = false;
      cleanupScript(myScript);
      if (scriptPath === myScript) scriptPath = null;
      return { ...status(), ok: false, reason: 'rim_not_ready', chrome: 'windows-layered' };
    }

    drawn = true;
    return { ...status(), ok: true, chrome: 'windows-layered' };
  }

  return { status, draw, clear, rimGeometry };
}

export function createStubOverlayChrome(platform = process.platform) {
  return createOverlayChrome({ platform: platform === 'win32' ? 'linux' : platform });
}
