'use strict';
/*
 * Zero-dependency Desktop Automation (Mouse, Keyboard, Screenshot, Windows)
 * for Windows (PowerShell + Win32 user32.dll / System.Drawing) and macOS (screencapture + osascript/JXA).
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const DESKTOP_TOOL_DEFS = [
  {
    name: 'desktop_screenshot',
    description: 'Take a screenshot of the desktop screen (JPEG). Returns screen pixel dimensions so you can use exact [x, y] coordinates with desktop_mouse.',
    input_schema: {
      type: 'object',
      properties: {
        max_width: { type: 'integer', description: 'Max image width in pixels (default 1280).' },
      },
    },
  },
  {
    name: 'desktop_mouse',
    description: 'Control the real OS desktop mouse cursor: move, click, double_click, right_click, drag, or scroll at screen coordinates [x, y].',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'drag', 'scroll'] },
        x: { type: 'integer', description: 'Target X screen coordinate (in desktop_screenshot pixels).' },
        y: { type: 'integer', description: 'Target Y screen coordinate (in desktop_screenshot pixels).' },
        to_x: { type: 'integer', description: 'Destination X coordinate for drag.' },
        to_y: { type: 'integer', description: 'Destination Y coordinate for drag.' },
        delta: { type: 'integer', description: 'Scroll amount for scroll (positive = up, negative = down, default -3).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_type',
    description: 'Type text into the currently focused desktop application (supports Unicode/Turkish characters).',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type.' },
        press_enter: { type: 'boolean', description: 'Press Enter after typing (default false).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'desktop_key',
    description: 'Press a desktop keyboard key or shortcut combo (e.g. "Enter", "Escape", "Tab", "ctrl+c", "ctrl+v", "alt+tab", "win+d", "cmd+space").',
    input_schema: {
      type: 'object',
      properties: {
        keys: { type: 'string', description: 'Key name or combo like "ctrl+a", "alt+f4", "Enter", "Escape".' },
      },
      required: ['keys'],
    },
  },
  {
    name: 'desktop_windows',
    description: 'List visible desktop application windows ("list"), focus/activate a window by title substring ("focus"), or launch an app/command ("open").',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'focus', 'open'] },
        title: { type: 'string', description: 'Window title substring for focus.' },
        target: { type: 'string', description: 'App name, executable, or path for open (e.g. "notepad", "calc").' },
      },
      required: ['action'],
    },
  },
];

let lastScreen = { screenW: 1920, screenH: 1080, imgW: 1280, imgH: 720 };

function scaleCoord(x, y) {
  const sx = lastScreen.imgW ? lastScreen.screenW / lastScreen.imgW : 1;
  const sy = lastScreen.imgH ? lastScreen.screenH / lastScreen.imgH : 1;
  return { x: Math.round(Number(x || 0) * sx), y: Math.round(Number(y || 0) * sy) };
}

function runPS(script, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { timeout, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message || '').trim()));
        else resolve(stdout.trim());
      },
    );
  });
}

function runCmd(bin, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || '').trim()));
      else resolve(stdout.trim());
    });
  });
}

const WIN32_MOUSE = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class OmniMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
}
"@ -ErrorAction SilentlyContinue
`;

const WIN32_WIN = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class OmniWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@ -ErrorAction SilentlyContinue
`;

function runPy(code, args = [], timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile('python', ['-c', code, ...args], { timeout, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || '').trim()));
      else resolve(stdout.trim());
    });
  });
}

async function desktopScreenshot(input = {}) {
  const maxW = Math.min(Math.max(Number(input.max_width) || 1280, 320), 2560);
  const tmpFile = path.join(os.tmpdir(), `omni-desk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);
  try {
    if (IS_WIN) {
      const py = `
import sys
from PIL import ImageGrab
out_path, max_w = sys.argv[1], int(sys.argv[2])
img = ImageGrab.grab(all_screens=False)
sw, sh = img.size
tw = min(sw, max_w)
th = round(sh * (tw / sw))
if tw != sw:
    img = img.resize((tw, th))
img.convert("RGB").save(out_path, "JPEG", quality=75)
print(f"{sw},{sh},{tw},{th}")
`;
      const dims = (await runPy(py, [tmpFile, String(maxW)])).split(',').map(Number);
      const data = fs.readFileSync(tmpFile).toString('base64');
      lastScreen = { screenW: dims[0] || 1920, screenH: dims[1] || 1080, imgW: dims[2] || maxW, imgH: dims[3] || 720 };
      return {
        content: [
          { type: 'image', mediaType: 'image/jpeg', data },
          { type: 'text', text: `Desktop screenshot ${lastScreen.imgW}x${lastScreen.imgH}px (native screen ${lastScreen.screenW}x${lastScreen.screenH}). Use these pixel coordinates with desktop_mouse.` },
        ],
      };
    }
    if (IS_MAC) {
      await runCmd('screencapture', ['-x', '-t', 'jpg', tmpFile]);
      await runCmd('sips', ['-Z', String(maxW), tmpFile]).catch(() => {});
      const info = await runCmd('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', tmpFile]);
      const imgW = Number((info.match(/pixelWidth:\s*(\d+)/) || [])[1]) || maxW;
      const imgH = Number((info.match(/pixelHeight:\s*(\d+)/) || [])[1]) || 720;
      const scOut = await runCmd('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop']).catch(() => '');
      const b = scOut.split(',').map((n) => Number(n.trim()));
      lastScreen = { screenW: b[2] || imgW, screenH: b[3] || imgH, imgW, imgH };
      const data = fs.readFileSync(tmpFile).toString('base64');
      return {
        content: [
          { type: 'image', mediaType: 'image/jpeg', data },
          { type: 'text', text: `Desktop screenshot ${imgW}x${imgH}px (native screen ${lastScreen.screenW}x${lastScreen.screenH}). Use these pixel coordinates with desktop_mouse.` },
        ],
      };
    }
    throw new Error(`Desktop screenshot is not supported on ${process.platform}.`);
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {}
  }
}

async function desktopMouse(input = {}) {
  const act = input.action;
  const p = scaleCoord(input.x, input.y);
  if (IS_WIN) {
    const to = act === 'drag' ? scaleCoord(input.to_x, input.to_y) : p;
    const py = `
import sys, time, ctypes
u = ctypes.windll.user32
u.SetProcessDPIAware()
act, x, y, tx, ty, delta = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6])
u.SetCursorPos(x, y)
time.sleep(0.03)
if act == 'click':
    u.mouse_event(0x02, 0, 0, 0, 0); time.sleep(0.035); u.mouse_event(0x04, 0, 0, 0, 0)
elif act == 'double_click':
    u.mouse_event(0x02, 0, 0, 0, 0); u.mouse_event(0x04, 0, 0, 0, 0); time.sleep(0.06); u.mouse_event(0x02, 0, 0, 0, 0); u.mouse_event(0x04, 0, 0, 0, 0)
elif act == 'right_click':
    u.mouse_event(0x08, 0, 0, 0, 0); time.sleep(0.035); u.mouse_event(0x10, 0, 0, 0, 0)
elif act == 'drag':
    u.mouse_event(0x02, 0, 0, 0, 0)
    for i in range(1, 13):
        u.SetCursorPos(int(x + (tx - x) * i / 12), int(y + (ty - y) * i / 12))
        time.sleep(0.018)
    u.mouse_event(0x04, 0, 0, 0, 0)
elif act == 'scroll':
    u.mouse_event(0x0800, 0, 0, delta * 120, 0)
`;
    await runPy(py, [act, String(p.x), String(p.y), String(to.x), String(to.y), String(Math.round(Number(input.delta) || -3))]);
    return { content: [{ type: 'text', text: `Desktop mouse ${act} at (${input.x ?? 0}, ${input.y ?? 0}).` }] };
  }
  if (IS_MAC) {
    const jxa = `
ObjC.import('CoreGraphics');
function post(type, x, y, btn) {
  var pt = $.CGPointMake(x, y);
  var ev = $.CGEventCreateMouseEvent(null, type, pt, btn);
  $.CGEventPost($.kCGHIDEventTap, ev);
}
`;
    let code = jxa;
    if (act === 'move') code += `post($.kCGEventMouseMoved, ${p.x}, ${p.y}, $.kCGMouseButtonLeft);`;
    else if (act === 'click') code += `post($.kCGEventMouseMoved, ${p.x}, ${p.y}, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseDown, ${p.x}, ${p.y}, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseUp, ${p.x}, ${p.y}, $.kCGMouseButtonLeft);`;
    else if (act === 'double_click') code += `post($.kCGEventLeftMouseDown, ${p.x}, ${p.y}, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseUp, ${p.x}, ${p.y}, $.kCGMouseButtonLeft); delay(0.06); post($.kCGEventLeftMouseDown, ${p.x}, ${p.y}, $.kCGMouseButtonLeft); post($.kCGEventLeftMouseUp, ${p.x}, ${p.y}, $.kCGMouseButtonLeft);`;
    else if (act === 'right_click') code += `post($.kCGEventRightMouseDown, ${p.x}, ${p.y}, $.kCGMouseButtonRight); post($.kCGEventRightMouseUp, ${p.x}, ${p.y}, $.kCGMouseButtonRight);`;
    else if (act === 'drag') {
      const to = scaleCoord(input.to_x, input.to_y);
      code += `post($.kCGEventLeftMouseDown, ${p.x}, ${p.y}, $.kCGMouseButtonLeft); delay(0.05); post($.kCGEventLeftMouseDragged, ${to.x}, ${to.y}, $.kCGMouseButtonLeft); delay(0.05); post($.kCGEventLeftMouseUp, ${to.x}, ${to.y}, $.kCGMouseButtonLeft);`;
    } else if (act === 'scroll') {
      const d = Math.round(Number(input.delta) || -3);
      code += `var ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, ${d}); $.CGEventPost($.kCGHIDEventTap, ev);`;
    }
    await runCmd('osascript', ['-l', 'JavaScript', '-e', code]);
    return { content: [{ type: 'text', text: `Desktop mouse ${act} at (${input.x ?? 0}, ${input.y ?? 0}).` }] };
  }
  throw new Error(`Desktop mouse is not supported on ${process.platform}.`);
}

async function desktopType(input = {}) {
  const txt = String(input.text || '');
  if (IS_WIN) {
    const b64 = Buffer.from(txt, 'utf8').toString('base64');
    const ps = `
Add-Type -AssemblyName System.Windows.Forms
$txt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
$prev = $null
try { $prev = [System.Windows.Forms.Clipboard]::GetText() } catch {}
[System.Windows.Forms.Clipboard]::SetText($txt)
Start-Sleep -Milliseconds 40
[System.Windows.Forms.SendKeys]::SendWait('^v')
${input.press_enter ? "Start-Sleep -Milliseconds 40\n[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')" : ''}
Start-Sleep -Milliseconds 60
if ($prev) { try { [System.Windows.Forms.Clipboard]::SetText($prev) } catch {} }
`;
    await runPS(ps);
    return { content: [{ type: 'text', text: `Typed ${txt.length} character(s) on desktop${input.press_enter ? ' + Enter' : ''}.` }] };
  }
  if (IS_MAC) {
    const escaped = txt.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await runCmd('osascript', ['-e', `tell application "System Events" to keystroke "${escaped}"${input.press_enter ? '\ntell application "System Events" to key code 36' : ''}`]);
    return { content: [{ type: 'text', text: `Typed ${txt.length} character(s) on desktop${input.press_enter ? ' + Enter' : ''}.` }] };
  }
  throw new Error(`Desktop type is not supported on ${process.platform}.`);
}

const WIN_SENDKEYS = {
  enter: '{ENTER}', return: '{ENTER}', esc: '{ESC}', escape: '{ESC}', tab: '{TAB}',
  backspace: '{BACKSPACE}', delete: '{DELETE}', del: '{DELETE}', space: ' ',
  up: '{UP}', arrowup: '{UP}', down: '{DOWN}', arrowdown: '{DOWN}',
  left: '{LEFT}', arrowleft: '{LEFT}', right: '{RIGHT}', arrowright: '{RIGHT}',
  home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}',
};
for (let i = 1; i <= 12; i++) WIN_SENDKEYS['f' + i] = `{F${i}}`;

async function desktopKey(input = {}) {
  const raw = String(input.keys || '').trim();
  if (!raw) throw new Error('keys is required.');
  if (IS_WIN) {
    const parts = raw.toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
    const key = parts.pop();
    let prefix = '';
    for (const m of parts) {
      if (m === 'ctrl' || m === 'control' || m === 'cmd' || m === 'meta' || m === 'win') prefix += '^';
      else if (m === 'alt') prefix += '%';
      else if (m === 'shift') prefix += '+';
    }
    const mapped = WIN_SENDKEYS[key] || (key.length === 1 ? key : `{${key.toUpperCase()}}`);
    const seq = prefix + mapped;
    await runPS(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${seq.replace(/'/g, "''")}')`);
    return { content: [{ type: 'text', text: `Pressed desktop key: ${raw}.` }] };
  }
  if (IS_MAC) {
    const parts = raw.toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
    const key = parts.pop();
    const mods = parts
      .map((m) => (m === 'cmd' || m === 'meta' ? 'command down' : m === 'ctrl' || m === 'control' ? 'control down' : m === 'alt' ? 'option down' : m === 'shift' ? 'shift down' : ''))
      .filter(Boolean);
    const using = mods.length ? ` using {${mods.join(', ')}}` : '';
    const codes = { enter: 36, return: 36, escape: 53, esc: 53, tab: 48, space: 49, backspace: 51, delete: 117, up: 126, down: 125, left: 123, right: 124 };
    const expr = codes[key] !== undefined ? `key code ${codes[key]}${using}` : `keystroke "${key.replace(/"/g, '\\"')}"${using}`;
    await runCmd('osascript', ['-e', `tell application "System Events" to ${expr}`]);
    return { content: [{ type: 'text', text: `Pressed desktop key: ${raw}.` }] };
  }
  throw new Error(`Desktop key is not supported on ${process.platform}.`);
}

async function desktopWindows(input = {}) {
  const act = input.action;
  if (IS_WIN) {
    if (act === 'list') {
      const out = await runPS(`Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowHandle -ne 0 } | Select-Object -First 30 | ForEach-Object { "[$($_.Id)] $($_.ProcessName) — $($_.MainWindowTitle)" }`);
      return { content: [{ type: 'text', text: out || 'No visible desktop windows.' }] };
    }
    if (act === 'focus') {
      const q = String(input.title || '').replace(/'/g, "''");
      if (!q) throw new Error('title is required for focus.');
      const out = await runPS(`
${WIN32_WIN}
$p = Get-Process | Where-Object { $_.MainWindowTitle -like '*${q}*' } | Select-Object -First 1
if (-not $p) { Write-Error "Window not found matching '${q}'"; exit 1 }
[OmniWin]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
[OmniWin]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
Write-Output "$($p.ProcessName) — $($p.MainWindowTitle)"
`);
      return { content: [{ type: 'text', text: `Focused desktop window: ${out}` }] };
    }
    if (act === 'open') {
      const target = String(input.target || '').replace(/'/g, "''");
      if (!target) throw new Error('target is required for open.');
      await runPS(`Start-Process -FilePath '${target}'`);
      return { content: [{ type: 'text', text: `Launched: ${input.target}` }] };
    }
  }
  if (IS_MAC) {
    if (act === 'list') {
      const out = await runCmd('osascript', ['-e', 'tell application "System Events" to get name of every process whose visible is true']);
      return { content: [{ type: 'text', text: out || 'No visible desktop apps.' }] };
    }
    if (act === 'focus') {
      if (!input.title) throw new Error('title is required.');
      await runCmd('osascript', ['-e', `tell application "${String(input.title).replace(/"/g, '\\"')}" to activate`]);
      return { content: [{ type: 'text', text: `Focused desktop app: ${input.title}` }] };
    }
    if (act === 'open') {
      if (!input.target) throw new Error('target is required.');
      await runCmd('open', ['-a', String(input.target)]);
      return { content: [{ type: 'text', text: `Launched: ${input.target}` }] };
    }
  }
  if (!IS_WIN && !IS_MAC) throw new Error(`Desktop windows is not supported on ${process.platform}.`);
  throw new Error(`Unknown desktop_windows action "${act}".`);
}

async function executeDesktopTool(name, input = {}) {
  try {
    if (name === 'desktop_screenshot') return await desktopScreenshot(input);
    if (name === 'desktop_mouse') return await desktopMouse(input);
    if (name === 'desktop_type') return await desktopType(input);
    if (name === 'desktop_key') return await desktopKey(input);
    if (name === 'desktop_windows') return await desktopWindows(input);
    return { content: [{ type: 'text', text: `Unknown desktop tool "${name}".` }], isError: true };
  } catch (e) {
    return { content: [{ type: 'text', text: `${name} failed: ${e.message}` }], isError: true };
  }
}

module.exports = { DESKTOP_TOOL_DEFS, executeDesktopTool };
