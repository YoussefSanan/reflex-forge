'use strict';
/**
 * desktop.js — real mouse / keyboard / window control (agent v2).
 *
 * Zero npm dependencies: every platform is driven through tools
 * that ship with the OS or are one install away, always via
 * execFile argv arrays (never a shell), so model-supplied text
 * cannot become shell syntax:
 *
 *   Linux X11     xdotool (+ wmctrl for windows when present)
 *   Linux Wayland ydotool (mouse/keyboard only — Wayland gives
 *                 no global window list/move to any client;
 *                 those actions fail with an honest message)
 *   Windows       PowerShell + user32 P/Invoke (SetCursorPos,
 *                 mouse_event, keybd_event, EnumWindows,
 *                 SetForegroundWindow, MoveWindow, WM_CLOSE)
 *   macOS         cliclick when present, else osascript
 *                 (System Events + JXA CGEvents); windows via
 *                 System Events. Needs Accessibility permission
 *                 for the terminal running Reflex Code.
 *
 * Safety is NOT here — it is in the Executor gate: every input
 * action is tier "critical" (asks every time, --yes never
 * covers it), the kill switch blocks all of it, and every
 * attempt is audit-logged with typed text redacted. This module
 * adds: coordinate/argument validation, and refusal to type
 * into password/payment contexts when detectable (field hint,
 * active-window title, or secret-looking text itself).
 *
 * REFLEX_DESKTOP_SIMULATE=1 swaps in a clearly-labelled fake
 * backend (CI / dry runs): actions mutate in-memory state and
 * results carry {simulated:true}. It never activates silently.
 */
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const policy = require('./policy');

const DESKTOP_ACTIONS = [
  'desktop.status', 'desktop.screen.info', 'desktop.mouse.position',
  'desktop.mouse.move', 'desktop.mouse.click', 'desktop.mouse.drag',
  'desktop.mouse.scroll', 'desktop.key.type', 'desktop.key.press',
  'desktop.window.list', 'desktop.window.focus', 'desktop.window.move',
  'desktop.window.resize', 'desktop.window.close',
  'desktop.app.launch', 'desktop.app.focus',
];
const isDesktopAction = (a) => DESKTOP_ACTIONS.includes(a);

const MAX_COORD = 16383;
const BUTTONS = { left: 1, middle: 2, right: 3 };

function scrubEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL)/i.test(k)) continue;
    env[k] = v;
  }
  return Object.assign(env, extra || {});
}

function intIn(value, name, min, max) {
  if (typeof value !== 'number') {
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max + ' (got ' + JSON.stringify(value) + ')');
  }
  const n = value;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max + ' (got ' + JSON.stringify(value) + ')');
  }
  return n;
}
const coord = (v, name) => intIn(v, name, 0, MAX_COORD);

const KEY_ALIASES = {
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift',
  cmd: 'cmd', command: 'cmd', meta: 'cmd', super: 'cmd', win: 'cmd',
  enter: 'enter', return: 'enter', esc: 'esc', escape: 'esc', tab: 'tab',
  space: 'space', backspace: 'backspace', delete: 'delete', del: 'delete',
  insert: 'insert', home: 'home', end: 'end', pageup: 'pageup', pagedown: 'pagedown',
  up: 'up', down: 'down', left: 'left', right: 'right',
  capslock: 'capslock', printscreen: 'printscreen',
};
function normalizeKeys(input) {
  const parts = Array.isArray(input) ? input : String(input || '').split('+');
  const keys = parts.map((p) => String(p).trim().toLowerCase()).filter(Boolean)
    .map((p) => KEY_ALIASES[p] || p);
  if (!keys.length || keys.length > 5) throw new Error('keys must name 1-5 keys, e.g. "ctrl+shift+t"');
  for (const k of keys) {
    if (!/^(f([1-9]|1[0-2])|[a-z0-9]|ctrl|alt|shift|cmd|enter|esc|tab|space|backspace|delete|insert|home|end|pageup|pagedown|up|down|left|right|capslock|printscreen)$/.test(k)) {
      throw new Error('unsupported key name: ' + k);
    }
  }
  return keys;
}

/** Validate + normalize args for a desktop action. Throws with a
 * user-readable message; the Executor turns that into a blocked,
 * audit-logged result BEFORE asking for approval. */
const DESKTOP_ARG_KEYS = {
  'desktop.status': [], 'desktop.screen.info': [],
  'desktop.mouse.position': [], 'desktop.window.list': [],
  'desktop.mouse.move': ['x', 'y'],
  'desktop.mouse.click': ['x', 'y', 'button', 'clicks', 'text', 'label'],
  'desktop.mouse.drag': ['fromX', 'fromY', 'toX', 'toY', 'button'],
  'desktop.mouse.scroll': ['x', 'y', 'dx', 'dy'],
  'desktop.key.type': ['text', 'value', 'field'],
  'desktop.key.press': ['keys'],
  'desktop.window.focus': ['id', 'title'], 'desktop.window.close': ['id', 'title'],
  'desktop.window.move': ['id', 'title', 'x', 'y'],
  'desktop.window.resize': ['id', 'title', 'width', 'height'],
  'desktop.app.launch': ['app', 'args'], 'desktop.app.focus': ['app'],
};
function validateDesktopAction(action, args) {
  if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) {
    throw new Error(action + ' needs an arguments object');
  }
  const raw = args || {};
  const allowed = DESKTOP_ARG_KEYS[action];
  args = {};
  if (allowed) {
    for (const k of allowed) if (raw[k] !== undefined) args[k] = raw[k];
    if (raw.idempotencyKey !== undefined) args.idempotencyKey = String(raw.idempotencyKey).slice(0, 200);
  } else {
    args = Object.assign({}, raw);
  }
  switch (action) {
    case 'desktop.status': case 'desktop.screen.info':
    case 'desktop.mouse.position': case 'desktop.window.list':
      return args;
    case 'desktop.mouse.move':
      args.x = coord(args.x, 'x'); args.y = coord(args.y, 'y'); return args;
    case 'desktop.mouse.click': {
      if (args.x !== undefined) args.x = coord(args.x, 'x');
      if (args.y !== undefined) args.y = coord(args.y, 'y');
      if ((args.x === undefined) !== (args.y === undefined)) throw new Error('click needs both x and y, or neither (click in place)');
      args.button = String(args.button || 'left').toLowerCase();
      if (!BUTTONS[args.button]) throw new Error('button must be left, middle or right');
      args.clicks = args.clicks === undefined ? 1 : intIn(args.clicks, 'clicks', 1, 3);
      return args;
    }
    case 'desktop.mouse.drag':
      args.fromX = coord(args.fromX, 'fromX'); args.fromY = coord(args.fromY, 'fromY');
      args.toX = coord(args.toX, 'toX'); args.toY = coord(args.toY, 'toY');
      args.button = String(args.button || 'left').toLowerCase();
      if (!BUTTONS[args.button]) throw new Error('button must be left, middle or right');
      return args;
    case 'desktop.mouse.scroll': {
      if (args.x !== undefined) args.x = coord(args.x, 'x');
      if (args.y !== undefined) args.y = coord(args.y, 'y');
      args.dx = args.dx === undefined ? 0 : intIn(args.dx, 'dx', -100, 100);
      args.dy = args.dy === undefined ? 0 : intIn(args.dy, 'dy', -100, 100);
      if (!args.dx && !args.dy) throw new Error('scroll needs a non-zero dx or dy (positive dy scrolls down)');
      return args;
    }
    case 'desktop.key.type': {
      const rawText = args.text !== undefined ? args.text : args.value;
      if (typeof rawText !== 'string') throw new Error('desktop.key.type needs text as a string');
      args.text = rawText;
      delete args.value;
      if (!args.text) throw new Error('desktop.key.type needs non-empty text');
      if (args.text.length > 10000) throw new Error('text is too long to type (max 10000 chars)');
      if (args.text.includes('\0')) throw new Error('text contains a NUL byte');
      return args;
    }
    case 'desktop.key.press':
      args.keys = normalizeKeys(args.keys); return args;
    case 'desktop.window.focus': case 'desktop.window.close':
      if (args.id === undefined && !args.title) throw new Error(action + ' needs a window id (from desktop.window.list) or a title substring');
      if (args.id !== undefined) args.id = String(args.id);
      if (args.title !== undefined) args.title = String(args.title).slice(0, 200);
      return args;
    case 'desktop.window.move':
      validateDesktopAction('desktop.window.focus', args);
      args.x = coord(args.x, 'x'); args.y = coord(args.y, 'y'); return args;
    case 'desktop.window.resize':
      validateDesktopAction('desktop.window.focus', args);
      args.width = intIn(args.width, 'width', 50, MAX_COORD);
      args.height = intIn(args.height, 'height', 50, MAX_COORD); return args;
    case 'desktop.app.launch': {
      args.app = String(args.app || '');
      if (!/^[\w .@+\-()/\\:]+$/.test(args.app)) throw new Error('app name contains characters that are not allowed');
      args.args = (args.args || []).map(String);
      if (args.args.length > 20 || args.args.some((a) => a.length > 500 || a.includes('\0'))) {
        throw new Error('app args: max 20 entries of 500 chars');
      }
      return args;
    }
    case 'desktop.app.focus':
      args.app = String(args.app || '');
      if (!/^[\w .@+\-()]+$/.test(args.app)) throw new Error('app name contains characters that are not allowed');
      return args;
    default:
      throw new Error('unknown desktop action: ' + action);
  }
}

/* ---------------- per-platform command construction ----------------
 * Pure functions: (action, normalized args, caps) -> [{cmd,args,env,detach}]
 * caps: {linux:'xdotool'|'ydotool', wmctrl:bool, cliclick:bool}
 * Window actions arrive with args.id already resolved when the
 * platform needs an id (Linux/Windows); macOS uses title+app. */

const XDOTOOL_KEY = Object.assign({ f1:'F1',f2:'F2',f3:'F3',f4:'F4',f5:'F5',f6:'F6',f7:'F7',f8:'F8',f9:'F9',f10:'F10',f11:'F11',f12:'F12' }, { ctrl: 'ctrl', alt: 'alt', shift: 'shift', cmd: 'super', enter: 'Return', esc: 'Escape', tab: 'Tab', space: 'space', backspace: 'BackSpace', delete: 'Delete', insert: 'Insert', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', up: 'Up', down: 'Down', left: 'Left', right: 'Right', capslock: 'Caps_Lock', printscreen: 'Print' });
const YDOTOOL_KEY = { esc: 1, backspace: 14, tab: 15, enter: 28, ctrl: 29, shift: 42, space: 57, capslock: 58, alt: 56, up: 103, left: 105, right: 106, down: 108, home: 102, end: 107, pageup: 104, pagedown: 109, delete: 111, insert: 110, cmd: 125 };
function ydotoolKeyCode(k) {
  if (YDOTOOL_KEY[k]) return YDOTOOL_KEY[k];
  if (/^[a-z]$/.test(k)) return 'qwertyuiopasdfghjklzxcvbnm'.indexOf(k) >= 0
    ? [16,17,18,19,20,21,22,23,24,25,30,31,32,33,34,35,36,37,38,44,45,46,47,48,49,50]['qwertyuiopasdfghjklzxcvbnm'.indexOf(k)] : null;
  if (/^[1-9]$/.test(k)) return Number(k) + 1;
  if (k === '0') return 11;
  if (/^f\d+$/.test(k)) return 58 + Number(k.slice(1));
  return null;
}
const dragSteps = (a, n) => Array.from({ length: n }, (_, i) => [
  Math.round(a.fromX + (a.toX - a.fromX) * (i + 1) / n),
  Math.round(a.fromY + (a.toY - a.fromY) * (i + 1) / n)]);

function linuxCommands(action, a, caps) {
  const X = (args) => ({ cmd: 'xdotool', args });
  const Y = (args) => ({ cmd: 'ydotool', args });
  if (caps.linux === 'ydotool') {
    switch (action) {
      case 'desktop.mouse.move': return [Y(['mousemove', '--absolute', '-x', String(a.x), '-y', String(a.y)])];
      case 'desktop.mouse.click': {
        const code = '0xC' + { left: 0, right: 1, middle: 2 }[a.button]; // ydotool order differs from X11
        const cmds = a.x !== undefined ? [Y(['mousemove', '--absolute', '-x', String(a.x), '-y', String(a.y)])] : [];
        cmds.push(Y(['click', '--repeat', String(a.clicks), code])); return cmds;
      }
      case 'desktop.mouse.drag': {
        const ydBtn = { left: 0, right: 1, middle: 2 }[a.button];
        const down = '0x4' + ydBtn, up = '0x8' + ydBtn;
        return [Y(['mousemove', '--absolute', '-x', String(a.fromX), '-y', String(a.fromY)]), Y(['click', down]),
          ...dragSteps(a, 10).map(([x, y]) => Y(['mousemove', '--absolute', '-x', String(x), '-y', String(y)])),
          Y(['click', up])];
      }
      case 'desktop.key.type': return [Y(['type', '--key-delay', '12', '--', a.text])];
      case 'desktop.key.press': {
        const codes = a.keys.map(ydotoolKeyCode);
        if (codes.some((c) => !c)) throw new Error('ydotool backend has no evdev code for: ' + a.keys[codes.findIndex((c) => !c)]);
        return [Y(['key', ...codes.map((c) => c + ':1'), ...codes.slice().reverse().map((c) => c + ':0')])];
      }
      case 'desktop.app.launch': return [{ cmd: a.app, args: a.args, detach: true }];
      default:
        throw new Error(action + ' is not available on Wayland: ydotool covers mouse/keyboard only, and Wayland exposes no global window list/move/focus to clients. Use an X11 session for window control.');
    }
  }
  // X11 / xdotool (+ wmctrl for windows when present)
  const W = (args) => ({ cmd: 'wmctrl', args });
  switch (action) {
    case 'desktop.mouse.position': return [X(['getmouselocation', '--shell'])];
    case 'desktop.screen.info': return [X(['getdisplaygeometry'])];
    case 'desktop.mouse.move': return [X(['mousemove', '--sync', String(a.x), String(a.y)])];
    case 'desktop.mouse.click': {
      const cmds = a.x !== undefined ? [X(['mousemove', '--sync', String(a.x), String(a.y)])] : [];
      cmds.push(X(['click', '--repeat', String(a.clicks), '--delay', '90', String(BUTTONS[a.button])]));
      return cmds;
    }
    case 'desktop.mouse.drag':
      return [X(['mousemove', '--sync', String(a.fromX), String(a.fromY)]),
        X(['mousedown', String(BUTTONS[a.button])]),
        ...dragSteps(a, 12).map(([x, y]) => X(['mousemove', '--sync', String(x), String(y)])),
        X(['mouseup', String(BUTTONS[a.button])])];
    case 'desktop.mouse.scroll': {
      const cmds = a.x !== undefined ? [X(['mousemove', '--sync', String(a.x), String(a.y)])] : [];
      if (a.dy) cmds.push(X(['click', '--repeat', String(Math.abs(a.dy)), '--delay', '30', a.dy > 0 ? '5' : '4']));
      if (a.dx) cmds.push(X(['click', '--repeat', String(Math.abs(a.dx)), '--delay', '30', a.dx > 0 ? '7' : '6']));
      return cmds;
    }
    case 'desktop.key.type': return [X(['type', '--delay', '12', '--', a.text])];
    case 'desktop.key.press':
      return [X(['key', '--clearmodifiers', a.keys.map((k) => XDOTOOL_KEY[k] || k).join('+')])];
    case 'desktop.window.list':
      return caps.wmctrl ? [W(['-lG'])] : [X(['search', '--onlyvisible', '--name', '.'])];
    case 'desktop.window.focus':
      return caps.wmctrl ? [W(['-i', '-a', String(a.id)])] : [X(['windowactivate', '--sync', String(a.id)])];
    case 'desktop.window.move':
      return caps.wmctrl ? [W(['-i', '-r', String(a.id), '-e', '0,' + a.x + ',' + a.y + ',-1,-1'])]
        : [X(['windowmove', String(a.id), String(a.x), String(a.y)])];
    case 'desktop.window.resize':
      return caps.wmctrl ? [W(['-i', '-r', String(a.id), '-e', '0,-1,-1,' + a.width + ',' + a.height])]
        : [X(['windowsize', String(a.id), String(a.width), String(a.height)])];
    case 'desktop.window.close':
      return caps.wmctrl ? [W(['-i', '-c', String(a.id)])] : [X(['windowclose', String(a.id)])];
    case 'desktop.app.launch': return [{ cmd: a.app, args: a.args, detach: true }];
    case 'desktop.app.focus':
      return caps.wmctrl ? [W(['-a', a.app])] : [X(['search', '--name', a.app, 'windowactivate'])];
    default: throw new Error('unsupported on Linux: ' + action);
  }
}

/* Windows: one PowerShell process per action. Numbers are
 * validated integers before interpolation; free text (typed
 * text, titles) travels in environment variables, never inside
 * the script, so quoting/injection is impossible. */
const PS_USER32 = [
  "$ErrorActionPreference='Stop'",
  'Add-Type -Namespace Reflex -Name U32 -MemberDefinition @"',
  '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);',
  '[DllImport("user32.dll")] public static extern void mouse_event(uint f,int dx,int dy,int d,System.IntPtr e);',
  '[DllImport("user32.dll")] public static extern void keybd_event(byte vk,byte scan,uint f,System.IntPtr e);',
  '[DllImport("user32.dll")] public static extern bool GetCursorPos(out System.Drawing.Point p);',
  '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();',
  '[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h,System.Text.StringBuilder s,int n);',
  '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);',
  '[DllImport("user32.dll")] public static extern bool MoveWindow(System.IntPtr h,int x,int y,int w,int ht,bool repaint);',
  '[DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr h,out RECT r);',
  '[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h,uint m,System.IntPtr w,System.IntPtr l);',
  '[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);',
  'public delegate bool EnumProc(System.IntPtr h,System.IntPtr l);',
  '[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb,System.IntPtr l);',
  'public struct RECT{public int L,T,R,B;}',
  '"@ -ReferencedAssemblies System.Drawing',
].join('\n');
const PS = (script, env) => ({ cmd: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', script], env: env || {} });
const WIN_VK = { ctrl: 0x11, alt: 0x12, shift: 0x10, cmd: 0x5B, enter: 0x0D, esc: 0x1B, tab: 0x09, space: 0x20, backspace: 0x08, delete: 0x2E, insert: 0x2D, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, up: 0x26, down: 0x28, left: 0x25, right: 0x27, capslock: 0x14, printscreen: 0x2C };
function winVk(k) {
  if (WIN_VK[k]) return WIN_VK[k];
  if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
  if (/^f\d+$/.test(k)) return 0x70 + Number(k.slice(1)) - 1;
  throw new Error('no Windows virtual-key code for: ' + k);
}
function windowsCommands(action, a) {
  const down = { left: 0x0002, right: 0x0008, middle: 0x0020 }[a.button || 'left'];
  const up = down << 1;
  const move = (x, y) => '[Reflex.U32]::SetCursorPos(' + x + ',' + y + ')|Out-Null;Start-Sleep -Milliseconds 40;';
  switch (action) {
    case 'desktop.mouse.position':
      return [PS(PS_USER32 + '\n$p=New-Object System.Drawing.Point;[Reflex.U32]::GetCursorPos([ref]$p)|Out-Null;"$($p.X) $($p.Y)"')];
    case 'desktop.screen.info':
      return [PS('Add-Type -AssemblyName System.Windows.Forms;$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;"$($b.Width) $($b.Height)"')];
    case 'desktop.mouse.move': return [PS(PS_USER32 + '\n' + move(a.x, a.y))];
    case 'desktop.mouse.click': {
      let s = PS_USER32 + '\n' + (a.x !== undefined ? move(a.x, a.y) : '');
      for (let i = 0; i < a.clicks; i++) {
        s += '[Reflex.U32]::mouse_event(' + down + ',0,0,0,[IntPtr]::Zero);Start-Sleep -Milliseconds 60;' +
             '[Reflex.U32]::mouse_event(' + up + ',0,0,0,[IntPtr]::Zero);Start-Sleep -Milliseconds 90;';
      }
      return [PS(s)];
    }
    case 'desktop.mouse.drag': {
      let s = PS_USER32 + '\n' + move(a.fromX, a.fromY) +
        '[Reflex.U32]::mouse_event(' + down + ',0,0,0,[IntPtr]::Zero);Start-Sleep -Milliseconds 120;';
      for (const [x, y] of dragSteps(a, 12)) s += move(x, y);
      s += '[Reflex.U32]::mouse_event(' + up + ',0,0,0,[IntPtr]::Zero);';
      return [PS(s)];
    }
    case 'desktop.mouse.scroll': {
      let s = PS_USER32 + '\n' + (a.x !== undefined ? move(a.x, a.y) : '');
      if (a.dy) s += '[Reflex.U32]::mouse_event(0x0800,0,0,' + (-120 * a.dy) + ',[IntPtr]::Zero);';
      if (a.dx) s += '[Reflex.U32]::mouse_event(0x1000,0,0,' + (120 * a.dx) + ',[IntPtr]::Zero);';
      return [PS(s)];
    }
    case 'desktop.key.type':
      // SendKeys escapes: + ^ % ~ ( ) { } [ ] are syntax there.
      return [PS("Add-Type -AssemblyName System.Windows.Forms;" +
        "$t=$env:REFLEX_DESKTOP_TEXT -replace '([+^%~(){}\\[\\]])','{$1}';" +
        '[System.Windows.Forms.SendKeys]::SendWait($t)',
        { REFLEX_DESKTOP_TEXT: a.text })];
    case 'desktop.key.press': {
      const vks = a.keys.map(winVk);
      const s = PS_USER32 + '\n' +
        vks.map((v) => '[Reflex.U32]::keybd_event(' + v + ',0,0,[IntPtr]::Zero);').join('') +
        'Start-Sleep -Milliseconds 60;' +
        vks.slice().reverse().map((v) => '[Reflex.U32]::keybd_event(' + v + ',0,2,[IntPtr]::Zero);').join('');
      return [PS(s)];
    }
    case 'desktop.window.list':
      return [PS(PS_USER32 + '\n' + [
        '$out=@()',
        '[Reflex.U32]::EnumWindows({param($h,$l)',
        ' if([Reflex.U32]::IsWindowVisible($h)){',
        '  $sb=New-Object System.Text.StringBuilder 512',
        '  [Reflex.U32]::GetWindowText($h,$sb,512)|Out-Null',
        '  $t=$sb.ToString()',
        '  if($t){$r=New-Object Reflex.U32+RECT;[Reflex.U32]::GetWindowRect($h,[ref]$r)|Out-Null',
        '   $script:out+=([string][int64]$h)+"`t"+$r.L+"`t"+$r.T+"`t"+($r.R-$r.L)+"`t"+($r.B-$r.T)+"`t"+$t}}',
        ' return $true},[IntPtr]::Zero)|Out-Null',
        '$out -join "`n"',
      ].join('\n'))];
    case 'desktop.window.focus':
      return [PS(PS_USER32 + '\n[Reflex.U32]::SetForegroundWindow([IntPtr]' + intIn(a.id, 'id', 1, Number.MAX_SAFE_INTEGER) + ')|Out-Null')];
    case 'desktop.window.move': case 'desktop.window.resize': {
      const get = '$h=[IntPtr]' + intIn(a.id, 'id', 1, Number.MAX_SAFE_INTEGER) +
        ';$r=New-Object Reflex.U32+RECT;[Reflex.U32]::GetWindowRect($h,[ref]$r)|Out-Null;';
      const mv = action === 'desktop.window.move'
        ? '[Reflex.U32]::MoveWindow($h,' + a.x + ',' + a.y + ',($r.R-$r.L),($r.B-$r.T),$true)|Out-Null'
        : '[Reflex.U32]::MoveWindow($h,$r.L,$r.T,' + a.width + ',' + a.height + ',$true)|Out-Null';
      return [PS(PS_USER32 + '\n' + get + mv)];
    }
    case 'desktop.window.close':
      return [PS(PS_USER32 + '\n[Reflex.U32]::PostMessage([IntPtr]' + intIn(a.id, 'id', 1, Number.MAX_SAFE_INTEGER) + ',0x0010,[IntPtr]::Zero,[IntPtr]::Zero)|Out-Null')];
    case 'desktop.app.launch':
      return [{ cmd: 'cmd', args: ['/c', 'start', '', a.app, ...a.args], detach: true }];
    case 'desktop.app.focus':
      return [PS('$w=New-Object -ComObject WScript.Shell;if(-not $w.AppActivate($env:REFLEX_DESKTOP_TITLE)){throw "no window for app"}',
        { REFLEX_DESKTOP_TITLE: a.app })];
    default: throw new Error('unsupported on Windows: ' + action);
  }
}

/* macOS: cliclick preferred for mouse; osascript otherwise.
 * Free text via environment (system attribute), numbers validated. */
const MAC_KEYCODE = { enter: 36, tab: 48, space: 49, backspace: 51, esc: 53, delete: 117, home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126, capslock: 57 };
const MAC_MOD = { ctrl: 'control down', alt: 'option down', shift: 'shift down', cmd: 'command down' };
function macKeyScript(keys) {
  const mods = keys.filter((k) => MAC_MOD[k]).map((k) => MAC_MOD[k]);
  const main = keys.filter((k) => !MAC_MOD[k]);
  if (main.length !== 1) throw new Error('macOS key press needs exactly one non-modifier key');
  const using = mods.length ? ' using {' + mods.join(', ') + '}' : '';
  const body = MAC_KEYCODE[main[0]] !== undefined
    ? 'key code ' + MAC_KEYCODE[main[0]] + using
    : 'keystroke "' + main[0] + '"' + using;
  return 'tell application "System Events" to ' + body;
}
function jxaMouse(kind, a) {
  // CGEvent via JXA ObjC bridge; coordinates are validated ints.
  const head = "ObjC.import('CoreGraphics');ObjC.import('Foundation');" +
    'function ev(t,x,y,b){var e=$.CGEventCreateMouseEvent(null,t,{x:x,y:y},b);$.CGEventPost(0,e);}' +
    'function sleep(ms){$.NSThread.sleepForTimeInterval(ms/1000);}';
  const btn = { left: 0, right: 1, middle: 2 }[a.button || 'left'];
  const downT = { left: 1, right: 3, middle: 25 }[a.button || 'left'];
  const upT = downT + 1;
  let body = '';
  if (kind === 'move') body = 'ev(5,' + a.x + ',' + a.y + ',0);';
  if (kind === 'click') {
    if (a.x !== undefined) body += 'ev(5,' + a.x + ',' + a.y + ',0);sleep(40);';
    const x = a.x === undefined ? '$.CGEventGetLocation($.CGEventCreate(null)).x' : a.x;
    const y = a.y === undefined ? '$.CGEventGetLocation($.CGEventCreate(null)).y' : a.y;
    for (let i = 0; i < a.clicks; i++) body += 'ev(' + downT + ',' + x + ',' + y + ',' + btn + ');sleep(60);ev(' + upT + ',' + x + ',' + y + ',' + btn + ');sleep(90);';
  }
  if (kind === 'drag') {
    body = 'ev(5,' + a.fromX + ',' + a.fromY + ',0);sleep(40);ev(' + downT + ',' + a.fromX + ',' + a.fromY + ',' + btn + ');sleep(120);' +
      dragSteps(a, 12).map(([x, y]) => 'ev(6,' + x + ',' + y + ',' + btn + ');sleep(30);').join('') +
      'ev(' + upT + ',' + a.toX + ',' + a.toY + ',' + btn + ');';
  }
  if (kind === 'scroll') {
    if (a.x !== undefined) body += 'ev(5,' + a.x + ',' + a.y + ',0);sleep(40);';
    body += 'var e=$.CGEventCreateScrollWheelEvent(null,1,2,' + (-a.dy) + ',' + (-a.dx) + ');$.CGEventPost(0,e);';
  }
  if (kind === 'position') body = 'var p=$.CGEventGetLocation($.CGEventCreate(null));console.log(Math.round(p.x)+" "+Math.round(p.y));';
  return { cmd: 'osascript', args: ['-l', 'JavaScript', '-e', head + body] };
}
function macWindowScript(action, a) {
  // Target: first window whose name contains the title (env), in
  // the named app when given, else the frontmost process.
  const find = [
    'set targetTitle to system attribute "REFLEX_DESKTOP_TITLE"',
    'tell application "System Events"',
    ' set procs to (every process whose visible is true)',
    ' repeat with p in procs',
    '  repeat with w in (every window of p)',
    '   if name of w contains targetTitle then',
  ];
  const tail = ['   end if', '  end repeat', ' end repeat', ' error "window not found: " & targetTitle', 'end tell'];
  let act;
  if (action === 'desktop.window.focus') act = ['set frontmost of p to true', 'perform action "AXRaise" of w', 'return name of w'];
  else if (action === 'desktop.window.move') act = ['set position of w to {' + a.x + ', ' + a.y + '}', 'return name of w'];
  else if (action === 'desktop.window.resize') act = ['set size of w to {' + a.width + ', ' + a.height + '}', 'return name of w'];
  else act = ['click (first button of w whose subrole is "AXCloseButton")', 'return name of w'];
  return { cmd: 'osascript', args: ['-e', [...find, ...act.map((s) => '    ' + s), ...tail].join('\n')],
    env: { REFLEX_DESKTOP_TITLE: a.title || '' } };
}
function macCommands(action, a, caps) {
  const C = (args) => ({ cmd: 'cliclick', args });
  const pt = (x, y) => x + ',' + y;
  switch (action) {
    case 'desktop.mouse.position':
      return caps.cliclick ? [C(['p'])] : [jxaMouse('position', a)];
    case 'desktop.screen.info':
      return [{ cmd: 'osascript', args: ['-l', 'JavaScript', '-e',
        "ObjC.import('AppKit');var f=$.NSScreen.mainScreen.frame;console.log(Math.round(f.size.width)+' '+Math.round(f.size.height));"] }];
    case 'desktop.mouse.move':
      return caps.cliclick ? [C(['m:' + pt(a.x, a.y)])] : [jxaMouse('move', a)];
    case 'desktop.mouse.click': {
      if (!caps.cliclick) return [jxaMouse('click', a)];
      const verb = a.button === 'right' ? 'rc' : a.clicks >= 2 ? 'dc' : 'c';
      if (a.x === undefined) return [C([verb + ':.'])];
      return [C([verb + ':' + pt(a.x, a.y)])];
    }
    case 'desktop.mouse.drag':
      return caps.cliclick
        ? [C(['dd:' + pt(a.fromX, a.fromY), 'dm:' + pt(a.toX, a.toY), 'du:' + pt(a.toX, a.toY)])]
        : [jxaMouse('drag', a)];
    case 'desktop.mouse.scroll': return [jxaMouse('scroll', a)]; // cliclick has no wheel
    case 'desktop.key.type':
      return [{ cmd: 'osascript', args: ['-e',
        'tell application "System Events" to keystroke (system attribute "REFLEX_DESKTOP_TEXT")'],
        env: { REFLEX_DESKTOP_TEXT: a.text } }];
    case 'desktop.key.press':
      return [{ cmd: 'osascript', args: ['-e', macKeyScript(a.keys)] }];
    case 'desktop.window.list':
      return [{ cmd: 'osascript', args: ['-e', [
        'set out to ""',
        'tell application "System Events"',
        ' repeat with p in (every process whose visible is true)',
        '  repeat with w in (every window of p)',
        '   set pos to position of w',
        '   set sz to size of w',
        '   set out to out & (name of p) & tab & (item 1 of pos) & tab & (item 2 of pos) & tab & (item 1 of sz) & tab & (item 2 of sz) & tab & (name of w) & linefeed',
        '  end repeat',
        ' end repeat',
        'end tell',
        'return out',
      ].join('\n')] }];
    case 'desktop.window.focus': case 'desktop.window.move':
    case 'desktop.window.resize': case 'desktop.window.close':
      if (!a.title) throw new Error('macOS window actions target by title substring (ids are not stable there) — pass title from desktop.window.list');
      return [macWindowScript(action, a)];
    case 'desktop.app.launch':
      return [{ cmd: 'open', args: ['-a', a.app, ...(a.args.length ? ['--args', ...a.args] : [])], detach: true }];
    case 'desktop.app.focus':
      return [{ cmd: 'osascript', args: ['-e', 'tell application (system attribute "REFLEX_DESKTOP_TITLE") to activate'],
        env: { REFLEX_DESKTOP_TITLE: a.app } }];
    default: throw new Error('unsupported on macOS: ' + action);
  }
}

function buildCommands(platform, action, args, caps) {
  const a = validateDesktopAction(action, args);
  caps = caps || {};
  if (platform === 'win32') return windowsCommands(action, a);
  if (platform === 'darwin') return macCommands(action, a, caps);
  return linuxCommands(action, a, caps);
}

/* ---------------- output parsing ---------------- */
function parseWindowList(platform, stdout, caps) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (platform === 'linux' && caps && caps.wmctrl) {
    // wmctrl -lG: id desktop x y w h host title...
    return lines.map((l) => {
      const m = l.match(/^(\S+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s+(.*)$/);
      return m ? { id: m[1], x: +m[3], y: +m[4], width: +m[5], height: +m[6], title: m[7] } : null;
    }).filter(Boolean);
  }
  if (platform === 'win32' || platform === 'darwin') {
    // tab-delimited: [app] x y w h title  (win: id x y w h title)
    return lines.map((l) => {
      const p = l.split('\t');
      if (p.length < 6) return null;
      const base = { x: +p[1], y: +p[2], width: +p[3], height: +p[4], title: p.slice(5).join('\t') };
      return platform === 'win32' ? Object.assign({ id: p[0] }, base)
        : Object.assign({ id: p[0] + '::' + base.title, app: p[0] }, base);
    }).filter(Boolean);
  }
  return lines.map((id) => ({ id })); // xdotool ids; titles fetched per id
}

/* ---------------- controller ---------------- */
function whichSync(cmd, env) {
  const dirs = String((env || process.env).PATH || '').split(path.delimiter);
  for (const d of dirs) {
    try { fs.accessSync(path.join(d, cmd), fs.constants.X_OK); return path.join(d, cmd); } catch (_) { /* next */ }
  }
  return null;
}
function defaultRun(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 30000, maxBuffer: 2 * 1024 * 1024, env: scrubEnv(opts && opts.env) },
      (err, stdout, stderr) => resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        out: String(stdout || ''), errOut: String(stderr || ''),
        spawnError: err && err.code === 'ENOENT' ? err : null,
      }));
  });
}

class DesktopController {
  /** opts: {platform, env, run(cmd,args,{env})->Promise, which,
   *         simulate, spawnFn} — run/which injectable for tests. */
  constructor(opts) {
    opts = opts || {};
    this.platform = opts.platform || process.platform;
    this.env = opts.env || process.env;
    this.run = opts.run || defaultRun;
    this.which = opts.which || ((c) => whichSync(c, this.env));
    this.simulate = opts.simulate !== undefined ? !!opts.simulate
      : this.env.REFLEX_DESKTOP_SIMULATE === '1';
    this.spawnFn = opts.spawnFn || spawn;
    this._screen = null;
    this.sim = { x: 0, y: 0, typedChars: 0, clicks: 0, keys: [],
      windows: [{ id: 'sim-1', title: 'Simulated Window', x: 100, y: 100, width: 800, height: 600 }] };
  }

  detect() {
    if (this.simulate) return { platform: this.platform, backend: 'simulated', ok: true,
      note: 'REFLEX_DESKTOP_SIMULATE=1 — no real input is sent' };
    if (this.platform === 'win32') return { platform: 'win32', backend: 'powershell-user32', ok: true,
      note: 'elevated (admin) windows cannot be driven from a non-elevated Reflex Code (Windows UIPI)' };
    if (this.platform === 'darwin') {
      const cliclick = !!this.which('cliclick');
      return { platform: 'darwin', backend: cliclick ? 'cliclick+osascript' : 'osascript', ok: true, cliclick,
        note: 'grant Accessibility permission to your terminal (System Settings > Privacy & Security > Accessibility)' +
          (cliclick ? '' : '; optional: brew install cliclick for smoother mouse control') };
    }
    const wayland = !!this.env.WAYLAND_DISPLAY;
    const x11 = !!this.env.DISPLAY;
    if (x11 && this.which('xdotool')) {
      return { platform: 'linux', backend: 'xdotool', ok: true, display: this.env.DISPLAY,
        wmctrl: !!this.which('wmctrl'),
        note: this.which('wmctrl') ? '' : 'optional: install wmctrl for richer window listing' };
    }
    if (wayland && this.which('ydotool')) {
      return { platform: 'linux', backend: 'ydotool', ok: true, display: this.env.WAYLAND_DISPLAY,
        note: 'Wayland: mouse/keyboard only (needs ydotoold + /dev/uinput access); window list/move/focus unavailable by design' };
    }
    return { platform: 'linux', backend: null, ok: false, display: this.env.DISPLAY || null,
      wayland: this.env.WAYLAND_DISPLAY || null,
      hint: !x11 && !wayland
        ? 'no DISPLAY or WAYLAND_DISPLAY — desktop control needs a graphical session'
        : x11 ? 'install xdotool (e.g. sudo apt install xdotool wmctrl)'
              : 'install ydotool and start ydotoold (Wayland), or use an X11 session with xdotool' };
  }
  caps() {
    const d = this.detect();
    return { linux: d.backend === 'ydotool' ? 'ydotool' : 'xdotool',
      // _wmctrlBroken: wmctrl exists but no EWMH window manager
      // answered (bare X/Xvfb) — it silently no-ops there, so
      // once listing falls back to xdotool, window ops do too.
      wmctrl: !!d.wmctrl && !this._wmctrlBroken, cliclick: !!d.cliclick };
  }
  requireBackend() {
    const d = this.detect();
    if (!d.ok) throw new Error('desktop control unavailable: ' + d.hint);
    return d;
  }

  async execCommands(cmds) {
    let last = { code: 0, out: '' };
    // The graphical-session variables must reach child tools even
    // when the controller was given an env different from the
    // process env (tests, Xvfb, multi-seat).
    const sessionEnv = {};
    for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY']) {
      if (this.env[k]) sessionEnv[k] = this.env[k];
    }
    if (this.platform === 'linux' && !/utf-?8/i.test(this.env.LC_ALL || this.env.LANG || '')) {
      sessionEnv.LC_ALL = 'C.UTF-8'; // xdotool type rejects multibyte text under C locale
    }
    for (const c of cmds) {
      if (c.detach) {
        const child = this.spawnFn(c.cmd, c.args,
          { detached: true, stdio: 'ignore', env: scrubEnv(Object.assign({}, sessionEnv, c.env)) });
        if (child && child.on) child.on('error', () => {});
        if (child && child.unref) child.unref();
        last = { code: 0, out: '' };
        continue;
      }
      last = await this.run(c.cmd, c.args, { env: Object.assign({}, sessionEnv, c.env) });
      if (last.spawnError) throw new Error('desktop tool not found: ' + c.cmd + ' — ' + (this.detect().hint || 'install it and retry'));
      if (last.code !== 0) {
        throw new Error(c.cmd + ' failed (exit ' + last.code + '): ' + String(last.errOut || last.out).trim().slice(0, 300));
      }
    }
    return last;
  }

  async screenSize() {
    if (this._screen) return this._screen;
    if (this.simulate) return (this._screen = { width: 1920, height: 1080 });
    try {
      const r = await this.execCommands(buildCommands(this.platform, 'desktop.screen.info', {}, this.caps()));
      const m = String(r.out).match(/(\d+)\D+(\d+)/);
      if (m) this._screen = { width: +m[1], height: +m[2] };
    } catch (_) { /* bounds fall back to MAX_COORD */ }
    return this._screen;
  }
  async checkBounds(a) {
    const pts = [];
    if (a.x !== undefined && a.y !== undefined) pts.push([a.x, a.y]);
    if (a.fromX !== undefined) pts.push([a.fromX, a.fromY], [a.toX, a.toY]);
    if (!pts.length) return;
    const s = await this.screenSize();
    if (!s) return;
    for (const [x, y] of pts) {
      if (x >= s.width || y >= s.height) {
        throw new Error('coordinates (' + x + ',' + y + ') are outside the screen (' + s.width + 'x' + s.height + ')');
      }
    }
  }

  async listWindows() {
    if (this.simulate) return this.sim.windows.slice();
    this.requireBackend();
    let caps = this.caps();
    let r;
    const xdotoolEmpty = (e) => this.platform === 'linux' && /xdotool failed \(exit 1\)/.test(e.message);
    try {
      r = await this.execCommands(buildCommands(this.platform, 'desktop.window.list', {}, caps));
    } catch (e) {
      if (xdotoolEmpty(e)) return [];
      // wmctrl needs a window manager speaking EWMH; bare X
      // sessions (Xvfb, minimal WMs) do not — fall back to xdotool.
      if (this.platform !== 'linux' || !caps.wmctrl) throw e;
      this._wmctrlBroken = true;
      caps = Object.assign({}, caps, { wmctrl: false });
      try {
        r = await this.execCommands(buildCommands(this.platform, 'desktop.window.list', {}, caps));
      } catch (e2) {
        if (xdotoolEmpty(e2)) return []; // xdotool search: exit 1 = no windows
        throw e2;
      }
    }
    let wins = parseWindowList(this.platform, r.out, caps);
    if (this.platform === 'linux' && caps.wmctrl && wins.length === 0) {
      this._wmctrlBroken = true;
      caps = Object.assign({}, caps, { wmctrl: false });
      r = await this.execCommands(buildCommands(this.platform, 'desktop.window.list', {}, caps));
      wins = parseWindowList(this.platform, r.out, caps);
    }
    if (this.platform === 'linux' && !caps.wmctrl) {
      // xdotool gave ids only: fetch title + geometry per window.
      const detailed = [];
      for (const w of wins.slice(0, 100)) {
        const name = await this.run('xdotool', ['getwindowname', w.id], {});
        const geo = await this.run('xdotool', ['getwindowgeometry', '--shell', w.id], {});
        const g = {};
        for (const line of String(geo.out).split('\n')) {
          const m = line.match(/^(\w+)=(-?\d+)$/); if (m) g[m[1]] = +m[2];
        }
        detailed.push({ id: w.id, title: String(name.out).trim(),
          x: g.X, y: g.Y, width: g.WIDTH, height: g.HEIGHT });
      }
      wins = detailed;
    }
    return wins;
  }

  async activeWindowTitle() {
    if (this.simulate) return this.sim.windows[0] ? this.sim.windows[0].title : '';
    try {
      if (this.platform === 'linux' && this.caps().linux === 'xdotool') {
        const id = await this.run('xdotool', ['getactivewindow'], {});
        if (id.code !== 0) return '';
        const name = await this.run('xdotool', ['getwindowname', String(id.out).trim()], {});
        return String(name.out).trim();
      }
      if (this.platform === 'win32') {
        const r = await this.execCommands([PS(PS_USER32 +
          '\n$sb=New-Object System.Text.StringBuilder 512;' +
          '[Reflex.U32]::GetWindowText([Reflex.U32]::GetForegroundWindow(),$sb,512)|Out-Null;$sb.ToString()')]);
        return String(r.out).trim();
      }
      if (this.platform === 'darwin') {
        const r = await this.run('osascript', ['-e',
          'tell application "System Events" to return name of front window of (first process whose frontmost is true)'], {});
        return r.code === 0 ? String(r.out).trim() : '';
      }
    } catch (_) { /* detection is best-effort */ }
    return '';
  }

  /** Refuse typing into password/payment contexts when detectable.
   * Throws REFUSED before any approval prompt is shown. */
  async assertTypeAllowed(args) {
    const a = validateDesktopAction('desktop.key.type', args);
    if (a.field && policy.isSensitiveField(a.field)) {
      throw new Error('REFUSED: that field looks like a password/payment field — Reflex never types credentials or card data. Type it yourself.');
    }
    if (/(?:\d[ -]?){13,19}/.test(a.text) || /rfx_[A-Za-z0-9_-]+/.test(a.text) || /Bearer\s+\S+/i.test(a.text)) {
      throw new Error('REFUSED: the text itself looks like a card number or secret key — Reflex never types those.');
    }
    const title = await this.activeWindowTitle();
    if (title && policy.isSensitiveContext({ title })) {
      throw new Error('REFUSED: the active window ("' + title.slice(0, 80) + '") looks like a sign-in/payment context — Reflex never types there. Type it yourself.');
    }
    return true;
  }

  async resolveWindowId(a) {
    if (a.id !== undefined || this.platform === 'darwin') return a;
    const wins = await this.listWindows();
    const hit = wins.find((w) => String(w.title || '').toLowerCase().includes(String(a.title).toLowerCase()));
    if (!hit) throw new Error('no window title contains: ' + a.title + ' (see desktop.window.list)');
    return Object.assign({}, a, { id: hit.id, title: hit.title });
  }

  simulatePerform(action, a) {
    const s = this.sim;
    switch (action) {
      case 'desktop.mouse.move': s.x = a.x; s.y = a.y; break;
      case 'desktop.mouse.click': if (a.x !== undefined) { s.x = a.x; s.y = a.y; } s.clicks += a.clicks; break;
      case 'desktop.mouse.drag': s.x = a.toX; s.y = a.toY; break;
      case 'desktop.key.type': s.typedChars += a.text.length; break;
      case 'desktop.key.press': s.keys.push(a.keys.join('+')); break;
      case 'desktop.window.focus': break;
      case 'desktop.window.move': case 'desktop.window.resize': case 'desktop.window.close': {
        const w = s.windows.find((w2) => String(w2.id) === String(a.id) ||
          (a.title && w2.title.toLowerCase().includes(a.title.toLowerCase())));
        if (!w) throw new Error('simulated window not found');
        if (action === 'desktop.window.move') { w.x = a.x; w.y = a.y; }
        if (action === 'desktop.window.resize') { w.width = a.width; w.height = a.height; }
        if (action === 'desktop.window.close') s.windows = s.windows.filter((w2) => w2 !== w);
        break;
      }
      case 'desktop.app.launch':
        s.windows.push({ id: 'sim-' + (s.windows.length + 1), title: a.app, x: 0, y: 0, width: 800, height: 600 });
        break;
      default: break;
    }
    return { simulated: true, action };
  }

  async perform(action, args) {
    const a = validateDesktopAction(action, args);
    if (action === 'desktop.status') return this.detect();
    if (this.simulate) {
      if (action === 'desktop.window.list') return { simulated: true, windows: await this.listWindows() };
      if (action === 'desktop.screen.info') return { simulated: true, ...(await this.screenSize()) };
      if (action === 'desktop.mouse.position') return { simulated: true, x: this.sim.x, y: this.sim.y };
      await this.checkBounds(a);
      return this.simulatePerform(action, a);
    }
    const backend = this.requireBackend();
    if (action === 'desktop.window.list') return { backend: backend.backend, windows: await this.listWindows() };
    if (action === 'desktop.screen.info') {
      const s = await this.screenSize();
      if (!s) throw new Error('could not read screen size on this backend');
      return s;
    }
    await this.checkBounds(a);
    let target = a;
    if (action.startsWith('desktop.window.') && action !== 'desktop.window.list') {
      target = await this.resolveWindowId(a);
    }
    let r;
    try {
      r = await this.execCommands(buildCommands(this.platform, action, target, this.caps()));
    } catch (e) {
      const caps = this.caps();
      if (this.platform !== 'linux' || !caps.wmctrl || !action.startsWith('desktop.window.')) throw e;
      r = await this.execCommands(buildCommands(this.platform, action, target,
        Object.assign({}, caps, { wmctrl: false })));
    }
    if (action === 'desktop.mouse.position') {
      const m = String(r.out).match(/X=(\d+)[\s\S]*?Y=(\d+)/) || String(r.out).match(/(\d+)[,\s]+(\d+)/);
      if (!m) throw new Error('could not parse mouse position: ' + String(r.out).slice(0, 120));
      return { x: +m[1], y: +m[2] };
    }
    const result = { backend: backend.backend, action };
    if (target.title) result.title = target.title;
    if (action === 'desktop.key.type') result.typedChars = a.text.length;
    if (action === 'desktop.app.launch') result.launched = a.app;
    return result;
  }
}

module.exports = {
  DESKTOP_ACTIONS, isDesktopAction, validateDesktopAction, normalizeKeys,
  buildCommands, parseWindowList, DesktopController, whichSync,
};
