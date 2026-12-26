// Windows only starts .exe files by name, so this small program passes everything on to fake.py.
using System;
using System.Diagnostics;
using System.IO;

static class Stub
{
    static int Main()
    {
        string line = Environment.CommandLine;
        int end = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        string rest = end < 0 || end >= line.Length ? "" : line.Substring(end);
        string name = Path.GetFileNameWithoutExtension(Process.GetCurrentProcess().MainModule.FileName);
        ProcessStartInfo i = new ProcessStartInfo(Environment.GetEnvironmentVariable("FAKE_PYTHON"),
            "\"" + Environment.GetEnvironmentVariable("FAKE_SCRIPT") + "\" " + name + rest);
        i.UseShellExecute = false;
        using (Process p = Process.Start(i)) { p.WaitForExit(); return p.ExitCode; }
    }
}
