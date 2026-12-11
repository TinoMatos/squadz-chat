// Apertar para falar com o jogo em primeiro plano. O Squadz só vê a tecla com a janela dele em foco; este
// ajudante escuta o teclado e o mouse do Windows inteiro (gancho de baixo nível, como o Discord faz).
//
// Privacidade: ele só vigia UMA tecla, a que o app manda, e só escreve "d" (apertou) e "u" (soltou) dela.
// Nada do resto que a pessoa digita sai daqui.
//
// Entrada (uma linha por comando, no stdin):  "key <código virtual>"  |  "mouse 1" (lateral de trás)
//                                              "mouse 2" (lateral da frente)  |  "none"
// Saída (stdout): "ok" ao começar, depois "d" ou "u". Fecha sozinho quando o stdin fecha (app saiu).
//
// Limite do Windows: jogo rodando como administrador não deixa programa comum ver as teclas dele.
using System;
using System.Runtime.InteropServices;
using System.Threading;

static class PttHook {
  const int WH_KEYBOARD_LL = 13, WH_MOUSE_LL = 14;
  const int WM_KEYDOWN = 0x100, WM_KEYUP = 0x101, WM_SYSKEYDOWN = 0x104, WM_SYSKEYUP = 0x105;
  const int WM_XBUTTONDOWN = 0x20B, WM_XBUTTONUP = 0x20C;

  delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)]
  struct MSLLHOOKSTRUCT { public int x, y; public uint mouseData, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)]
  struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }

  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc fn, IntPtr mod, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);

  // o que vigiar; mudado pela thread do stdin, lido pela do gancho
  static volatile int watchKey = 0;    // código virtual da tecla, 0 = nenhuma
  static volatile int watchMouse = 0;  // 1 ou 2 (botões laterais), 0 = nenhum
  static volatile bool held = false;
  static readonly object outLock = new object();
  static HookProc keyProc, mouseProc; // guardados: o coletor de lixo não pode levar os delegates

  static void Report(bool down) {
    if (held == down) return; // segurar a tecla repete o "apertou": só manda quando muda
    held = down;
    lock (outLock) { Console.Out.Write(down ? "d\n" : "u\n"); Console.Out.Flush(); }
  }

  static IntPtr OnKey(int code, IntPtr wParam, IntPtr lParam) {
    if (code >= 0 && watchKey != 0) {
      var k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
      if (k.vkCode == watchKey) {
        int m = wParam.ToInt32();
        if (m == WM_KEYDOWN || m == WM_SYSKEYDOWN) Report(true);
        else if (m == WM_KEYUP || m == WM_SYSKEYUP) Report(false);
      }
    }
    return CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
  }

  static IntPtr OnMouse(int code, IntPtr wParam, IntPtr lParam) {
    if (code >= 0 && watchMouse != 0) {
      int m = wParam.ToInt32();
      if (m == WM_XBUTTONDOWN || m == WM_XBUTTONUP) {
        var s = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        if ((int)(s.mouseData >> 16) == watchMouse) Report(m == WM_XBUTTONDOWN);
      }
    }
    return CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
  }

  static void ReadCommands() {
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      var parts = line.Trim().Split(' ');
      int n = 0;
      if (parts.Length == 2) int.TryParse(parts[1], out n);
      Report(false); // trocou de tecla: a anterior não fica presa como apertada
      if (parts[0] == "key" && n > 0 && n < 256) { watchMouse = 0; watchKey = n; }
      else if (parts[0] == "mouse" && (n == 1 || n == 2)) { watchKey = 0; watchMouse = n; }
      else { watchKey = 0; watchMouse = 0; }
    }
    Environment.Exit(0); // o app fechou o stdin (saiu ou desligou o apertar para falar)
  }

  static int Main() {
    keyProc = OnKey;
    mouseProc = OnMouse;
    IntPtr mod = GetModuleHandle(null);
    if (SetWindowsHookEx(WH_KEYBOARD_LL, keyProc, mod, 0) == IntPtr.Zero
      || SetWindowsHookEx(WH_MOUSE_LL, mouseProc, mod, 0) == IntPtr.Zero) {
      Console.Error.WriteLine("erro: gancho recusado (" + Marshal.GetLastWin32Error() + ")");
      return 1;
    }
    new Thread(ReadCommands) { IsBackground = true }.Start();
    lock (outLock) { Console.Out.Write("ok\n"); Console.Out.Flush(); }
    // os ganchos de baixo nível só funcionam com a fila de mensagens desta thread rodando
    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
    return 0;
  }
}
