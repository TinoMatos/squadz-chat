// Captura só o som de um programa (e dos processos filhos dele), pela captura por processo do Windows
// (Windows 10 21H2 / Windows 11 em diante). Usado ao transmitir uma janela: sem isso o app só tem o
// som do sistema inteiro, e o vídeo aberto no navegador vazava na transmissão do jogo.
//
// Uso: app-audio.exe <HWND da janela em decimal>
//   stderr: "ok" quando começou a capturar, ou "erro: ..." e sai com código 1
//   stdout: áudio PCM 16 bits, 48 kHz, estéreo, intercalado
// Termina quando a entrada (stdin) fecha, ou seja, quando o app que o abriu fecha ou para a captura.
//
// Compilar: C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /optimize /target:exe /out:app-audio.exe app-audio.cs
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

static class AppAudio
{
    const int SAMPLE_RATE = 48000, CHANNELS = 2, BITS = 16;
    const int BLOCK = CHANNELS * BITS / 8;

    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")] static extern IntPtr CreateEvent(IntPtr attrs, bool manualReset, bool initial, string name);

    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    static extern void ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
        IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler,
        out IActivateAudioInterfaceAsyncOperation operation);

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr handle);
        [PreserveSig] int GetService([MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
    }

    // o Windows exige que o objeto de retorno seja "ágil" (chamável de qualquer thread)
    [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAgileObject { }

    [ComVisible(true)]
    class Completion : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public int Result = -1;
        public object Client;
        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
        {
            try { operation.GetActivateResult(out Result, out Client); }
            catch (Exception e) { Result = Marshal.GetHRForException(e); }
            Done.Set();
        }
    }

    static int Fail(string msg)
    {
        try { Console.Error.WriteLine("erro: " + msg); Console.Error.Flush(); } catch { }
        return 1;
    }

    [MTAThread]
    static int Main(string[] args)
    {
        long hwnd;
        // --rect HWND: só diz onde a janela está (em pixels reais da tela), para o app achar o monitor dela
        if (args.Length == 2 && args[0] == "--rect" && long.TryParse(args[1], out hwnd))
        {
            SetProcessDPIAware();
            RECT r;
            if (!GetWindowRect(new IntPtr(hwnd), out r)) return Fail("janela não encontrada");
            Console.WriteLine(r.Left + " " + r.Top + " " + (r.Right - r.Left) + " " + (r.Bottom - r.Top));
            return 0;
        }
        if (args.Length < 1 || !long.TryParse(args[0], out hwnd)) return Fail("informe o HWND da janela");
        uint pid;
        GetWindowThreadProcessId(new IntPtr(hwnd), out pid);
        if (pid == 0) return Fail("janela não encontrada");

        // AUDIOCLIENT_ACTIVATION_PARAMS: captura por processo, incluindo os processos filhos
        IntPtr pars = Marshal.AllocHGlobal(12);
        Marshal.WriteInt32(pars, 0, 1);          // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
        Marshal.WriteInt32(pars, 4, (int)pid);   // TargetProcessId
        Marshal.WriteInt32(pars, 8, 0);          // PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
        // PROPVARIANT do tipo VT_BLOB apontando para os parâmetros
        IntPtr prop = Marshal.AllocHGlobal(8 + 2 * IntPtr.Size);
        for (int i = 0; i < 8 + 2 * IntPtr.Size; i++) Marshal.WriteByte(prop, i, 0);
        Marshal.WriteInt16(prop, 0, 65);         // VT_BLOB
        Marshal.WriteInt32(prop, 8, 12);         // cbSize
        Marshal.WriteIntPtr(prop, 8 + IntPtr.Size, pars);

        var done = new Completion();
        IActivateAudioInterfaceAsyncOperation op;
        try
        {
            ActivateAudioInterfaceAsync("VAD\\Process_Loopback", typeof(IAudioClient).GUID, prop, done, out op);
        }
        catch (Exception e) { return Fail("Windows sem captura por programa (" + e.Message + ")"); }
        if (!done.Done.WaitOne(5000)) return Fail("o Windows não respondeu");
        if (done.Result != 0 || done.Client == null) return Fail("ativação recusada 0x" + done.Result.ToString("X8"));
        var client = (IAudioClient)done.Client;

        // WAVEFORMATEX PCM 16 bits 48 kHz estéreo (a captura por processo não informa o formato; ela converte)
        IntPtr fmt = Marshal.AllocHGlobal(18);
        Marshal.WriteInt16(fmt, 0, 1);                                  // WAVE_FORMAT_PCM
        Marshal.WriteInt16(fmt, 2, (short)CHANNELS);
        Marshal.WriteInt32(fmt, 4, SAMPLE_RATE);
        Marshal.WriteInt32(fmt, 8, SAMPLE_RATE * BLOCK);                // bytes por segundo
        Marshal.WriteInt16(fmt, 12, (short)BLOCK);
        Marshal.WriteInt16(fmt, 14, (short)BITS);
        Marshal.WriteInt16(fmt, 16, 0);

        const uint LOOPBACK = 0x00020000, EVENTCALLBACK = 0x00040000;
        const uint AUTOCONVERTPCM = 0x80000000, SRC_DEFAULT_QUALITY = 0x08000000;
        int hr = client.Initialize(0, LOOPBACK | EVENTCALLBACK | AUTOCONVERTPCM | SRC_DEFAULT_QUALITY, 200000, 0, fmt, IntPtr.Zero);
        if (hr != 0) return Fail("Initialize 0x" + hr.ToString("X8"));
        IntPtr ev = CreateEvent(IntPtr.Zero, false, false, null);
        hr = client.SetEventHandle(ev);
        if (hr != 0) return Fail("SetEventHandle 0x" + hr.ToString("X8"));
        object svc;
        hr = client.GetService(typeof(IAudioCaptureClient).GUID, out svc);
        if (hr != 0) return Fail("GetService 0x" + hr.ToString("X8"));
        var capture = (IAudioCaptureClient)svc;
        hr = client.Start();
        if (hr != 0) return Fail("Start 0x" + hr.ToString("X8"));

        // o app fechou a entrada (parou a transmissão ou fechou): encerra
        new Thread(() =>
        {
            try { var stdin = Console.OpenStandardInput(); var b = new byte[64]; while (stdin.Read(b, 0, b.Length) > 0) { } } catch { }
            Environment.Exit(0);
        }) { IsBackground = true }.Start();

        Console.Error.WriteLine("ok");
        Console.Error.Flush();

        var stdout = Console.OpenStandardOutput();
        var buf = new byte[SAMPLE_RATE * BLOCK]; // até 1 s por pacote
        const uint SILENT = 0x2;
        try
        {
            for (;;)
            {
                WaitForSingleObject(ev, 100);
                uint packet;
                while (capture.GetNextPacketSize(out packet) == 0 && packet > 0)
                {
                    IntPtr data; uint frames, flags; ulong p1, p2;
                    if (capture.GetBuffer(out data, out frames, out flags, out p1, out p2) != 0) break;
                    int bytes = (int)Math.Min(frames * BLOCK, (uint)buf.Length);
                    if ((flags & SILENT) != 0) Array.Clear(buf, 0, bytes);
                    else Marshal.Copy(data, buf, 0, bytes);
                    capture.ReleaseBuffer(frames);
                    stdout.Write(buf, 0, bytes);
                }
                stdout.Flush();
            }
        }
        catch (IOException) { return 0; } // o app fechou a saída
    }
}
