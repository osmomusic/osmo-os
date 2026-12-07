// Osmo Remote Host — sends mouse and keyboard input to Windows (SendInput), through one long-running
// PowerShell process that compiles a small C# helper. No native modules, nothing written to disk.
'use strict';
const { spawn } = require('child_process');

const CS = String.raw`
using System;
using System.Runtime.InteropServices;
public static class OsmoInput {
  [StructLayout(LayoutKind.Sequential)] struct MI { public int dx; public int dy; public uint data; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KI { public ushort vk; public ushort scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct U { [FieldOffset(0)] public MI mi; [FieldOffset(0)] public KI ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public U u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] i, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  static int SZ = Marshal.SizeOf(typeof(INPUT));
  static void M(int dx, int dy, uint data, uint flags) { var i = new INPUT[1]; i[0].type = 0; i[0].u.mi = new MI { dx = dx, dy = dy, data = data, flags = flags }; SendInput(1, i, SZ); }
  static void K(ushort vk, bool up, bool ext) { var i = new INPUT[1]; i[0].type = 1; uint f = (up ? 2u : 0u) | (ext ? 1u : 0u); i[0].u.ki = new KI { vk = vk, scan = (ushort)MapVirtualKey(vk, 0), flags = f }; SendInput(1, i, SZ); }
  public static void Run() {
    SetProcessDPIAware();
    string l;
    while ((l = Console.In.ReadLine()) != null) {
      var p = l.Split(' ');
      try {
        int a = p.Length > 1 ? int.Parse(p[1]) : 0, b = p.Length > 2 ? int.Parse(p[2]) : 0;
        switch (p[0]) {
          case "m": M(a, b, 0, 0x0001 | 0x8000); break;                        // absolute move on the main screen (0..65535)
          case "d": M(0, 0, 0, a == 2 ? 0x0008u : a == 1 ? 0x0020u : 0x0002u); break; // button down: 0 left, 1 middle, 2 right
          case "u": M(0, 0, 0, a == 2 ? 0x0010u : a == 1 ? 0x0040u : 0x0004u); break;
          case "w": M(0, 0, (uint)a, 0x0800); break;                           // vertical wheel
          case "h": M(0, 0, (uint)a, 0x1000); break;                           // horizontal wheel
          case "k": K((ushort)a, b == 0, p.Length > 3 && p[3] == "1"); break;  // key: vk, 1 down / 0 up, extended
        }
      } catch { }
    }
  }
}`;

const PS = `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'\n${CS}\n'@; [OsmoInput]::Run()`;

// KeyboardEvent.code -> Windows virtual-key code [vk, extended]
const VK = {};
'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').forEach((c) => { VK['Key' + c] = [c.charCodeAt(0)]; });
for (let i = 0; i <= 9; i++) { VK['Digit' + i] = [48 + i]; VK['Numpad' + i] = [96 + i]; }
for (let i = 1; i <= 24; i++) VK['F' + i] = [111 + i];
Object.assign(VK, {
  Backspace: [8], Tab: [9], Enter: [13], NumpadEnter: [13, 1], ShiftLeft: [0xA0], ShiftRight: [0xA1], ControlLeft: [0xA2], ControlRight: [0xA3, 1],
  AltLeft: [0xA4], AltRight: [0xA5, 1], Pause: [0x13], CapsLock: [0x14], Escape: [0x1B], Space: [0x20], PageUp: [0x21, 1], PageDown: [0x22, 1],
  End: [0x23, 1], Home: [0x24, 1], ArrowLeft: [0x25, 1], ArrowUp: [0x26, 1], ArrowRight: [0x27, 1], ArrowDown: [0x28, 1], PrintScreen: [0x2C, 1],
  Insert: [0x2D, 1], Delete: [0x2E, 1], MetaLeft: [0x5B, 1], MetaRight: [0x5C, 1], ContextMenu: [0x5D, 1], NumpadMultiply: [0x6A], NumpadAdd: [0x6B],
  NumpadSubtract: [0x6D], NumpadDecimal: [0x6E], NumpadDivide: [0x6F, 1], NumLock: [0x90, 1], ScrollLock: [0x91], Semicolon: [0xBA], Equal: [0xBB],
  Comma: [0xBC], Minus: [0xBD], Period: [0xBE], Slash: [0xBF], Backquote: [0xC0], BracketLeft: [0xDB], Backslash: [0xDC], BracketRight: [0xDD],
  Quote: [0xDE], IntlBackslash: [0xE2]
});

function createInput(log) {
  let ps = null, down = new Map(); // keys and buttons held down, released when the session ends
  function start() {
    if (process.platform !== 'win32') return;
    // the script goes in as an encoded command; stdin then carries only input lines
    ps = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PS, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    ps.stderr.on('data', (d) => log && log(String(d).slice(0, 300)));
    ps.on('exit', () => { ps = null; });
  }
  const line = (s) => { if (!ps) start(); if (ps && ps.stdin.writable) ps.stdin.write(s + '\n'); };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+v || 0)));
  return {
    // m: one validated message from the viewer
    handle(m) {
      if (!m || typeof m.t !== 'string') return;
      switch (m.t) {
        case 'm': return line(`m ${clamp(m.x * 65535, 0, 65535)} ${clamp(m.y * 65535, 0, 65535)}`);
        case 'd': case 'u': {
          const b = clamp(m.b, 0, 2);
          if (m.t === 'd') down.set('b' + b, () => line(`u ${b}`)); else down.delete('b' + b);
          return line(`${m.t} ${b}`);
        }
        case 'w': return line(`w ${clamp(-m.dy, -2400, 2400)}`);
        case 'h': return line(`h ${clamp(m.dx, -2400, 2400)}`);
        case 'k': {
          const v = VK[String(m.c)]; if (!v) return;
          const isDown = !!m.d;
          if (isDown) down.set('k' + m.c, () => line(`k ${v[0]} 0 ${v[1] ? 1 : 0}`)); else down.delete('k' + m.c);
          return line(`k ${v[0]} ${isDown ? 1 : 0} ${v[1] ? 1 : 0}`);
        }
      }
    },
    releaseAll() { down.forEach((f) => f()); down.clear(); },
    stop() { this.releaseAll(); if (ps) { try { ps.stdin.end(); ps.kill(); } catch (e) {} ps = null; } }
  };
}

module.exports = { createInput, VK, CSHARP: CS };
