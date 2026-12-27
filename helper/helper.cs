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
    const string Version = "3.3.1";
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
        Environment.CurrentDirectory = dir; // Windows locks the folder a program was started from, and that can be the unpacked zip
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
