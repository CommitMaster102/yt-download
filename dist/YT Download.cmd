<# :
@echo off
title YT Download setup
set "SELF=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-Expression (Get-Content -Raw -LiteralPath $env:SELF)"
exit /b
#>
# Run this once. It builds the small helper on this PC from the source below, then opens the page that adds the button.
# Run it again to update, repair or remove everything.

if (-not $env:LOCALAPPDATA) { Read-Host 'Windows did not say where your app folder is. Press Enter to close'; exit }
$Dir = Join-Path $env:LOCALAPPDATA 'YT Download'
$Exe = Join-Path $Dir 'YTDownload.exe'
$Key = 'HKCU:\Software\Classes\ytdl'

function Step($text) { Write-Host "  $text" -ForegroundColor Cyan }
function Fail($text) { Write-Host "`n  $text" -ForegroundColor Red; Read-Host '  Press Enter to close'; exit }
function Update-Path {
    $env:Path = $env:Path + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Stop-Helper {
    Get-Process YTDownload -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force
    Start-Sleep -Milliseconds 400
}
function Save($name, $text) { [IO.File]::WriteAllText((Join-Path $Dir $name), $text) }

function Test-Winget($id) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { return $false }
    winget list --source winget --id $id --exact | Out-Null
    return $LASTEXITCODE -eq 0
}
# Asks first, because only you know if another program or script uses it. Enter means no.
function Remove-Extra($id, $why) {
    if (-not (Test-Winget $id)) { return }
    Write-Host "`n  $why"
    if ((Read-Host "  Uninstall ${id}? (y/n, Enter = n)") -ne 'y') { Write-Host '  Kept.'; return }
    winget uninstall --source winget --id $id --exact | Out-Host
    if (Test-Winget $id) { Write-Host '  It could not be removed, so it was left as it is.' -ForegroundColor Yellow }
}

Write-Host "`n  YT Download setup`n"
if (Test-Path -LiteralPath $Exe) {
    Write-Host '  It is already installed.'
    Write-Host '    1  Update or repair'
    Write-Host '    2  Remove'
    $pick = Read-Host '  Choose 1 or 2'
    if ($pick -eq '2') {
        Stop-Helper
        Remove-Item -Path $Key -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $Dir -Recurse -Force
        Remove-Extra 'yt-dlp.yt-dlp' 'yt-dlp from the first version. Say n if you use the yt-dlp command yourself.'
        Remove-Extra 'yt-dlp.FFmpeg' 'FFmpeg. Say n if you use the ffmpeg command, or another program needs it.'
        Remove-Extra 'DenoLand.Deno' 'Deno. Say n if you use it for coding.'
        Write-Host "`n  Removed. Delete the script in OrangeMonkey too." -ForegroundColor Green
        Read-Host '  Press Enter to close'
        exit
    }
    if ($pick -ne '1') { exit }
}

Step 'Building the helper'
Stop-Helper
New-Item -ItemType Directory -Path $Dir -Force | Out-Null

$Source = @'
// YT Download helper. Built on this PC from this source by the setup file.
// Starts when the browser button is clicked, has no window, and exits after 5 idle minutes.
// It listens only on 127.0.0.1 and ignores every request that does not carry the secret key.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

// A program together with everything it starts. Windows ends the whole group at once, so a program that
// yt-dlp starts in the same moment as Cancel cannot escape. The group also ends when the helper does.
class Family : Process
{
    [StructLayout(LayoutKind.Sequential)]
    struct Limits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumSet, MaximumSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        public ulong Io1, Io2, Io3, Io4, Io5, Io6;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    IntPtr group;

    // Call this right after Start
    public void Join()
    {
        Limits l = new Limits();
        l.Flags = 0x2000; // end everything when the group is closed
        IntPtr g = CreateJobObject(IntPtr.Zero, null);
        if (g == IntPtr.Zero) return;
        try { if (SetInformationJobObject(g, 9, ref l, Marshal.SizeOf(typeof(Limits))) && AssignProcessToJobObject(g, Handle)) { group = g; return; } }
        catch (InvalidOperationException) { } // it already ended
        CloseHandle(g);
    }

    public bool EndAll() { return group != IntPtr.Zero && TerminateJobObject(group, 1); }

    protected override void Dispose(bool disposing)
    {
        IntPtr g = Interlocked.Exchange(ref group, IntPtr.Zero);
        if (g != IntPtr.Zero) CloseHandle(g);
        base.Dispose(disposing);
    }
}

static class App
{
    const int Port = 47813;
    const int ProbeKeep = 20; // small on purpose: about 4 KB of memory and one small file each
    const string Version = "3.3.0";
    const string Release = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";
    static readonly TimeSpan IdleLimit = TimeSpan.FromMinutes(5);
    static readonly TimeSpan ProbeLife = TimeSpan.FromMinutes(60);
    static readonly bool Windows = Path.DirectorySeparatorChar == '\\';

    // Everything shared is read and written only while holding Gate.
    // A job's own fields are read and written only while holding that job.
    // Lock order is always Gate first, then job, so they cannot block each other.
    static readonly object Gate = new object();
    static readonly Dictionary<string, Probe> Probes = new Dictionary<string, Probe>();
    static readonly List<Job> Jobs = new List<Job>();
    static readonly SemaphoreSlim Slots = new SemaphoreSlim(3), Converters = new SemaphoreSlim(2);
    static readonly Dictionary<string, Lazy<bool>> Gpu = new Dictionary<string, Lazy<bool>>();
    static readonly object MoveGate = new object();
    static readonly object UpdateGate = new object(), PointerGate = new object();
    static int nextJob = 1, openRequests;
    static long probeClock;
    static bool closing;
    static DateTime lastUse = DateTime.UtcNow;

    static string dir, cache, token, setupPath;
    static string paired = "no"; // "old": a button of another version answered, "yes": this version did

    class Item { public string Index, Info, Formats; }

    class Probe
    {
        public Task<Probe> Done;
        public int Users = 1; // its own lookup counts as a user until it ends. Guarded by Gate.
        public bool Dropped;
        public long At2; // when it was last used
        public DateTime At = DateTime.UtcNow;
        public List<Item> Items = new List<Item>();
        public string Folder, Error;
        public long Ms;
    }

    class Job
    {
        public int Id;
        public string Url, Index, Format, Style, Title, State = "waiting", File = "", Error = "", How = "";
        public double Part, Pace;
        public double Base, Done, Total, Speed;
        public long SiteMs, StartMs, DownloadMs, ConvertMs, TotalMs;
        public bool Cancelled, Had;
        public Process Proc;
        public bool Active { get { return State != "done" && State != "error" && State != "cancelled"; } }
    }

    static int Main(string[] args)
    {
        dir = AppDomain.CurrentDomain.BaseDirectory;
        cache = Path.Combine(dir, "cache");
        ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; // TLS 1.2
        // The browser may have started before ffmpeg was installed, so read PATH again.
        if (Windows)
            Environment.SetEnvironmentVariable("PATH", Environment.GetEnvironmentVariable("PATH") + ";" +
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) + ";" +
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User));

        if (args.Length > 0 && args[0] == "--managers") { Console.WriteLine(ManagersText()); return 0; }
        if (args.Length > 0 && args[0] == "--update")
        {
            string problem = Update();
            Console.WriteLine(problem ?? "ok");
            return problem == null ? 0 : 1;
        }

        // Only one process can own the port, so this also stops two helpers from running at once.
        TcpListener listener = new TcpListener(IPAddress.Loopback, Port);
        if (Windows) listener.ExclusiveAddressUse = true;
        try { listener.Start(64); } catch (SocketException) { return 0; }

        try { if (Directory.Exists(cache)) Directory.Delete(cache, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        Directory.CreateDirectory(cache);
        RemoveOldEngines();
        token = File.ReadAllText(Path.Combine(dir, "key.txt")).Trim();
        // A waiting request holds a thread. With a low number Windows adds only one or two more each second,
        // and everything freezes. Threads are made only when needed, so a high number costs nothing.
        int most, mostWaiting;
        ThreadPool.GetMaxThreads(out most, out mostWaiting); // asking for more than this is ignored without an error
        ThreadPool.SetMinThreads(Math.Min(256, most), Math.Min(256, mostWaiting));

        // The address that started us (ytdl:...) is never used, because any website can open it.
        if (args.Length > 0 && args[0] == "--setup")
        {
            setupPath = "/setup/" + RandomHex(16) + "/";
            string page = "http://127.0.0.1:" + Port + setupPath;
            if (args.Length > 1 && args[1] == "--print") Console.WriteLine(page); else OpenBrowser(page);
        }

        using (new Timer(delegate { CloseIfIdle(listener); }, null, 15000, 15000))
        {
            while (true)
            {
                TcpClient client;
                try { client = listener.AcceptTcpClient(); }
                catch (SocketException) { if (closing) break; continue; }
                catch (ObjectDisposedException) { break; }
                catch (InvalidOperationException) { break; }
                lock (Gate) { openRequests++; lastUse = DateTime.UtcNow; }
                ThreadPool.QueueUserWorkItem(delegate { Serve(client); });
            }
        }
        return 0;
    }

    static void CloseIfIdle(TcpListener listener)
    {
        lock (Gate)
        {
            if (openRequests > 0 || DateTime.UtcNow - lastUse < IdleLimit) return;
            foreach (Job j in Jobs) lock (j) if (j.Active) return;
            closing = true;
        }
        listener.Stop();
    }

    // ---------- small web server ----------

    static void Serve(TcpClient client)
    {
        try
        {
            client.NoDelay = true;
            client.ReceiveTimeout = client.SendTimeout = 5000;
            using (NetworkStream s = client.GetStream())
            {
                string method, path, body;
                Dictionary<string, string> head;
                if (!ReadRequest(s, out method, out path, out head, out body)) return;
                string type = "application/json; charset=utf-8", text;
                int code = 200;
                string host; head.TryGetValue("host", out host);
                if (host != "127.0.0.1:" + Port) { code = 403; text = "{}"; }
                else if (setupPath != null && method == "GET" && path.StartsWith(setupPath, StringComparison.Ordinal))
                    text = SetupPage(path.Substring(setupPath.Length), ref type, ref code);
                else
                {
                    string key; head.TryGetValue("x-key", out key);
                    if (method != "POST" || !SameText(key ?? "", token)) { code = 403; text = "{}"; }
                    else
                    {
                        try { text = Handle(path, ParseForm(body)); }
                        catch (Exception e) { text = "{\"ok\":false,\"error\":" + J(e.Message) + "}"; }
                    }
                }
                byte[] data = Encoding.UTF8.GetBytes(text);
                byte[] top = Encoding.ASCII.GetBytes("HTTP/1.1 " + code + " X\r\nContent-Type: " + type +
                    "\r\nContent-Length: " + data.Length + "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff" +
                    "\r\nCross-Origin-Resource-Policy: same-origin\r\nX-Frame-Options: DENY\r\nConnection: close\r\n\r\n");
                byte[] all = new byte[top.Length + data.Length];
                Buffer.BlockCopy(top, 0, all, 0, top.Length);
                Buffer.BlockCopy(data, 0, all, top.Length, data.Length);
                s.Write(all, 0, all.Length);
            }
        }
        catch (IOException) { }
        catch (SocketException) { }
        catch (ObjectDisposedException) { }
        finally
        {
            client.Close();
            lock (Gate) { openRequests--; lastUse = DateTime.UtcNow; }
        }
    }

    static bool ReadRequest(Stream s, out string method, out string path, out Dictionary<string, string> head, out string body)
    {
        method = path = body = ""; head = new Dictionary<string, string>();
        byte[] buf = new byte[81920];
        int n = 0, end = -1, scan = 0;
        while (end < 0)
        {
            if (n >= 16384) return false;
            int got = s.Read(buf, n, 16384 - n);
            if (got <= 0) return false;
            n += got;
            for (int i = Math.Max(0, scan - 3); i + 3 < n; i++)
                if (buf[i] == 13 && buf[i + 1] == 10 && buf[i + 2] == 13 && buf[i + 3] == 10) { end = i; break; }
            scan = n;
        }
        string[] lines = Encoding.ASCII.GetString(buf, 0, end).Split(new[] { "\r\n" }, StringSplitOptions.None);
        string[] first = lines[0].Split(' ');
        if (first.Length < 2) return false;
        method = first[0]; path = first[1];
        for (int i = 1; i < lines.Length; i++)
        {
            int c = lines[i].IndexOf(':');
            if (c > 0) head[lines[i].Substring(0, c).Trim().ToLowerInvariant()] = lines[i].Substring(c + 1).Trim();
        }
        string len; int want = 0;
        if (head.TryGetValue("content-length", out len) && (!int.TryParse(len, out want) || want < 0 || want > 65536)) return false;
        int start = end + 4;
        while (n - start < want)
        {
            int got = s.Read(buf, n, want - (n - start));
            if (got <= 0) return false;
            n += got;
        }
        body = Encoding.UTF8.GetString(buf, start, want);
        return true;
    }

    static Dictionary<string, string> ParseForm(string body)
    {
        Dictionary<string, string> f = new Dictionary<string, string>();
        foreach (string part in body.Split('&'))
        {
            int e = part.IndexOf('=');
            if (e > 0) f[Uri.UnescapeDataString(part.Substring(0, e))] = Uri.UnescapeDataString(part.Substring(e + 1).Replace('+', ' '));
        }
        return f;
    }

    static string Get(Dictionary<string, string> f, string k) { string v; return f.TryGetValue(k, out v) ? v : ""; }

    static string Handle(string path, Dictionary<string, string> f)
    {
        switch (path)
        {
            case "/ping":
                lock (Gate) if (paired != "yes") paired = Get(f, "version") == Version ? "yes" : "old";
                return "{\"ok\":true,\"version\":" + J(Version) + "}";
            case "/probe":
                {
                    Probe p = GetProbe(CheckUrl(Get(f, "url")), Get(f, "list") == "1").Done.Result;
                    if (p.Error != null) return "{\"ok\":false,\"error\":" + J(p.Error) + ",\"ms\":" + p.Ms + "}";
                    StringBuilder b = new StringBuilder("{\"ok\":true,\"ms\":" + p.Ms + ",\"items\":[");
                    for (int i = 0; i < p.Items.Count; i++)
                        b.Append(i > 0 ? "," : "").Append("{\"index\":").Append(J(p.Items[i].Index)).Append(",\"info\":")
                         .Append(p.Items[i].Info).Append(",\"formats\":").Append(p.Items[i].Formats).Append('}');
                    return b.Append("]}").ToString();
                }
            case "/start": return "{\"ok\":true,\"id\":" + StartJob(f) + "}";
            case "/jobs": return ListJobs();
            case "/cancel": Cancel(int.Parse(Get(f, "id"), CultureInfo.InvariantCulture)); return "{\"ok\":true}";
            case "/clear":
                lock (Gate) Jobs.RemoveAll(delegate(Job j) { lock (j) return !j.Active; });
                return "{\"ok\":true}";
            case "/show": Show(int.Parse(Get(f, "id"), CultureInfo.InvariantCulture)); return "{\"ok\":true}";
            case "/update":
                {
                    string problem = Update();
                    return problem == null ? "{\"ok\":true}" : "{\"ok\":false,\"error\":" + J(problem) + "}";
                }
        }
        throw new Exception("Unknown request");
    }

    // ---------- finding videos ----------

    static string CheckUrl(string url)
    {
        Uri u;
        if (url.Length > 8000 || !Uri.TryCreate(url, UriKind.Absolute, out u) || (u.Scheme != "http" && u.Scheme != "https"))
            throw new Exception("That is not a web link");
#if !TEST
        // Pages choose these links, so do not let one point at this PC or the home router.
        IPAddress ip;
        bool local = u.IsLoopback || u.Host.EndsWith(".local", StringComparison.OrdinalIgnoreCase) || u.Host.IndexOf('.') < 0 && u.HostNameType == UriHostNameType.Dns;
        if (IPAddress.TryParse(u.Host.Trim('[', ']'), out ip))
        {
            byte[] a = ip.GetAddressBytes();
            local = local || a.Length == 16 || a[0] == 0 || a[0] == 10 || a[0] == 127 || a[0] == 169 && a[1] == 254 ||
                a[0] == 172 && a[1] >= 16 && a[1] <= 31 || a[0] == 192 && a[1] == 168;
        }
        if (local) throw new Exception("Links to this PC or your home network are not allowed");
#endif
        return u.AbsoluteUri;
    }

    // Two requests for the same link share one lookup, whoever asks first.
    static Probe GetProbe(string url, bool list)
    {
        string key = (list ? "L " : "P ") + url;
        lock (Gate)
        {
            Probe p;
            if (Probes.TryGetValue(key, out p))
            {
                bool failed = p.Done.IsCompleted && p.Error != null;
                if (!failed && DateTime.UtcNow - p.At < ProbeLife) { p.At2 = ++probeClock; return p; }
                Drop(key, p);
            }
            p = new Probe();
            Probe mine = p;
            mine.Folder = Path.Combine(cache, RandomHex(8));
            mine.Done = Task.Factory.StartNew(delegate { RunProbe(mine, url, list); return mine; },
                CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
            mine.At2 = ++probeClock;
            Probes[key] = mine;
            while (Probes.Count > ProbeKeep)
            {
                string oldest = null;
                foreach (KeyValuePair<string, Probe> e in Probes) if (oldest == null || e.Value.At2 < Probes[oldest].At2) oldest = e.Key;
                Drop(oldest, Probes[oldest]);
            }
            return mine;
        }
    }

    // Call these two only while holding Gate. The files go away when the last user is done with them.
    static void Drop(string key, Probe p)
    {
        Probes.Remove(key);
        p.Dropped = true;
        if (p.Users == 0) RemoveFolder(p.Folder);
    }

    static void LetGo(Probe p)
    {
        if (--p.Users == 0 && p.Dropped) RemoveFolder(p.Folder);
    }

    static void RemoveFolder(string path)
    {
        try { if (Directory.Exists(path)) Directory.Delete(path, true); }
        catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    static void RunProbe(Probe p, string url, bool list)
    {
        Stopwatch w = Stopwatch.StartNew();
        try
        {
            Directory.CreateDirectory(p.Folder);
            bool mix = url.IndexOf("list=RD", StringComparison.Ordinal) >= 0;
            List<string> a = new List<string> {
                "--ignore-config", "--encoding", "utf-8", "--no-warnings", "--flat-playlist",
                list ? "--yes-playlist" : "--no-playlist", "--playlist-items", list ? (mix ? "1:25" : "1:200") : "1:50",
                "--socket-timeout", "15", "--no-simulate", "--skip-download", "--write-info-json", "--no-write-playlist-metafiles",
                // Splits YouTube files into pieces, so several can download at once
                "--extractor-args", "youtube:formats=dashy",
                "-o", "infojson:" + p.Folder.Replace("%", "%%") + Path.DirectorySeparatorChar + "%(video_autonumber)s.%(ext)s",
                "--print", "%(video_autonumber)s\t%(.{id,title,duration,thumbnail,webpage_url,url,ie_key,extractor_key,live_status})j\t" +
                    "%(formats.:.{height,width,fps,ext,filesize,filesize_approx,vcodec,acodec})j",
                "--", url };
            StringBuilder err = new StringBuilder();
            using (Process proc = Launch(a))
            {
                proc.OutputDataReceived += delegate(object o, DataReceivedEventArgs e)
                {
                    if (e.Data == null) return;
                    string[] c = e.Data.Split('\t');
                    if (c.Length != 3 || !c[1].StartsWith("{", StringComparison.Ordinal)) return;
                    p.Items.Add(new Item { Index = c[0], Info = c[1], Formats = c[2].StartsWith("[", StringComparison.Ordinal) ? c[2] : "[]" });
                };
                proc.ErrorDataReceived += delegate(object o, DataReceivedEventArgs e) { if (e.Data != null && err.Length < 4000) err.AppendLine(e.Data); };
                proc.BeginOutputReadLine(); proc.BeginErrorReadLine();
                if (!proc.WaitForExit(90000)) { KillTree(proc); throw new Exception("The site took more than 90 seconds to answer"); }
                proc.WaitForExit(); // also waits until all output was read
            }
            if (p.Items.Count == 0) p.Error = CleanError(err.ToString(), "No video found on this page");
        }
        catch (Exception e) { p.Error = e.Message; }
        p.Ms = w.ElapsedMilliseconds;
        lock (Gate) LetGo(p);
    }

    // ---------- downloading ----------

    static int StartJob(Dictionary<string, string> f)
    {
        string url = CheckUrl(Get(f, "url")), format = Get(f, "format"), index = Get(f, "index"), style = Get(f, "style");
        if (style != "plays" && !IsForced(style)) style = "small";
        int height;
        if (!IsSound(format) && format != "best" && !(int.TryParse(format, out height) && height >= 144 && height <= 4320))
            throw new Exception("Unknown format");
        Job job;
        lock (Gate)
        {
            // A double click must not download the same thing twice.
            foreach (Job j in Jobs) lock (j) if (j.Active && j.Url == url && j.Format == format && j.Style == style && j.Index == index) return j.Id;
            job = new Job { Id = nextJob++, Url = url, Format = format, Style = style, Index = index, Title = Get(f, "title") };
            Jobs.Add(job);
            for (int i = 0; Jobs.Count > 300 && i < Jobs.Count; ) { bool old; lock (Jobs[i]) old = !Jobs[i].Active; if (old) Jobs.RemoveAt(i); else i++; }
        }
        Thread t = new Thread(delegate() { RunJob(job); });
        t.IsBackground = true;
        t.Start();
        return job.Id;
    }

    static bool SetState(Job job, string state)
    {
        lock (job) { if (job.Cancelled) return false; job.State = state; return true; }
    }

    static void RunJob(Job job)
    {
        Stopwatch all = null;
        string temp = null;
        bool slot = false;
        Probe probe = null;
        try
        {
            // Three downloads at a time. Asking a site about 200 songs at once would get you blocked.
            while (!(slot = Slots.Wait(100))) lock (job) if (job.Cancelled) return;
            all = Stopwatch.StartNew();
            if (!SetState(job, "reading")) return;
            lock (Gate) { probe = GetProbe(job.Url, false); probe.Users++; }
            while (!probe.Done.Wait(50)) lock (job) if (job.Cancelled) return;
            lock (job) job.SiteMs = all.ElapsedMilliseconds;
            if (probe.Error != null) throw new Exception(probe.Error);

            string index = job.Index == "" ? probe.Items[0].Index : job.Index;
            if (!System.Text.RegularExpressions.Regex.IsMatch(index, "^[0-9]{1,4}$")) throw new Exception("Unknown video");
            string info = Path.Combine(probe.Folder, index + ".info.json");
            // Plain sites have no real ids: two different videos can both be called "video". A short code from the link keeps them apart.
            string name = "%(id).40B";
            foreach (Item it in probe.Items)
                if (it.Index == index && (it.Info.Contains("\"extractor_key\": \"Generic\"") || it.Info.Contains("\"extractor_key\": \"HTML5MediaEmbed\"")))
                    using (SHA256 sha = SHA256.Create())
                        name = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(job.Url + "#" + index)), 0, 4).Replace("-", "").ToLowerInvariant();
            bool audio = IsSound(job.Format), forced = !audio && IsForced(job.Style);
            string home = Folder(audio);
            // Same drive as the final folder, so the finished file moves instantly.
            // Every download has its own folder, so none can delete another one's files.
            temp = Path.Combine(home, ".yt-download-" + RandomHex(8));
            DirectoryInfo made = Directory.CreateDirectory(temp);
            if (Windows) made.Attributes |= FileAttributes.Hidden;

            List<string> a = new List<string> {
                "--ignore-config", "--encoding", "utf-8", "--no-warnings", "--no-playlist", "--newline", "--progress", "--no-simulate",
                "--socket-timeout", "15", "--windows-filenames", "--no-mtime", "-N", "8", "--extractor-args", "youtube:formats=dashy",
                "--progress-delta", "0.2",
                "--progress-template", "download:P|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate)s|%(progress.speed)s",
                "--progress-template", "postprocess:C|%(progress.status)s",
                "--print", "before_dl:T|%(filesize,filesize_approx)s|%(title)s", "--print", "after_move:F|%(filepath)s",
                "-P", "home:" + (forced ? Path.Combine(temp, "source") : home), "-P", "temp:" + temp, "-o", "%(title).150B [" + name + "]" + (audio ? "" : "%(height& {}p|)s" + (forced ? "" : "%(vcodec.:4& {}|)s")) + ".%(ext)s" };
            if (job.Format == "mp3") a.AddRange(new[] { "-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "0", "--embed-metadata" });
            else if (job.Format == "m4a") a.AddRange(new[] { "-f", "ba[ext=m4a]/ba/b", "-x", "--audio-format", "m4a", "--embed-metadata" });
            // yt-dlp copies the sound when it already is what you asked for, and converts it when it is not.
            else if (job.Format == "opus") a.AddRange(new[] { "-f", "ba[acodec=opus]/ba/b", "-x", "--audio-format", "opus", "--audio-quality", "160K", "--embed-metadata" });
            else if (job.Format == "flac" || job.Format == "wav") a.AddRange(new[] { "-f", "ba/b", "-x", "--audio-format", job.Format, "--embed-metadata" });
            // "sound" keeps the sound exactly as the site has it, usually Opus. The video part is never downloaded.
            else if (job.Format == "sound") a.AddRange(new[] { "-f", "ba[acodec=opus]/ba/b", "-x", "--embed-metadata" });
            else
            {
                // Video is never encoded again. This only picks which version of the site to take.
                string size = (job.Format == "best" ? "res" : "res:" + job.Format) + ",fps,";
                a.AddRange(new[] { "-f", "bv*+ba/b" });
                if (forced)
                    // Take the wanted codec if the site has it. SDR first, because HDR colors look washed out after converting.
                    a.AddRange(new[] { "-S", size + "hdr:sdr," + (job.Style == "h264" ? "vcodec:h264,acodec:aac" : job.Style == "h265" ? "vcodec:h265,acodec:aac" : "vcodec:av01,acodec:opus"),
                        "--merge-output-format", "mkv", "--print", "before_dl:N|%(filename)s" });
                else if (job.Style == "small") a.AddRange(new[] { "-S", size + "vcodec:av01,acodec:opus", "--merge-output-format", "webm/mp4/mkv" });
                else a.AddRange(new[] { "-S", size + "vcodec:h264,acodec:aac", "--merge-output-format", "mp4/mkv", "--remux-video", "mp4" });
            }
            // Reuse what the lookup already learned, so the site is not asked twice.
            if (File.Exists(info)) a.AddRange(new[] { "--load-info-json", info }); else a.AddRange(new[] { "--playlist-items", index, "--", job.Url });

            StringBuilder err = new StringBuilder();
            string final = "";
            bool had = false;
            long began = all.ElapsedMilliseconds, ready = 0, firstByte = 0, lastByte = 0;
            Process proc;
            lock (job)
            {
                // Started and stored in one step, so Cancel can never miss it.
                if (job.Cancelled) return;
                job.State = "starting";
                proc = Launch(a);
                job.Proc = proc;
            }
            try
            {
                proc.ErrorDataReceived += delegate(object o, DataReceivedEventArgs e) { if (e.Data != null && err.Length < 4000) err.AppendLine(e.Data); };
                proc.OutputDataReceived += delegate(object o, DataReceivedEventArgs e)
                {
                    if (e.Data == null || e.Data.Length < 2 || e.Data[1] != '|') return;
                    string[] c = e.Data.Split('|');
                    lock (job)
                    {
                        if (job.Cancelled) return;
                        long now = all.ElapsedMilliseconds;
                        if (c[0] == "T") { ready = now; job.Total = Num(c[1]); if (c.Length > 2 && c[2] != "NA") job.Title = e.Data.Substring(c[1].Length + 3); }
                        else if (c[0] == "F") job.File = e.Data.Substring(2);
                        else if (c[0] == "N")
                        {
                            final = Path.Combine(home, Path.GetFileNameWithoutExtension(e.Data.Substring(2)) + " " + job.Style.ToUpperInvariant() + (job.Style == "av1" ? ".webm" : ".mp4"));
                            if (File.Exists(final)) { had = true; KillTree(proc); }
                        }
                        else if (c[0] == "P" && c.Length > 4)
                        {
                            if (firstByte == 0) firstByte = now;
                            lastByte = now;
                            job.State = "downloading";
                            double part = Num(c[2]), whole = Num(c[3]);
                            job.Done = Math.Max(job.Done, job.Base + part);
                            if (job.Base + whole > job.Total) job.Total = job.Base + whole;
                            if (Num(c[4]) > 0) job.Speed = Num(c[4]);
                            if (c[1] == "finished") job.Base += Math.Max(part, whole);
                        }
                        else if (c[0] == "C" && firstByte > 0) job.State = "converting";
                    }
                };
                proc.BeginOutputReadLine(); proc.BeginErrorReadLine();
                proc.WaitForExit();
                int exit = proc.ExitCode;
                lock (job)
                {
                    long now = all.ElapsedMilliseconds;
                    job.Had = firstByte == 0;
                    if (firstByte == 0) firstByte = lastByte = now;
                    if (ready == 0) ready = firstByte;
                    job.StartMs = ready - began;          // yt-dlp starting up
                    job.SiteMs += firstByte - ready;      // the site making us wait (YouTube does this on purpose)
                    job.DownloadMs = lastByte - firstByte;
                    job.ConvertMs = now - lastByte;
                    if (job.Cancelled) return;
                    if (had) { job.Had = true; job.File = final; job.State = "done"; }
                    else if (exit == 0 && job.File != "")
                    {
                        job.Done = job.Total;
                        job.State = forced ? "converting" : "done";
                    }
                    else { job.State = "error"; job.Error = CleanError(err.ToString(), "The download stopped (code " + exit + ")"); }
                }
            }
            finally { lock (job) { job.Proc = null; proc.Dispose(); } }

            bool convert;
            lock (job) convert = forced && job.State == "converting";
            if (!convert) return;
            Slots.Release(); slot = false; // let the next download start while this one converts
            Convert(job, final, temp);
            lock (job) if (!job.Cancelled) { job.File = final; job.State = "done"; job.ConvertMs = all.ElapsedMilliseconds - lastByte; }
        }
        catch (Exception e) { lock (job) if (!job.Cancelled) { job.State = "error"; job.Error = e.Message; } }
        finally
        {
            if (slot) Slots.Release();
            lock (job) if (all != null) job.TotalMs = all.ElapsedMilliseconds;
            if (temp != null)
            {
                try { Directory.Delete(temp, true); }
                catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
            lock (Gate) { lastUse = DateTime.UtcNow; if (probe != null) LetGo(probe); }
        }
    }

    // ---------- converting ----------

    static bool IsSound(string f) { return f == "sound" || f == "mp3" || f == "m4a" || f == "opus" || f == "flac" || f == "wav"; }
    static bool IsForced(string s) { return s == "h264" || s == "h265" || s == "av1"; }

    // Tries a tiny video on the NVIDIA card once, then remembers the answer.
    static bool HasGpu(string encoder)
    {
        Lazy<bool> l;
        lock (Gate)
            if (!Gpu.TryGetValue(encoder, out l))
                Gpu[encoder] = l = new Lazy<bool>(delegate
                {
                    try
                    {
                        using (Process p = Run("ffmpeg", new List<string> { "-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=black:s=640x360:d=0.2", "-c:v", encoder, "-f", "null", "-" }))
                        {
                            p.OutputDataReceived += delegate { }; p.ErrorDataReceived += delegate { };
                            p.BeginOutputReadLine(); p.BeginErrorReadLine();
                            if (!p.WaitForExit(15000)) { KillTree(p); return false; }
                            return p.ExitCode == 0;
                        }
                    }
                    catch (Exception) { return false; }
                }, LazyThreadSafetyMode.ExecutionAndPublication);
        return l.Value;
    }

    static void Convert(Job job, string final, string temp)
    {
        while (!Converters.Wait(100)) lock (job) if (job.Cancelled) return;
        try
        {
            string source, video = "", sound = "", kind = "";
            double length = 0;
            lock (job) source = job.File;
            using (Process p = Run("ffprobe", new List<string> { "-v", "error", "-show_entries", "stream=codec_name,codec_type:format=duration", "-of", "default=nw=1", source }))
            {
                p.ErrorDataReceived += delegate { }; p.BeginErrorReadLine();
                string line;
                while ((line = p.StandardOutput.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.StartsWith("codec_name=", StringComparison.Ordinal)) kind = line.Substring(11);
                    else if (line == "codec_type=video" && video == "") video = kind;
                    else if (line == "codec_type=audio" && sound == "") sound = kind;
                    else if (line.StartsWith("duration=", StringComparison.Ordinal)) length = Num(line.Substring(9));
                }
                p.WaitForExit();
            }
            if (video == "") throw new Exception("This download has no picture to convert. Pick a sound format instead");

            bool copy = video == (job.Style == "h265" ? "hevc" : job.Style);
            string encoder = job.Style == "h264" ? "h264_nvenc" : job.Style == "h265" ? "hevc_nvenc" : "av1_nvenc";
            bool gpu = !copy && HasGpu(encoder);
            string made = Path.Combine(temp, "made" + Path.GetExtension(final)), problem = Encode(job, source, made, length, copy, gpu, encoder, sound);
            // Some videos are too much for the card. The processor can do all of them.
            if (problem != null && gpu) problem = Encode(job, source, made, length, copy, false, encoder, sound);
            lock (job) if (job.Cancelled) return;
            if (problem != null) throw new Exception("Converting failed: " + problem);
            lock (MoveGate) { if (!File.Exists(final)) File.Move(made, final); }
        }
        finally { Converters.Release(); }
    }

    // Returns null when it worked.
    static string Encode(Job job, string source, string made, double length, bool copy, bool gpu, string encoder, string sound)
    {
        List<string> a = new List<string> { "-v", "error", "-nostdin", "-y", "-nostats", "-progress", "pipe:1", "-i", source, "-map", "0:v:0", "-map", "0:a:0?" };
        if (copy) a.AddRange(new[] { "-c:v", "copy" });
        else
        {
            a.AddRange(new[] { "-vf", "crop=trunc(iw/2)*2:trunc(ih/2)*2" }); // encoders need even sizes
            if (gpu) a.AddRange(new[] { "-c:v", encoder, "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-b:v", "0", "-cq", job.Style == "h264" ? "21" : job.Style == "h265" ? "25" : "31" });
            else if (job.Style == "h264") a.AddRange(new[] { "-c:v", "libx264", "-preset", "fast", "-crf", "20" });
            else if (job.Style == "h265") a.AddRange(new[] { "-c:v", "libx265", "-preset", "fast", "-crf", "23", "-x265-params", "log-level=error" });
            else a.AddRange(new[] { "-c:v", "libsvtav1", "-preset", "8", "-crf", "30" });
            if (job.Style == "h264") a.AddRange(new[] { "-pix_fmt", "yuv420p" });
        }
        if (job.Style == "h265") a.AddRange(new[] { "-tag:v", "hvc1" }); // Apple devices need this name
        if (job.Style == "av1") a.AddRange(sound == "opus" ? new[] { "-c:a", "copy" } : new[] { "-c:a", "libopus", "-b:a", "160k", "-ac", "2" });
        else a.AddRange(sound == "aac" ? new[] { "-c:a", "copy" } : new[] { "-c:a", "aac", "-b:a", "192k" });
        if (job.Style != "av1") a.AddRange(new[] { "-movflags", "+faststart" });
        a.Add(made);

        StringBuilder err = new StringBuilder();
        Process proc;
        lock (job)
        {
            if (job.Cancelled) return null;
            job.Part = 0; job.Pace = 0;
            job.How = copy ? "copy" : gpu ? "gpu" : "cpu";
            proc = Run("ffmpeg", a);
            job.Proc = proc;
        }
        try
        {
            // Your PC stays quick for games and other work
            try { proc.PriorityClass = ProcessPriorityClass.BelowNormal; } catch (InvalidOperationException) { } catch (System.ComponentModel.Win32Exception) { }
            proc.ErrorDataReceived += delegate(object o, DataReceivedEventArgs e) { if (e.Data != null) lock (err) if (err.Length < 2000) err.AppendLine(e.Data); };
            proc.OutputDataReceived += delegate(object o, DataReceivedEventArgs e)
            {
                if (e.Data == null) return;
                if (e.Data.StartsWith("out_time_us=", StringComparison.Ordinal)) { lock (job) if (length > 0) job.Part = Math.Max(job.Part, Math.Min(1, Num(e.Data.Substring(12)) / 1e6 / length)); }
                else if (e.Data.StartsWith("speed=", StringComparison.Ordinal))
                    lock (job) { double x = Num(e.Data.Substring(6).Trim().TrimEnd('x')); if (x > 0 && length > 0) job.Pace = x / length; }
            };
            proc.BeginOutputReadLine(); proc.BeginErrorReadLine();
            proc.WaitForExit();
            if (proc.ExitCode == 0) return null;
            string t; lock (err) t = err.ToString().Trim();
            return t == "" ? "code " + proc.ExitCode : t.Length > 200 ? t.Substring(0, 200) : t;
        }
        finally { lock (job) { job.Proc = null; proc.Dispose(); } }
    }

    static void Cancel(int id)
    {
        Job job = Find(id);
        lock (job)
        {
            if (!job.Active) return;
            job.Cancelled = true;
            job.State = "cancelled";
            if (job.Proc != null) KillTree(job.Proc);
        }
    }

    static Job Find(int id)
    {
        lock (Gate) foreach (Job j in Jobs) if (j.Id == id) return j;
        throw new Exception("That download is not in the list anymore");
    }

    static void Show(int id)
    {
        string file; Job job = Find(id);
        lock (job) file = job.File;
        if (!File.Exists(file)) throw new Exception("The file was moved or deleted");
        if (Windows) Process.Start(new ProcessStartInfo("explorer.exe", "/select,\"" + file + "\"") { UseShellExecute = false });
    }

    static string ListJobs()
    {
        StringBuilder b = new StringBuilder("{\"ok\":true,\"jobs\":[");
        lock (Gate)
        {
            bool first = true;
            foreach (Job j in Jobs) lock (j)
            {
                b.Append(first ? "" : ",").Append("{\"id\":").Append(j.Id).Append(",\"title\":").Append(J(j.Title)).Append(",\"url\":").Append(J(j.Url))
                 .Append(",\"index\":").Append(J(j.Index)).Append(",\"format\":").Append(J(j.Format)).Append(",\"style\":").Append(J(j.Style)).Append(",\"state\":").Append(J(j.State)).Append(",\"error\":").Append(J(j.Error))
                 .Append(",\"how\":").Append(J(j.How)).Append(",\"part\":").Append(j.Part.ToString("0.####", CultureInfo.InvariantCulture)).Append(",\"pace\":").Append(j.Pace.ToString("0.######", CultureInfo.InvariantCulture)).Append(",\"had\":").Append(j.Had ? "true" : "false").Append(",\"done\":").Append(N(j.Done)).Append(",\"total\":").Append(N(j.Total)).Append(",\"speed\":").Append(N(j.Speed))
                 .Append(",\"ms\":{\"site\":").Append(j.SiteMs).Append(",\"start\":").Append(j.StartMs).Append(",\"download\":").Append(j.DownloadMs)
                 .Append(",\"convert\":").Append(j.ConvertMs).Append(",\"total\":").Append(j.TotalMs).Append("}}");
                first = false;
            }
        }
        return b.Append("]}").ToString();
    }

    // ---------- yt-dlp ----------

    static string EnginePath()
    {
        string pointer = Path.Combine(dir, "engine.txt"), folder;
        lock (PointerGate)
        {
            if (!File.Exists(pointer)) throw new Exception("yt-dlp is missing. Run the setup file again");
            folder = File.ReadAllText(pointer).Trim();
        }
        return Path.Combine(Path.Combine(dir, folder), Windows ? "yt-dlp.exe" : "yt-dlp_linux");
    }

    static Process Launch(List<string> args) { return Run(EnginePath(), args); }

    static Process Run(string program, List<string> args)
    {
        StringBuilder line = new StringBuilder();
        foreach (string a in args) line.Append(line.Length > 0 ? " " : "").Append(Quote(a));
        Family p = new Family();
        p.StartInfo = new ProcessStartInfo(program, line.ToString()) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8, WorkingDirectory = dir };
        try { p.Start(); }
        catch (System.ComponentModel.Win32Exception e) { throw new Exception(Path.GetFileNameWithoutExtension(program) + " could not start (error " + e.NativeErrorCode + "). Your antivirus may have blocked it"); }
        if (Windows) p.Join();
        return p;
    }

    static string Quote(string a)
    {
        StringBuilder b = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in a)
        {
            if (c == '\\') { slashes++; continue; }
            b.Append('\\', c == '"' ? slashes * 2 + 1 : slashes).Append(c);
            slashes = 0;
        }
        return b.Append('\\', slashes * 2).Append('"').ToString();
    }

    static void KillTree(Process p)
    {
        try
        {
            Family f = p as Family;
            if (f != null && f.EndAll()) return;
            if (!p.HasExited) p.Kill();
        }
        catch (InvalidOperationException) { }
        catch (System.ComponentModel.Win32Exception) { }
    }

    // Official yt-dlp only, and only if it matches the checksum they publish.
    static string Update()
    {
        lock (UpdateGate)
        {
            string name = Windows ? "yt-dlp_win.zip" : "yt-dlp_linux.zip";
            string id = RandomHex(6), zip = Path.Combine(dir, "download-" + id + ".zip");
            try
            {
                using (WebClient web = new WebClient())
                {
                    string want = null;
                    foreach (string l in web.DownloadString(Release + "SHA2-256SUMS").Split('\n'))
                        if (l.TrimEnd().EndsWith(" " + name, StringComparison.Ordinal)) want = l.Substring(0, 64);
                    web.DownloadFile(Release + name, zip);
                    string have;
                    using (SHA256 sha = SHA256.Create()) using (FileStream s = File.OpenRead(zip))
                        have = BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
                    if (want == null || have != want) return "The yt-dlp download did not match its checksum, so it was not installed";
                }
                ZipFile.ExtractToDirectory(zip, Path.Combine(dir, "engine-" + id));
                // Running downloads keep the old copy. Only new ones read this file.
                string pointer = Path.Combine(dir, "engine.txt"), fresh = pointer + "." + id;
                File.WriteAllText(fresh, "engine-" + id);
                lock (PointerGate) if (File.Exists(pointer)) File.Replace(fresh, pointer, null); else File.Move(fresh, pointer);
                return null;
            }
            catch (Exception e) { return "Could not update yt-dlp: " + e.Message; }
            finally { try { File.Delete(zip); } catch (IOException) { } }
        }
    }

    static void RemoveOldEngines()
    {
        try
        {
            string keep = File.ReadAllText(Path.Combine(dir, "engine.txt")).Trim();
            foreach (string d in Directory.GetDirectories(dir, "engine-*")) if (Path.GetFileName(d) != keep) Directory.Delete(d, true);
        }
        catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    // ---------- script managers ----------

    static readonly string[][] Managers = {
        new[] { "OrangeMonkey", "ekmeppjgajofkpiofbebgcbohbmfldaf" },
        new[] { "Tampermonkey", "dhdgffkkebhmkfjojejmpbldmpobfkfo", "iikmkjmpaadaobahmlepeloendndfphd" }, // the second one is from Edge's own store
        new[] { "Violentmonkey", "jinjaccalgkegednnccohejagnlnfdag", "eeagobfjdenkkddmbclomhiblgggliao" } };

    // Name, the variable that holds the base folder, and the folder. The same list for Mac and Linux is in helper.py.
    static readonly string[][] Browsers = {
        new[] { "Brave", "LOCALAPPDATA", @"BraveSoftware\Brave-Browser\User Data" },
        new[] { "Brave Beta", "LOCALAPPDATA", @"BraveSoftware\Brave-Browser-Beta\User Data" },
        new[] { "Brave Nightly", "LOCALAPPDATA", @"BraveSoftware\Brave-Browser-Nightly\User Data" },
        new[] { "Chrome", "LOCALAPPDATA", @"Google\Chrome\User Data" },
        new[] { "Edge", "LOCALAPPDATA", @"Microsoft\Edge\User Data" },
        new[] { "Vivaldi", "LOCALAPPDATA", @"Vivaldi\User Data" },
        new[] { "Opera", "APPDATA", @"Opera Software\Opera Stable" },
        new[] { "Opera GX", "APPDATA", @"Opera Software\Opera GX Stable" },
        new[] { "Chromium", "LOCALAPPDATA", @"Chromium\User Data" } };

    // Which browsers are here, and which script managers they have in which profiles.
    // Only looks whether the folders exist, and reads nothing in them.
    static void FindManagers(List<string> browsers, List<string[]> found)
    {
        foreach (string[] b in Browsers)
        {
            string root = Path.Combine(Environment.GetEnvironmentVariable(b[1]) ?? "", b[2].Replace('\\', Path.DirectorySeparatorChar));
            if (!Directory.Exists(root)) continue;
            browsers.Add(b[0]);
            try
            {
                List<string> profiles = new List<string>(Directory.GetDirectories(root));
                profiles.Sort(StringComparer.Ordinal);
                profiles.Insert(0, root); // an older Opera has no folder for its only profile
                foreach (string profile in profiles)
                    foreach (string[] m in Managers)
                        for (int i = 1; i < m.Length; i++)
                        {
                            string folder = Path.Combine(profile, "Extensions", m[i]);
                            // An empty folder can stay behind after removing an extension
                            if (Directory.Exists(folder) && Directory.GetDirectories(folder).Length > 0)
                                found.Add(new[] { b[0], m[0], profile == root ? "Default" : Path.GetFileName(profile) });
                        }
            }
            catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    static string ManagersJson()
    {
        List<string> browsers = new List<string>(); List<string[]> found = new List<string[]>();
        FindManagers(browsers, found);
        StringBuilder b = new StringBuilder("\"browsers\":[");
        for (int i = 0; i < browsers.Count; i++) b.Append(i > 0 ? "," : "").Append(J(browsers[i]));
        b.Append("],\"managers\":[");
        for (int i = 0; i < found.Count; i++)
            b.Append(i > 0 ? "," : "").Append("{\"browser\":").Append(J(found[i][0])).Append(",\"name\":").Append(J(found[i][1])).Append(",\"profile\":").Append(J(found[i][2])).Append('}');
        return b.Append(']').ToString();
    }

    static string ManagersText()
    {
        List<string> browsers = new List<string>(); List<string[]> found = new List<string[]>();
        FindManagers(browsers, found);
        if (browsers.Count == 0) return "No browser was found in the usual places, so OrangeMonkey could not be checked.";
        if (found.Count == 0) return "No script manager in " + string.Join(", ", browsers.ToArray()) + " yet. The page that opens helps you add one.";
        List<string> parts = new List<string>();
        foreach (string[] m in found) parts.Add(m[1] + " in " + m[0] + " (" + m[2] + ")");
        return "Found " + string.Join(", ", parts.ToArray());
    }

    // ---------- setup page ----------

    static string SetupPage(string rest, ref string type, ref int code)
    {
        if (rest == "status") { lock (Gate) return "{\"button\":" + J(paired) + "," + ManagersJson() + "}"; }
        if (rest == "YT-Download-Button.user.js")
        {
            type = "text/javascript; charset=utf-8";
            return File.ReadAllText(Path.Combine(dir, "button.js"), Encoding.UTF8).Replace("__KEY__", token).Replace("__MODE__", "link");
        }
        if (rest == "") { type = "text/html; charset=utf-8"; return File.ReadAllText(Path.Combine(dir, "setup.html"), Encoding.UTF8); }
        code = 404;
        return "";
    }

    static void OpenBrowser(string page)
    {
        string brave = null;
        foreach (RegistryKey root in new[] { Registry.CurrentUser, Registry.LocalMachine })
            using (RegistryKey k = root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\brave.exe"))
                if (brave == null && k != null) brave = k.GetValue("") as string;
        if (brave != null) brave = brave.Trim('"');
        if (brave != null && File.Exists(brave)) Process.Start(new ProcessStartInfo(brave, page) { UseShellExecute = false });
        else Process.Start(new ProcessStartInfo(page) { UseShellExecute = true });
    }

    // ---------- helpers ----------

    static string Folder(bool audio)
    {
#if TEST
        string home = Path.Combine(Environment.GetEnvironmentVariable("HOME"), audio ? "Music" : "Videos");
        Directory.CreateDirectory(home);
        return home;
#else
        string p = Environment.GetFolderPath(audio ? Environment.SpecialFolder.MyMusic : Environment.SpecialFolder.MyVideos);
        if (string.IsNullOrEmpty(p)) p = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
        Directory.CreateDirectory(p);
        return p;
#endif
    }

    static double Num(string s)
    {
        double v;
        return double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? v : 0;
    }

    static string N(double v) { return Math.Round(v).ToString("0", CultureInfo.InvariantCulture); }

    static string CleanError(string text, string fallback)
    {
        foreach (string l in text.Split('\n'))
            if (l.StartsWith("ERROR:", StringComparison.Ordinal)) { string m = l.Substring(6).Trim(); return m.Length > 300 ? m.Substring(0, 300) : m; }
        return fallback;
    }

    static string J(string s)
    {
        StringBuilder b = new StringBuilder("\"");
        foreach (char c in s ?? "")
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c < 32) b.Append("\\u").Append(((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }

    static bool SameText(string a, string b)
    {
        int d = a.Length ^ b.Length;
        for (int i = 0; i < a.Length && i < b.Length; i++) d |= a[i] ^ b[i];
        return d == 0;
    }

    static string RandomHex(int bytes)
    {
        byte[] b = new byte[bytes];
        using (RandomNumberGenerator r = RandomNumberGenerator.Create()) r.GetBytes(b);
        return BitConverter.ToString(b).Replace("-", "").ToLowerInvariant();
    }
}
'@
$Button = @'
// ==UserScript==
// @name         YT Download Button
// @namespace    CommitMaster102
// @version      3.3.0
// @description  Download videos and music from YouTube and most other sites, inside the page. Uses yt-dlp on your own PC.
// @match        *://*/*
// @icon         data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2048%2048%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22g%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%237c5cff%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%2319c8b9%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20x%3D%222%22%20y%3D%222%22%20width%3D%2244%22%20height%3D%2244%22%20rx%3D%2213%22%20fill%3D%22url%28%23g%29%22%2F%3E%3Cpath%20d%3D%22M24%2011v17M16.5%2021.5%2024%2029l7.5-7.5M13%2031v3.5a2.5%202.5%200%200%200%202.5%202.5h17a2.5%202.5%200%200%200%202.5-2.5V31%22%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%224%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3C%2Fsvg%3E
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @noframes
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const BASE = 'http://127.0.0.1:47813';
  const KEY = '__KEY__';
  const VERSION = '3.3.0'; // same as above, so the setup page can tell an old button from the new one
  // On Mac and Linux the system starts the helper when we connect. On Windows a ytdl: link starts it.
  const SOCKET = '__MODE__' === 'socket';
  const HOST = location.hostname;
  const YT = HOST === 'www.youtube.com' || HOST === 'music.youtube.com';

  // Until you need it, this script is only the few listeners at the bottom.
  // The whole panel below is built the first time a button must appear.
  let ui = null;
  const getUi = () => ui || (ui = buildUi());

  // Opening the helper is not leaving the page, so skip the "Leave site?" box while doing it.
  let opening = false;
  window.addEventListener('beforeunload', (e) => { if (opening) e.stopImmediatePropagation(); }, true);

  // ---------- talking to the helper ----------

  function api(path, params, timeout) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST', url: BASE + path, timeout: timeout || 10000,
        headers: { 'X-Key': KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
        data: new URLSearchParams(params || {}).toString(),
        onload: (r) => {
          if (r.status === 403) return reject(new Error('The helper has a different key. Run the setup file again.'));
          try {
            const j = JSON.parse(r.responseText);
            j.ok ? resolve(j) : reject(new Error(j.error || 'Unknown error'));
          } catch (e) { reject(new Error('The helper gave a strange answer')); }
        },
        onerror: () => reject(new Error('The helper is not running')),
        ontimeout: () => reject(new Error('The helper did not answer')),
      });
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastSeen = 0;
  let starting = null;

  const ping = (timeout) => api('/ping', { version: VERSION }, timeout).then(() => { lastSeen = Date.now(); });

  // Every caller shares the same start, so two clicks can never open two helpers.
  function ready(launch, onWait) {
    if (Date.now() - lastSeen < 5000) return Promise.resolve();
    if (starting) return starting;
    starting = (async () => {
      if (SOCKET) return ping(15000).catch((e) => { throw /key/.test(e.message) ? e : new Error('The helper did not answer. Run setup.sh again.'); });
      try { return await ping(600); } catch (e) { if (/key/.test(e.message)) throw e; }
      launch();
      const hint = setTimeout(onWait, 1200);
      try {
        for (const end = Date.now() + 45000; Date.now() < end;) {
          await sleep(150);
          try { return await ping(600); } catch (e) { if (/key/.test(e.message)) throw e; }
        }
        throw new Error('The helper did not start. If you have not done it yet, run the setup file.');
      } finally { clearTimeout(hint); }
    })().finally(() => { starting = null; });
    return starting;
  }

  // ---------- finding videos ----------

  const EMBED = /^https?:\/\/([^/]+\.)?(youtube(-nocookie)?\.com\/embed\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed|geo\.dailymotion\.com|streamable\.com\/|player\.twitch\.tv|clips\.twitch\.tv\/embed|rumble\.com\/embed|odysee\.com\/\$\/embed|tiktok\.com\/(embed|player)|facebook\.com\/plugins\/video|fast\.wistia\.(net|com)\/embed|players\.brightcove\.net|w\.soundcloud\.com\/player|bandcamp\.com\/EmbeddedPlayer|platform\.twitter\.com\/embed)/i;
  const POST = /\/(status|reel|reels|p|tv|video|videos|watch|shorts|clip|comments|post|posts)\/[^/?#]+/i;
  const ID = /^[\w-]{11}$/;
  const plain = (u) => { try { const x = new URL(u, location.href); return x.host.replace(/^www\./, '') + x.pathname.replace(/\/$/, '') + (x.searchParams.get('v') || ''); } catch (e) { return u; } };

  function youTube() {
    const u = new URL(location.href);
    const m = u.pathname.match(/^\/(?:shorts|live)\/([^/]+)/);
    const id = m ? m[1] : u.pathname === '/watch' ? u.searchParams.get('v') : null;
    let list = u.searchParams.get('list');
    if (!/^[\w-]{2,64}$/.test(list || '') || list === 'WL' || list === 'LL') list = null; // private lists need your login
    if (id && ID.test(id)) {
      return { url: `https://www.youtube.com/watch?v=${id}`, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        list: list && `https://www.youtube.com/watch?v=${id}&list=${list}`, mix: /^RD/.test(list || '') };
    }
    return list && u.pathname === '/playlist' ? { list: `https://www.youtube.com/playlist?list=${list}` } : null;
  }

  // YouTube's own page already holds every format and size, so the list can show without asking anyone.
  function formatsInPage(id) {
    let r = null;
    try {
      const w = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
      r = w.document.getElementById('movie_player').getPlayerResponse();
    } catch (e) { /* this script manager keeps us apart from the page */ }
    if (!r || !r.videoDetails || r.videoDetails.videoId !== id) {
      r = null;
      for (const s of document.scripts) {
        const t = s.textContent;
        if (!t.startsWith('var ytInitialPlayerResponse')) continue;
        const end = t.indexOf('};var ');
        try { r = JSON.parse(t.slice(t.indexOf('{'), end < 0 ? t.lastIndexOf('}') + 1 : end + 1)); } catch (e) { r = null; }
        break;
      }
      if (!r || !r.videoDetails || r.videoDetails.videoId !== id) return null;
    }
    const dur = +r.videoDetails.lengthSeconds || 0;
    const formats = [];
    for (const f of (r.streamingData || {}).adaptiveFormats || []) {
      const m = /^(video|audio)\/(\w+); codecs="([^"]+)"/.exec(f.mimeType || '');
      if (!m || f.isDrc || (f.audioTrack && !f.audioTrack.audioIsDefault)) continue;
      const video = m[1] === 'video';
      formats.push({ height: f.height, width: f.width, fps: f.fps, ext: !video && m[2] === 'mp4' ? 'm4a' : m[2], vcodec: video ? m[3] : 'none', acodec: video ? 'none' : m[3],
        filesize: +f.contentLength || Math.round((f.averageBitrate || f.bitrate || 0) * dur / 8) });
    }
    return formats.length ? { dur, formats } : null;
  }

  // The queue exactly as you see it, with the songs before the current one. YouTube builds a mix again
  // for everyone who asks, starting at the current song, so only your open page knows the earlier ones.
  function queueInPage() {
    const now = new URL(location.href).searchParams;
    const list = now.get('list');
    const found = new Map();
    for (const a of document.querySelectorAll('a[href*="list="][href*="index="]')) {
      const q = new URL(a.href, location.href).searchParams;
      const id = q.get('v');
      if (q.get('list') !== list || !ID.test(id || '')) continue;
      const at = +q.get('index');
      const heading = a.querySelector('#video-title, h4, h3');
      const title = heading ? heading.textContent.replace(/\s+/g, ' ').trim() : '';
      const time = ((a.textContent || '').match(/(?:^|\s)((?:\d+:)?\d{1,2}:\d{2})(?=\s|$)/) || [])[1];
      const old = found.get(id);
      if (old && (old.title || !title)) continue; // each song has two links, and only one has the title
      found.set(id, { at, title: title || id, dur: time ? time.split(':').reduce((t, n) => t * 60 + +n, 0) : 0,
        url: `https://www.youtube.com/watch?v=${id}`, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, now: id === now.get('v') });
    }
    return [...found.values()].sort((a, b) => a.at - b.at);
  }

  // The post a video belongs to, for feeds like X, Instagram or Reddit.
  function postOf(video) {
    for (let n = video.parentElement, i = 0; n && i < 14; n = n.parentElement, i++) {
      if (n.querySelectorAll('video').length > 1) return null;
      for (const a of n.querySelectorAll('a[href]')) {
        if (a.host === location.host && POST.test(a.pathname)) {
          const post = a.pathname.match(/^.*?\/(?:status|reel|reels|p|tv|video|videos|watch|shorts|clip|comments|post|posts)\/[^/?#]+/i)[0];
          return { url: a.origin + post, text: (n.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 90) };
        }
      }
    }
    return null;
  }

  function onScreen(n) {
    const r = n.getBoundingClientRect();
    return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  }

  // Runs only when you open the panel.
  function videosInPage() {
    const yt = YT && youTube();
    if (yt) return yt.url ? [{ ...formatsInPage(new URL(yt.url).searchParams.get('v')), url: yt.url, thumb: yt.thumb, title: document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube( Music)?$/, '') }] : [];
    const found = new Map();
    for (const n of document.querySelectorAll('video,iframe[src]')) {
      const box = n.getBoundingClientRect();
      let item = null;
      if (n.tagName === 'IFRAME') {
        if (EMBED.test(n.src)) item = { url: n.src, title: n.title || new URL(n.src).hostname };
      } else if (box.width >= 120) {
        const post = postOf(n);
        const src = n.currentSrc || (n.querySelector('source') || {}).src || '';
        if (post) item = { url: post.url, title: post.text || post.url };
        else if (/^https?:/.test(src)) item = { url: src, title: n.title || n.getAttribute('aria-label') || document.title };
        if (item) { item.thumb = n.poster; item.dur = n.duration; item.media = src; item.post = !!post; }
      }
      if (!item || found.has(plain(item.url))) continue;
      item.el = n;
      item.rank = onScreen(n) * (n.paused === false ? 4 : 1);
      found.set(plain(item.url), item);
    }
    return [...found.values()];
  }

  // ---------- the panel ----------

  function buildUi() {
    const SVG = 'http://www.w3.org/2000/svg';
    const svg = (tag, attrs, ...kids) => {
      const n = document.createElementNS(SVG, tag);
      for (const k in attrs) n.setAttribute(k, attrs[k]);
      n.append(...kids);
      return n;
    };
    // YouTube blocks innerHTML, so every element is built by hand.
    const el = (tag, props, ...kids) => {
      const n = Object.assign(document.createElement(tag), props);
      n.append(...kids.filter((k) => k != null));
      return n;
    };

    const CSS = `
      :host{all:initial;position:relative;display:inline-flex;align-items:center;margin:0 6px;font:400 13px/1.4 Roboto,system-ui,Arial,sans-serif;color:#f1f1f1;color-scheme:dark}
      :host([hidden]){display:none}
      :host(.float){position:fixed;right:18px;bottom:18px;margin:0;z-index:2147483600}
      *{box-sizing:border-box}
      [hidden]{display:none!important}
      button{all:unset;box-sizing:border-box;cursor:pointer}
      button:focus-visible,input:focus-visible{outline:2px solid #19c8b9;outline-offset:2px}
      button[disabled]{opacity:.45;cursor:default}
      .main{width:40px;height:40px;display:grid;place-items:center;border-radius:50%;position:relative}
      .main:hover,.main[aria-expanded=true]{background:rgba(128,128,128,.25)}
      :host(.float) .main{background:#212121;box-shadow:0 2px 10px rgba(0,0,0,.4);width:46px;height:46px}
      .ring{position:absolute;inset:0;width:100%;height:100%;transform:rotate(-90deg);pointer-events:none}
      .ring circle{fill:none;stroke:#19c8b9;stroke-width:3;stroke-linecap:round;stroke-dasharray:0 100;transition:stroke-dasharray .25s linear}
      .panel{position:absolute;top:48px;right:0;width:380px;max-width:calc(100vw - 24px);max-height:min(720px,calc(100vh - 80px));display:flex;flex-direction:column;border-radius:14px;background:#1f1f1f;box-shadow:0 10px 36px rgba(0,0,0,.55);z-index:2147483600;overflow:hidden}
      :host(.float) .panel{top:auto;bottom:56px}
      .panel[hidden]{display:none}
      .head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px 8px;font-weight:500;font-size:14px}
      .ver{margin-left:8px;color:#aaa;font-size:12px;font-weight:400}
      .link{color:#6fd9cf;font-size:12px;font-weight:400}.link:hover{text-decoration:underline}
      .part{padding:0 14px 8px}
      .now{color:#6fd9cf}
      .scroll{overflow-y:auto;overscroll-behavior:contain;min-height:0}
      .row{display:flex;gap:10px;align-items:center;padding:7px 14px;cursor:pointer}
      .row:hover{background:#2b2b2b}
      .row input{accent-color:#19c8b9;width:16px;height:16px;margin:0;flex:none;cursor:pointer}
      .thumb{width:72px;height:41px;border-radius:6px;object-fit:cover;background:#383838;flex:none}
      .text{min-width:0;flex:1}
      .name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
      .sub{color:#aaa;font-size:12px;font-variant-numeric:tabular-nums}
      .note{padding:4px 14px 10px;color:#bbb}
      .note.bad{color:#ff9c8f}
      .spin{display:inline-block;width:12px;height:12px;margin-right:8px;vertical-align:-1px;border-radius:50%;border:2px solid #555;border-top-color:#19c8b9;animation:s .8s linear infinite}
      @keyframes s{to{transform:rotate(1turn)}}
      @media (prefers-reduced-motion:reduce){.spin{animation-duration:3s}}
      .chips{padding:4px 14px 8px}.group{margin-top:8px}.set{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.trade{margin-top:10px;min-height:36px;color:#ccc}
      .chip{padding:4px 9px;border-radius:9px;background:#333;text-align:center;min-width:52px}
      .chip:hover{background:#3f3f3f}
      .chip[aria-pressed=true]{background:#19c8b9;color:#062523}
      .chip small{display:block;font-size:11px;opacity:.75}
      .go{display:block;margin:4px 14px 12px;padding:10px;border-radius:10px;background:#7c5cff;color:#fff;text-align:center;font-weight:500;font-size:14px}
      .go:hover{background:#8d70ff}
      .jobs{border-top:1px solid #333;flex:none;max-height:230px;overflow-y:auto}
      .jobs:empty{display:none}
      .job{padding:9px 14px}
      .top{display:flex;gap:8px;align-items:baseline}
      .top .name{-webkit-line-clamp:1;flex:1}
      .bar{height:5px;border-radius:3px;background:#3a3a3a;overflow:hidden;margin:6px 0 4px}
      .bar i{display:block;height:100%;width:100%;transform-origin:0;background:#19c8b9;transition:transform .25s linear}
      .bar.busy i{width:35%;transform:none!important;animation:b 1.1s ease-in-out infinite}
      @keyframes b{from{margin-left:-35%}to{margin-left:100%}}
      .foot{padding:8px 14px;border-top:1px solid #333;display:flex;justify-content:space-between}`;

    const host = el('div', { id: 'yt-download-button', hidden: true });
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];

    const circle = svg('circle', { cx: 18, cy: 18, r: 15.9155 });
    circle.style.display = 'none';
    const main = el('button', { type: 'button', className: 'main', title: 'Download' },
      svg('svg', { viewBox: '0 0 48 48', width: 26, height: 26, 'aria-hidden': 'true' },
        svg('defs', {}, svg('linearGradient', { id: 'g', x1: 0, y1: 0, x2: 1, y2: 1 },
          svg('stop', { offset: 0, 'stop-color': '#7c5cff' }), svg('stop', { offset: 1, 'stop-color': '#19c8b9' }))),
        svg('rect', { x: 2, y: 2, width: 44, height: 44, rx: 13, fill: 'url(#g)' }),
        svg('path', { d: 'M24 11v17M16.5 21.5 24 29l7.5-7.5M13 31v3.5a2.5 2.5 0 0 0 2.5 2.5h17a2.5 2.5 0 0 0 2.5-2.5V31',
          fill: 'none', stroke: '#fff', 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })),
      svg('svg', { class: 'ring', viewBox: '0 0 36 36', 'aria-hidden': 'true' }, circle));
    main.setAttribute('aria-label', 'Download');
    main.setAttribute('aria-expanded', 'false');

    const count = el('span');
    const listLink = el('button', { type: 'button', className: 'link', hidden: true });
    const rows = el('div');
    const part = el('div', { className: 'part', hidden: true });
    const note = el('div', { className: 'note' });
    const chips = el('div', { className: 'chips' });
    const go = el('button', { type: 'button', className: 'go' });
    const jobBox = el('div', { className: 'jobs' });
    const clear = el('button', { type: 'button', className: 'link', textContent: 'Clear finished' });
    const hide = el('button', { type: 'button', className: 'link', textContent: 'Hide on this site' });
    hide.hidden = YT;
    const scroller = el('div', { className: 'scroll' }, rows, note);
    const panel = el('div', { className: 'panel', hidden: true },
      el('div', { className: 'head' }, el('div', {}, count, el('span', { className: 'ver', textContent: 'ver: ' + VERSION })), listLink), part,
      scroller, chips, go, jobBox,
      el('div', { className: 'foot' }, clear, hide));
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Download');
    const frame = el('div'); // outline over the video a row belongs to
    Object.assign(frame.style, { position: 'fixed', border: '3px solid #19c8b9', borderRadius: '8px', pointerEvents: 'none', display: 'none', zIndex: 2147483599 });
    root.append(main, panel, frame);

    const launcher = el('a', { href: 'ytdl:start' });
    launcher.hidden = true;
    root.append(launcher);
    function launch() {
      opening = true;
      setTimeout(() => { opening = false; }, 1500);
      launcher.click();
    }

    // ---------- state ----------
    // `visit` changes when the panel opens or the page changes. An answer that belongs
    // to an older visit is thrown away, so a slow site cannot overwrite the new video.
    let visit = 0;
    let items = [];
    let chosen = new Set();
    let touched = false;
    let busy = '';
    let problem = '';
    let format = String(GM_getValue('format', 'best'));
    const FORCED = { h264: 'H.264', h265: 'H.265', av1: 'AV1' };
    const SOUNDS = ['sound', 'm4a', 'mp3', 'opus', 'flac', 'wav'];
    let style = String(GM_getValue('style', 'small'));
    if (style !== 'plays' && !FORCED[style]) style = 'small';
    let jobs = [];
    let polling = false;
    const idOf = (i) => plain(i.url) + '#' + (i.index || '');

    // Which part of a queue to take. `cut` is where the current song is.
    let queue = String(GM_getValue('queue', 'after'));
    const parts = () => {
      const cut = items.findIndex((i) => i.now);
      return cut < 0 ? null : { before: items.slice(0, cut), after: items.slice(cut), all: items };
    };
    function takePart(name) {
      const p = parts();
      const take = !p ? items : p[name] && p[name].length ? p[name] : p.after;
      chosen = new Set(take.map(idOf));
    }

    const TIERS = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];
    const tier = (f) => {
      const r = Math.min(f.height || 0, f.width || f.height || 0);
      return r ? TIERS.find((t) => t >= r * 0.97) || 4320 : 0;
    };
    const sizeOf = (f) => f.filesize || f.filesize_approx || 0;
    const has = (c) => c && c !== 'none';
    const mb = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e7 ? Math.round(b / 1e6) + ' MB' : (b / 1e6).toFixed(1) + ' MB');
    const secs = (s) => (s < 10 ? s.toFixed(1) + ' s' : s < 90 ? Math.round(s) + ' s' : Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s');
    const clock = (s) => { s = Math.round(s); const m = Math.floor(s / 60) % 60; const h = Math.floor(s / 3600); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };

    const rank = { small: [/^av0?1/, /^vp0?9/, /^(hev|hvc|h265)/, /^(avc|h264)/], plays: [/^(avc|h264)/, /^(hev|hvc|h265)/, /^vp0?9/, /^av0?1/] };
    rank.h264 = rank.plays;
    rank.h265 = [rank.plays[1], rank.plays[0], rank.plays[2], rank.plays[3]];
    rank.av1 = rank.small;
    const codecName = (c) => (/^av0?1/.test(c) ? 'AV1' : /^vp0?9/.test(c) ? 'VP9' : /^(hev|hvc|h265)/.test(c) ? 'H.265' : /^(avc|h264)/.test(c) ? 'H.264' : /^opus/.test(c) ? 'Opus' : /^mp4a/.test(c) ? 'AAC' : '');
    const biggest = (list) => list.reduce((a, f) => (!a || sizeOf(f) > sizeOf(a) ? f : a), null);

    // Which of the site's own files the helper will take. Same order as the helper: size, fps, codec.
    function pick(item, fmt, kind) {
      const all = item.formats || [];
      const sounds = all.filter((f) => has(f.acodec) && !has(f.vcodec));
      const aac = sounds.filter((f) => f.ext === 'm4a');
      const opus = sounds.filter((f) => /^opus/.test(f.acodec));
      if (fmt === 'm4a') return { sound: biggest(aac.length ? aac : sounds) };
      if (fmt === 'sound' || fmt === 'opus') return { sound: biggest(opus.length ? opus : sounds) };
      if (SOUNDS.includes(fmt)) return { sound: biggest(sounds) };
      const top = Math.max(0, ...all.map(tier).filter((t) => fmt === 'best' || t <= +fmt));
      let same = all.filter((f) => top && tier(f) === top && f.vcodec !== 'none');
      const fps = Math.max(0, ...same.map((f) => f.fps || 0));
      same = same.filter((f) => (f.fps || 0) === fps);
      const codec = rank[kind].find((r) => same.some((f) => r.test(f.vcodec || '')));
      const video = biggest(codec ? same.filter((f) => codec.test(f.vcodec || '')) : same);
      const first = kind === 'small' || kind === 'av1' ? opus : aac;
      return { video, sound: video && has(video.acodec) ? null : biggest(first.length ? first : sounds) };
    }

    // The size of one item in one format, or 0 when the site does not say.
    function estimate(item, fmt, kind) {
      const p = pick(item, fmt, kind);
      const perSecond = { mp3: 30600, flac: 115000, wav: 192000 }[fmt]; // converted, so it depends only on the length
      if (perSecond) return (item.dur || 0) * perSecond;
      if (fmt === 'opus' && p.sound && !/^opus/.test(p.sound.acodec)) return (item.dur || 0) * 20000;
      if (p.video && FORCED[kind] && codecName(p.video.vcodec || '') !== FORCED[kind]) return 0; // nobody knows before converting
      if (p.video === undefined) return p.sound ? sizeOf(p.sound) : 0;
      return p.video && sizeOf(p.video) ? sizeOf(p.video) + (p.sound ? sizeOf(p.sound) : 0) : 0;
    }

    // One plain sentence about what you get and what you give up.
    function tradeOff(item, fmt, kind) {
      const p = item ? pick(item, fmt, kind) : {};
      const v = p.video && codecName(p.video.vcodec || '');
      const a = codecName((p.sound || p.video || {}).acodec || '');
      if (fmt === 'mp3') return 'MP3. Plays on anything, even old devices. It must be converted, so it is slower and loses a little quality.';
      if (fmt === 'm4a') return a && a !== 'AAC' ? 'M4A. This site has no AAC sound, so it will be converted.' : 'AAC sound in .m4a. Good for iPhone, cars and TVs. Copied as it is when the site has it.';
      if (fmt === 'sound') return `${a || 'The site\'s own'} sound, copied as it is. Best quality and fastest. Some cars and old devices cannot play Opus.`;
      if (fmt === 'opus') return a === 'Opus' ? 'The site already has Opus, so it is copied without loss.' : 'Opus. Small and good. Converted only if the site does not have it.';
      if (fmt === 'flac') return 'FLAC. Much bigger and does not sound better, because the site already compressed it. Useful for editing.';
      if (fmt === 'wav') return 'WAV. The biggest, and does not sound better. Only for programs that need it.';
      if (FORCED[kind]) {
        if (!v) return `${FORCED[kind]}. If the site does not have it, it is converted on your PC after the download.`;
        if (v === FORCED[kind]) return `The site already has ${v}, so the picture is copied without loss.`;
        return `The site has no ${FORCED[kind]} at this size, so your PC converts the ${v} version. ${kind === 'h264' ? 'Plays everywhere, but the file is usually bigger.' : v === 'H.264' ? 'Usually a smaller file.' : 'The file can get bigger.'} Takes longer and loses a little quality.`;
      }
      const got = v ? `${v}${a ? ' + ' + a : ''}. ` : '';
      if (kind === 'small') return got + (v === 'H.264' ? 'This is all the site has at this size, so it plays everywhere too.' : 'Same quality in less space. Plays in your browser and VLC. Old TVs and phones may not play it.');
      return got + (v && v !== 'H.264' ? 'The site has no H.264 at this size, so old devices may not play it. 1080p or lower is safer.' : 'Plays on almost everything. The file is bigger.');
    }

    function draw() {
      const picked = items.filter((i) => chosen.has(idOf(i)));
      count.textContent = items.length > 1 ? `${items.length} videos, ${picked.length} selected` : items.length ? 'Download' : busy ? 'Looking for videos' : 'No video found';

      const yt = YT && youTube();
      listLink.hidden = !(yt && yt.list && yt.url && items.length < 2) && items.length < 2;
      listLink.textContent = items.length > 1 ? (picked.length === items.length ? 'Select none' : 'Select all') : 'Choose from the queue';

      const p = items.length > 1 && parts();
      part.hidden = !p;
      if (p) {
        part.replaceChildren(el('div', { className: 'set' }, ...[['before', 'Before this one'], ['after', 'This one and after'], ['all', 'All']].map(([k, label]) => {
          const c = el('button', { type: 'button', className: 'chip', textContent: `${label} (${p[k].length})`, disabled: !p[k].length });
          c.setAttribute('aria-pressed', String(p[k].length > 0 && chosen.size === p[k].length && p[k].every((i) => chosen.has(idOf(i)))));
          c.addEventListener('click', () => { touched = true; queue = k; GM_setValue('queue', k); takePart(k); draw(); });
          return c;
        })));
      }

      rows.replaceChildren(...items.map((item) => {
        const box = el('input', { type: 'checkbox', checked: chosen.has(idOf(item)) });
        box.hidden = items.length < 2;
        box.addEventListener('change', () => { touched = true; box.checked ? chosen.add(idOf(item)) : chosen.delete(idOf(item)); draw(); });
        let img;
        if (!item.thumb && item.el && item.el.readyState >= 2) { // no picture from the site, so use the current frame
          img = el('canvas', { className: 'thumb', width: 144, height: 82 });
          img.getContext('2d').drawImage(item.el, 0, 0, 144, 82);
        } else {
          img = el(item.thumb ? 'img' : 'div', { className: 'thumb' });
          if (item.thumb) {
            img.addEventListener('error', () => { img.style.visibility = 'hidden'; });
            Object.assign(img, { alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', src: item.thumb });
          }
        }
        const row = el('label', { className: 'row' }, box, img, el('div', { className: 'text' },
          el('div', { className: 'name', textContent: item.title || item.url }),
          el('div', { className: 'sub' }, item.now ? el('span', { className: 'now', textContent: 'Playing now ' }) : null, [item.dur > 0 && isFinite(item.dur) && clock(item.dur), item.site].filter(Boolean).join(' \u00b7 '))));
        row.addEventListener('pointerenter', () => {
          if (!item.el || !item.el.isConnected || items.length < 2) return;
          const r = item.el.getBoundingClientRect();
          Object.assign(frame.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
        });
        row.addEventListener('pointerleave', () => { frame.style.display = 'none'; });
        return row;
      }));

      note.className = 'note' + (problem ? ' bad' : '');
      note.replaceChildren(...(problem ? [problem] : busy ? [el('span', { className: 'spin' }), busy] : []));
      note.hidden = !problem && !busy;

      const known = picked.filter((i) => i.formats && i.formats.length);
      const tiers = known.length && known.length === picked.length ? new Set(known.flatMap((i) => i.formats.map(tier))) : null;
      const top = tiers ? Math.max(...tiers) : 0;
      const options = ['best', '2160', '1440', '1080', '720', '480'].filter((o) => o === 'best' || (top ? tiers.has(+o) && +o !== top : o === '1080' || o === '720'));
      const shown = [...options, ...SOUNDS];
      const active = shown.includes(format) ? format : 'best';
      const speed = +GM_getValue('speed', 0);
      const total = (o, k) => (picked.length && picked.every((i) => estimate(i, o, k)) ? picked.reduce((a, i) => a + estimate(i, o, k), 0) : 0);
      const cost = (t) => (t ? el('small', { textContent: mb(t) + (speed ? ', ~' + Math.max(1, Math.round(t / speed)).toLocaleString() + ' s' : '') }) : null);
      const chip = (label, on, size, set) => {
        const c = el('button', { type: 'button', className: 'chip' }, label, cost(size));
        c.setAttribute('aria-pressed', String(on));
        c.addEventListener('click', () => { set(); draw(); });
        return c;
      };
      const label = (o) => ({ best: top ? `Best (${top === 2160 ? '4K' : top === 4320 ? '8K' : top + 'p'})` : 'Best', sound: 'Original', m4a: 'M4A', mp3: 'MP3', opus: 'Opus', flac: 'FLAC', wav: 'WAV', 2160: '4K' }[o] || o + 'p');
      const row = (title, list) => el('div', { className: 'group' }, el('div', { className: 'sub', textContent: title }), el('div', { className: 'set' }, ...list));
      const make = (o) => chip(label(o), o === active, total(o, style), () => { format = o; GM_setValue('format', o); });
      const isSound = SOUNDS.includes(active);
      const kinds = (list) => list.map(([k, text]) => chip(text, k === style, total(active, k), () => { style = k; GM_setValue('style', k); }));
      chips.replaceChildren(row('Video', options.map(make)), row('Only sound', SOUNDS.map(make)),
        isSound ? '' : row('File type', kinds([['small', 'Smaller file'], ['plays', 'Plays everywhere']])),
        isSound ? '' : row('Force a codec', kinds(Object.entries(FORCED))),
        el('div', { className: 'sub trade', textContent: tradeOff(known[0], active, style) }));
      chips.hidden = go.hidden = !items.length;
      go.disabled = !picked.length;
      go.textContent = picked.length > 1 ? `Download ${picked.length}` : 'Download';
      go.onclick = () => start(picked, active);
    }

    // ---------- lookups ----------

    function fromProbe(answer, url) {
      return answer.items.map(({ index, info, formats }) => {
        const whole = formats.length > 0; // false for playlist entries, which have their own link
        return { url: whole ? url : info.url || info.webpage_url, index: whole ? index : '', media: info.url, page: info.webpage_url,
          title: info.title || info.id, dur: info.duration, thumb: info.thumbnail || (info.ie_key === 'Youtube' && ID.test(info.id) ? `https://i.ytimg.com/vi/${info.id}/mqdefault.jpg` : ''),
          site: (info.extractor_key || '').replace(/^(Generic|HTML5MediaEmbed)$/, ''), formats };
      });
    }

    // Puts what the site said first and keeps videos only the page knows about.
    function merge(inPage, fromSite) {
      const left = [...inPage];
      for (const s of fromSite) {
        const keys = [s.media, s.page, s.url].filter(Boolean).map(plain);
        let at = left.findIndex((d) => keys.includes(plain(d.url)) || (/^https?:/.test(d.media || '') && keys.includes(plain(d.media))));
        if (at < 0 && fromSite.length === 1 && left.length === 1) at = 0;
        if (at < 0) continue;
        const d = left.splice(at, 1)[0];
        s.el = d.el; s.rank = d.rank; s.thumb = s.thumb || d.thumb; s.dur = s.dur || d.dur;
        if (d.post && !s.site) s.title = d.title; // the post says more than "Page (1)"
      }
      return [...fromSite, ...left];
    }

    function setItems(next) {
      const before = items.filter((i) => chosen.has(idOf(i))).map((i) => i.el).filter(Boolean);
      items = next;
      const ids = new Set(items.map(idOf));
      const keep = new Set([...chosen].filter((c) => ids.has(c)));
      if (touched) for (const i of items) if (i.el && before.includes(i.el)) keep.add(idOf(i));
      if (!touched || !keep.size) {
        keep.clear();
        if (items.length) keep.add(idOf(items.reduce((a, i) => ((i.rank || 0) > (a.rank || 0) ? i : a))));
      }
      chosen = keep;
    }

    async function look(url, list) {
      const mine = ++visit;
      touched = false; problem = '';
      const yt = YT && youTube();
      const here = list ? queueInPage() : videosInPage();
      setItems(here);
      if (list && items.length) takePart(queue);
      busy = items.length ? '' : list ? 'Reading the playlist' : 'Looking for videos';
      // Answers from memory come in a few milliseconds. Say "checking" only when it really takes time.
      const slow = setTimeout(() => {
        if (mine === visit && !busy && !(items[0] && items[0].formats)) { busy = list ? 'Reading the playlist' : 'Checking formats'; draw(); }
      }, 200);
      const mixReady = list && yt.mix && here.length > 1; // the page already knows everything, so nobody is asked
      if (mixReady) busy = '';
      draw();
      if (list) goToCurrent();
      if (mixReady) return clearTimeout(slow);
      try {
        await ready(launch, () => { if (mine === visit) { busy = 'Your browser may ask to open the helper. Tick "Always allow" and click Open.'; draw(); } });
        if (mine !== visit) return;
        poll();
        const answer = await api('/probe', { url, list: list ? 1 : 0 }, 95000);
        if (mine !== visit) return;
        let got = fromProbe(answer, url);
        if (list) {
          const seen = new Set();
          got = got.filter((i) => !seen.has(idOf(i)) && seen.add(idOf(i))); // a playlist can hold the same video twice
          for (const i of got) i.now = !!yt.url && plain(i.url) === plain(yt.url);
          // A very long playlist may not reach the current video. Then your page knows better.
          if (here.length < 2 || !yt.url || got.some((i) => i.now)) {
            const kept = touched && [...chosen];
            setItems(got);
            if (kept) chosen = new Set(kept.filter((c) => items.some((i) => idOf(i) === c)));
            else takePart(queue);
          }
        } else setItems(merge(items, got));
        busy = '';
      } catch (e) {
        if (mine !== visit) return;
        busy = '';
        // A feed page has no video of its own, but its posts do. Then this is not a problem.
        problem = items.length && (!YT || list) && !/helper/i.test(e.message) ? '' : e.message;
      } finally { clearTimeout(slow); }
      draw();
      if (list && !touched) goToCurrent();
    }

    function goToCurrent() {
      const row = rows.children[items.findIndex((i) => i.now)];
      if (row) scroller.scrollTop = row.offsetTop - rows.offsetTop - 60;
    }

    async function start(picked, fmt) {
      if (go.disabled) return;
      go.disabled = true; // until drawn again, so a double click counts once
      const mine = visit;
      problem = '';
      try {
        await ready(launch, () => {});
        await Promise.all(picked.map((i) => api('/start', { url: i.url, index: i.index || '', format: fmt, style, title: i.title || '' })));
        poll(true);
      } catch (e) { if (mine === visit) problem = e.message; }
      if (mine === visit) draw();
      else go.disabled = false;
    }

    // ---------- progress ----------

    const isActive = (j) => !['done', 'error', 'cancelled'].includes(j.state);
    let again = false;

    // One loop per tab. It asks again only after the last answer came, so answers never
    // arrive out of order. It stops completely when nothing is downloading.
    async function poll(force) {
      if (force) again = true;
      if (polling) return;
      polling = true;
      let misses = 0;
      try {
        do {
          again = false;
          try {
            const before = new Map(jobs.map((j) => [j.id, j]));
            jobs = (await api('/jobs')).jobs;
            lastSeen = Date.now();
            misses = 0;
            for (const j of jobs) {
              const old = before.get(j.id);
              if (j.state === 'done' && old && isActive(old) && j.ms.download > 300) GM_setValue('speed', Math.round(j.total / j.ms.download * 1000));
            }
          } catch (e) {
            if (++misses > 3) { jobs = jobs.filter((j) => !isActive(j)); problem = 'The helper stopped. Try the download again.'; if (!panel.hidden) draw(); break; }
          }
          drawJobs();
          if (jobs.some(isActive)) await sleep(panel.hidden ? 1000 : 250);
        } while (again || jobs.some(isActive));
      } finally { polling = false; }
    }

    const act = (path, params) => api(path, params, 120000).then(() => poll(true), (e) => { problem = e.message; draw(); });
    const cards = new Map();

    function card(id) {
      const name = el('div', { className: 'name' });
      const side = el('button', { type: 'button', className: 'link' });
      const fill = el('i');
      const bar = el('div', { className: 'bar' }, fill);
      const sub = el('div', { className: 'sub' });
      const more = el('button', { type: 'button', className: 'link', textContent: 'Update yt-dlp and retry' });
      const c = { node: el('div', { className: 'job' }, el('div', { className: 'top' }, name, side), bar, sub, more), name, side, fill, bar, sub, more, job: null };
      const retry = () => api('/start', { url: c.job.url, index: c.job.index, format: c.job.format, style: c.job.style, title: c.job.title }).then(() => poll(true));
      side.addEventListener('click', () => {
        if (isActive(c.job)) act('/cancel', { id });
        else if (c.job.state === 'done') act('/show', { id });
        else retry().catch((e) => { problem = e.message; draw(); });
      });
      more.addEventListener('click', async () => {
        more.disabled = true; more.textContent = 'Updating yt-dlp';
        try { await api('/update', null, 180000); await retry(); } catch (e) { problem = e.message; draw(); }
        more.disabled = false; more.textContent = 'Update yt-dlp and retry';
      });
      return c;
    }

    // Changes only what is different, so it stays cheap while a download runs.
    function drawJobs() {
      const live = jobs.filter(isActive);
      const all = live.reduce((a, j) => a + (j.state === 'converting' && j.how ? j.part : j.total ? Math.min(1, j.done / j.total) : 0), 0);
      circle.style.display = live.length ? '' : 'none';
      circle.style.strokeDasharray = live.length ? `${Math.max(3, all / live.length * 100)} 100` : '0 100';
      if (panel.hidden) return;
      const seen = new Set();
      for (const j of jobs) {
        seen.add(j.id);
        let c = cards.get(j.id);
        if (!c) { c = card(j.id); cards.set(j.id, c); jobBox.prepend(c.node); }
        c.job = j;
        const share = j.total ? Math.min(1, j.done / j.total) : 0;
        c.name.textContent = j.title || j.url;
        c.side.textContent = isActive(j) ? 'Cancel' : j.state === 'done' ? 'Show in folder' : 'Retry';
        c.bar.hidden = !isActive(j);
        const turning = j.state === 'converting' && j.part > 0;
        c.bar.classList.toggle('busy', isActive(j) && j.state !== 'downloading' && !turning);
        c.fill.style.transform = `scaleX(${turning ? j.part : share})`;
        c.more.hidden = j.state !== 'error';
        const m = j.ms;
        const ours = Math.max(0, m.total - m.site - m.download - m.convert);
        c.sub.textContent = {
          waiting: 'Waiting for its turn', reading: 'Asking the site', starting: 'Starting',
          converting: !j.how ? 'Converting' : j.how === 'copy' ? 'Finishing the file' : `Converting ${Math.floor(j.part * 100)}% on your ${j.how === 'gpu' ? 'graphics card' : 'processor'}` + (j.pace ? ` \u00b7 ${secs(Math.max(0, (1 - j.part) / j.pace))} left` : ''),
          downloading: `${Math.floor(share * 100)}% of ${mb(j.total)}` + (j.speed ? ` \u00b7 ${mb(j.speed)}/s \u00b7 ${secs(Math.max(0, (j.total - j.done) / j.speed))} left` : ''),
          done: j.had ? 'You already had this file' : `Done in ${secs(m.total / 1000)}. Site ${secs(m.site / 1000)}, download ${secs(m.download / 1000)}, convert ${secs(m.convert / 1000)}, this tool ${secs(ours / 1000)}`,
          cancelled: 'Cancelled', error: j.error,
        }[j.state] || j.state;
      }
      for (const [id, c] of cards) if (!seen.has(id)) { c.node.remove(); cards.delete(id); }
    }

    // ---------- open and close ----------

    const pageLink = () => { const yt = YT && youTube(); return yt ? yt.url || yt.list : location.href.split('#')[0]; };
    const isList = () => { const yt = YT && youTube(); return !!yt && !yt.url; };

    function open() {
      panel.hidden = false;
      main.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', outside, true);
      drawJobs();
      look(pageLink(), isList());
    }
    function close() {
      if (panel.hidden) return;
      visit++; // drop answers that are still on their way
      panel.hidden = true;
      frame.style.display = 'none';
      main.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
    }
    function outside(e) { if (!e.composedPath().includes(host)) close(); }

    main.addEventListener('click', () => (panel.hidden ? open() : close()));
    // If the helper is already awake, ask the site while your mouse is still on its way.
    main.addEventListener('pointerenter', () => { if (panel.hidden && Date.now() - lastSeen < 300000) api('/probe', { url: pageLink(), list: isList() ? 1 : 0 }, 95000).catch(() => {}); });
    host.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { close(); main.focus(); } });
    listLink.addEventListener('click', () => {
      if (items.length < 2) return look(youTube().list, true);
      touched = true;
      chosen = new Set(chosen.size === items.length ? [] : items.map(idOf));
      draw();
    });
    clear.addEventListener('click', () => act('/clear'));
    hide.addEventListener('click', () => { GM_setValue('hidden', [...GM_getValue('hidden', []), HOST]); close(); host.hidden = true; });

    return { host, open, close };
  }

  // ---------- what runs on every page ----------

  // On YouTube the button lives in the top bar.
  if (YT) {
    const refresh = () => {
      const want = !!youTube();
      if (!ui && !want) return;
      const { host, close } = getUi();
      if (!host.isConnected) place();
      if (refresh.last !== location.href) close();
      refresh.last = location.href;
      host.hidden = !want;
    };
    let tries = 0, waiting = false;
    const place = () => {
      const { host } = getUi();
      const bar = document.querySelector('ytd-masthead #end, ytmusic-nav-bar #right-content');
      if (bar) bar.prepend(host);
      else if (++tries < 40) { if (!waiting) { waiting = true; setTimeout(() => { waiting = false; if (!host.isConnected) place(); }, 250); } }
      else if (document.body) { host.classList.add('float'); document.body.append(host); }
    };
    if (window.navigation) navigation.addEventListener('currententrychange', refresh);
    document.addEventListener('yt-navigate-finish', refresh);
    refresh();
    return;
  }

  // On other sites it appears only when a real video loads. No scanning and no timers.
  const show = () => {
    const { host } = getUi();
    if (!host.isConnected) { host.classList.add('float'); (document.body || document.documentElement).append(host); }
    host.hidden = false;
  };
  const stop = () => { for (const t of ['loadedmetadata', 'load']) document.removeEventListener(t, notice, true); };
  function notice(e) {
    const n = e.target;
    const video = n.tagName === 'VIDEO' && n.clientWidth >= 200 && !(n.muted && n.loop && !n.controls); // skips silent background loops
    if (!video && !(n.tagName === 'IFRAME' && EMBED.test(n.src))) return;
    stop();
    if (!GM_getValue('hidden', []).includes(HOST)) show();
  }
  for (const t of ['loadedmetadata', 'load']) document.addEventListener(t, notice, true);
  GM_registerMenuCommand('Download from this page', () => { show(); getUi().open(); });

  // The setup page waits for this hello.
  if (HOST === '127.0.0.1' && location.port === '47813') ping(3000).catch(() => {});
})();
'@
$Page = @'
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>YT Download setup</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #141414; color: #f1f1f1; font: 16px/1.5 system-ui, sans-serif }
  main { max-width: 480px; padding: 24px }
  h1 { font-size: 24px; margin: 0 0 6px }
  p, li { color: #bbb; margin: 8px 0 }
  ul { padding-left: 20px }
  code { background: #2a2a2a; padding: 1px 6px; border-radius: 6px; color: #f1f1f1; user-select: all }
  .go { display: inline-block; margin: 14px 0; padding: 12px 20px; border-radius: 12px; background: #7c5cff; color: #fff; text-decoration: none; font-weight: 600 }
  button { all: unset; cursor: pointer; color: #6fd9cf }
  button:hover { text-decoration: underline }
  a:focus-visible, button:focus-visible { outline: 2px solid #19c8b9; outline-offset: 2px }
  .box { margin-top: 18px; padding: 12px 14px; border-radius: 12px; background: #222 }
  #done { background: #123b37; color: #7ff0e2 }
  [hidden] { display: none !important }
</style>
<main>
  <section id="missing" hidden>
    <h1>First, get OrangeMonkey</h1>
    <p>The button needs a script manager, and <span class="browser">this browser</span> has none yet. This page goes on by itself when you have added it.</p>
    <p id="other" hidden></p>
    <a class="go" id="get" target="_blank" rel="noreferrer" href="https://chromewebstore.google.com/detail/orangemonkey/ekmeppjgajofkpiofbebgcbohbmfldaf">Get OrangeMonkey</a>
    <p>Tampermonkey works too. <button id="have">I already have one</button></p>
  </section>

  <section id="add" hidden>
    <h1 id="title">One last step</h1>
    <p id="found" hidden></p>
    <p>Add the button to <span class="manager">OrangeMonkey</span>.</p>
    <a class="go" id="install" href="YT-Download-Button.user.js">Add to <span class="manager">OrangeMonkey</span></a>
    <p>If you see code instead of an install page, come back and <button id="copy">copy the script</button>. Then paste it into a new script and save.</p>
    <div class="box" id="wait">Come back to this page after you install it. It checks the connection by itself.</div>
    <div class="box" id="stuck" hidden>
      Not connected yet. The usual reasons:
      <ul>
        <li><b>Allow User Scripts is off.</b> It starts off in a new script manager. Open <code><span class="scheme">chrome</span>://extensions</code>, click Details on <span class="manager">OrangeMonkey</span> and turn it on.</li>
        <li><b>Another profile.</b> <span id="where"></span> The profile of this window is under Profile Path in <code><span class="scheme">chrome</span>://version</code>.</li>
        <li><b>The script is off or was not saved.</b> Open <span class="manager">OrangeMonkey</span> and look for YT Download Button.</li>
      </ul>
      Then <button id="again">check again</button>.
    </div>
  </section>

  <div class="box" id="done" hidden>Connected. Open any video and click the new icon. You can close this page.
    <p id="twice" hidden>You had an older button. If your script manager now shows two called YT Download Button, delete the one with the lower version.</p>
  </div>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  // Private windows can refuse to remember things. The page works without it.
  const memory = { get(k) { try { return sessionStorage.getItem(k); } catch { return null; } }, set(k, v) { try { sessionStorage.setItem(k, v); } catch { /* not needed */ } } };
  const opened = Date.now();

  // Which browser this is. Empty when it cannot be known for sure: then the page never claims that something is missing.
  function thisBrowser(browsers) {
    const agent = navigator.userAgent;
    const brands = ((navigator.userAgentData || {}).brands || []).map((b) => b.brand).join();
    if (navigator.brave) return 'Brave';
    if (/Edg\//.test(agent)) return 'Edge';
    if (/OPR\//.test(agent)) return browsers.includes('Opera') && browsers.includes('Opera GX') ? '' : browsers.includes('Opera GX') ? 'Opera GX' : 'Opera';
    if (/Vivaldi/.test(agent + brands)) return 'Vivaldi';
    // Vivaldi and Arc say that they are Chrome
    if (/Google Chrome/.test(brands)) return browsers.includes('Vivaldi') || browsers.includes('Arc') ? '' : 'Chrome';
    return '';
  }
  const SCHEME = { Brave: 'brave', Edge: 'edge', Vivaldi: 'vivaldi', Opera: 'opera', 'Opera GX': 'opera' };

  function draw({ button, browsers, managers }) {
    if (button === 'old') memory.set('old', '1');
    if (button === 'yes') { $('twice').hidden = !memory.get('old'); for (const id of ['missing', 'add']) $(id).hidden = true; $('done').hidden = false; return true; }
    const here = thisBrowser(browsers);
    const isHere = (b) => b === here || (here === 'Brave' && b.startsWith('Brave ')); // Beta and Nightly look the same from in here
    const mine = here ? managers.filter((m) => isHere(m.browser)) : managers;
    const none = !!here && browsers.some(isHere) && !mine.length && !memory.get('have');
    const list = (all) => all.map((m) => `${m.name} in ${m.browser} (${m.profile})`).join(', ');
    for (const n of document.querySelectorAll('.browser')) n.textContent = here || 'this browser';
    for (const n of document.querySelectorAll('.scheme')) n.textContent = SCHEME[here] || 'chrome';
    $('other').hidden = !managers.length;
    $('other').textContent = `You do have ${list(managers)}. You can also open this page there.`;
    $('missing').hidden = !none;
    $('add').hidden = none;
    const names = [...new Set(mine.map((m) => m.name))];
    for (const n of document.querySelectorAll('.manager')) n.textContent = names.length === 1 ? names[0] : names.length ? 'your script manager' : 'OrangeMonkey';
    const places = list(mine);
    $('found').hidden = !places;
    $('found').textContent = `Found ${places}.`;
    $('where').textContent = places ? `You have ${places}.` : 'The script manager must be in the profile you are using now.';
    if (button === 'old') $('title').textContent = 'Update the button';
    const stuck = memory.get('clicked') && Date.now() - opened > 3000;
    $('stuck').hidden = !stuck;
    $('wait').hidden = !!stuck;
    return false;
  }

  (async function check() {
    for (;;) {
      try { if (draw(await (await fetch('status')).json())) return; } catch { /* the helper sleeps or restarts */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
  })();

  $('have').onclick = () => { memory.set('have', '1'); $('missing').hidden = true; $('add').hidden = false; };
  $('install').onclick = () => memory.set('clicked', '1');
  $('again').onclick = () => location.reload();
  $('copy').onclick = async (e) => {
    memory.set('clicked', '1');
    await navigator.clipboard.writeText(await (await fetch('YT-Download-Button.user.js')).text());
    e.target.textContent = 'copied';
  };
  // A new script only runs in a page that loads after it was installed
  document.addEventListener('visibilitychange', () => { if (!document.hidden && memory.get('clicked') && $('done').hidden) location.reload(); });
</script>
</html>
'@
Save 'helper.cs' $Source
Save 'button.js' $Button
Save 'setup.html' $Page

# The secret key stops websites from talking to the helper. It stays the same when you update.
if (-not (Test-Path -LiteralPath (Join-Path $Dir 'key.txt'))) {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    Save 'key.txt' ([BitConverter]::ToString($bytes).Replace('-', '').ToLower())
}

# csc.exe is the C# compiler that comes with Windows
$csc = @('Framework64', 'Framework') | ForEach-Object { Join-Path $env:SystemRoot "Microsoft.NET\$_\v4.0.30319\csc.exe" } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) { Fail 'The Windows C# compiler was not found. Tell Claude about this message.' }
$log = & $csc /nologo /optimize /target:winexe "/out:$Exe" /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll (Join-Path $Dir 'helper.cs')
if ($LASTEXITCODE -ne 0) { $log | Select-Object -First 8 | Out-Host; Fail 'The helper could not be built. Send the text above to Claude.' }

Step 'Downloading the newest yt-dlp and checking it'
$out = Join-Path $Dir 'update.txt'
$job = Start-Process -FilePath $Exe -ArgumentList '--update' -Wait -PassThru -RedirectStandardOutput $out
if ($job.ExitCode -ne 0) { Fail (Get-Content -Raw -LiteralPath $out) }
Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue

# The first version installed yt-dlp with winget. This version has its own copy in its own folder.
Remove-Extra 'yt-dlp.yt-dlp' 'The first version installed a separate yt-dlp. This version does not use it. Say n if you use the yt-dlp command yourself.'

# Still needed. Installed only when missing, and checked last in case the step above changed something.
Update-Path
foreach ($need in @(@('ffmpeg', 'yt-dlp.FFmpeg', 'FFmpeg, to join and convert files'), @('deno', 'DenoLand.Deno', 'Deno, which YouTube downloads need'))) {
    if (-not (Get-Command $need[0] -ErrorAction SilentlyContinue)) {
        Step "Installing $($need[2])"
        winget install --source winget --id $need[1] --exact | Out-Host
        Update-Path
        if (-not (Get-Command $need[0] -ErrorAction SilentlyContinue)) { Fail "$($need[1]) was not installed. Run this file again." }
    }
}

Step 'Connecting the button'
New-Item -Path "$Key\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $Key -Name '(default)' -Value 'URL:YT Download'
Set-ItemProperty -Path $Key -Name 'URL Protocol' -Value ''
Set-ItemProperty -Path "$Key\shell\open\command" -Name '(default)' -Value ('"{0}" "%1"' -f $Exe)
Remove-Item -LiteralPath (Join-Path $Dir 'YT Download.ps1') -Force -ErrorAction SilentlyContinue

Step 'Looking for OrangeMonkey'
Start-Process -FilePath $Exe -ArgumentList '--managers' -Wait -RedirectStandardOutput $out
Write-Host "  $((Get-Content -Raw -LiteralPath $out).Trim())"
Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue

Start-Process -FilePath $Exe -ArgumentList '--setup'
Write-Host "`n  Done. Finish in the browser page that just opened." -ForegroundColor Green
Read-Host '  Press Enter to close'
