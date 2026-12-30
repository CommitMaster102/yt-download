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
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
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

// The window of Windows that chooses a folder or a file. Only the methods up to the last one we use are listed, in the order Windows has them.
[ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileDialog
{
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(uint count, IntPtr types);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem folder);
    void SetFolder(IShellItem folder);
    void GetFolder(out IShellItem folder);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
    void GetResult(out IShellItem item);
}

[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItem
{
    void BindToHandler(IntPtr context, ref Guid handler, ref Guid id, out IntPtr result);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string name);
}

static class PathWindow
{
    [StructLayout(LayoutKind.Sequential)] struct Box { public int Left, Top, Right, Bottom; }
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)] static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid id, out IShellItem item);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint more, string kind, string title, uint style, int x, int y, int width, int height, IntPtr owner, IntPtr menu, IntPtr program, IntPtr extra);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Box box);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr process);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool on);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    // Returns an empty text when it was closed without a choice.
    public static string Open(string title, string start, bool file)
    {
        try { SetThreadDpiAwarenessContext((IntPtr)(-4)); } catch (EntryPointNotFoundException) { } // sharp text on any screen
        // Windows opens the window of a program in the background behind the browser. An owner that is always on top, in the
        // middle of the browser and without a size, brings it to the front.
        IntPtr browser = GetForegroundWindow(); Box b; GetWindowRect(browser, out b);
        IntPtr owner = CreateWindowEx(0x88, "Static", title, 0x90000000, (b.Left + b.Right) / 2, (b.Top + b.Bottom) / 2, 0, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        uint other = GetWindowThreadProcessId(browser, IntPtr.Zero), mine = GetCurrentThreadId();
        bool joined = other != 0 && other != mine && AttachThreadInput(mine, other, true); // without this Windows does not let it have the keyboard
        SetForegroundWindow(owner);
        if (joined) AttachThreadInput(mine, other, false);
        try
        {
            IFileDialog d = (IFileDialog)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")));
            d.SetOptions((file ? 0x1000u : 0x20u) | 0x40 | 0x800 | 0x8); // files or folders, only real ones, that exist, and leave our working folder alone
            d.SetTitle(title);
            Guid id = typeof(IShellItem).GUID; IShellItem item;
            SHCreateItemFromParsingName(start, IntPtr.Zero, ref id, out item);
            d.SetFolder(item);
            int code = d.Show(owner);
            if (code == unchecked((int)0x800704C7)) return ""; // cancelled
            Marshal.ThrowExceptionForHR(code);
            string path; d.GetResult(out item); item.GetDisplayName(0x80058000, out path);
            return path;
        }
        finally { DestroyWindow(owner); }
    }
}

static class App
{
    const int Port = 47813;
    const int ProbeKeep = 20; // small on purpose: about 4 KB of memory and one small file each
    const string Version = "3.5.3";
    const string GitHub = "https://github.com/", Api = "https://api.github.com/repos/";
    const string Tool = "CommitMaster102/yt-download", Engine = "yt-dlp/yt-dlp", ToolZip = "yt-download.zip";
    const string Release = GitHub + Engine + "/releases/latest/download/";
    static readonly TimeSpan IdleLimit = TimeSpan.FromMinutes(5);
    static readonly TimeSpan ListLimit = TimeSpan.FromSeconds(60); // a feed can go on forever, so reading ends when no button asks for more
    static readonly TimeSpan ProbeLife = TimeSpan.FromMinutes(60);
    static readonly bool Windows = Path.DirectorySeparatorChar == '\\';
    static readonly string Me = System.Reflection.Assembly.GetExecutingAssembly().Location;

    // Everything shared is read and written only while holding Gate.
    // A job's own fields are read and written only while holding that job.
    // Lock order is always Gate first, then job, so they cannot block each other.
    static readonly object Gate = new object();
    static readonly Dictionary<string, Probe> Probes = new Dictionary<string, Probe>();
    static readonly List<Job> Jobs = new List<Job>();
    static readonly SemaphoreSlim Converters = new SemaphoreSlim(2);
    static readonly Dictionary<string, Lazy<bool>> Gpu = new Dictionary<string, Lazy<bool>>();
    static readonly object MoveGate = new object();
    static readonly object UpdateGate = new object(), PointerGate = new object(), FolderGate = new object(), ListGate = new object(), StepGate = new object();
    static int nextJob = 1, openRequests;
    static int downloading, converting; // how many downloads ask the site, and how many wait for FFmpeg or use it
    static int forgotten; // finished downloads that are not in the list anymore
    static long probeClock;
    static bool closing;
    static bool restarting; // the new version waits, so no more downloads start here
    static TcpListener listener;
    static DateTime lastUse = DateTime.UtcNow;

    static string dir, cache, token, setupPath;
    static string paired = "no"; // "old": a button of another version answered, "yes": this version did
    static string picking = "", pickProblem = ""; // the folder that the open window is for, and what went wrong with the last one. Guarded by FolderGate.

    static string step = "", trouble = ""; // what an update does now, and what went wrong with it. Guarded by StepGate, like the next one.
    static Task looking;

    class Item { public string Index, Info, Formats; public List<string> Subs, Auto; }

    class Probe
    {
        public Task<Probe> Done;
        public int Users = 1; // its own lookup counts as a user until it ends. Guarded by Gate.
        public bool Dropped;
        public long At2; // when it was last used
        public DateTime At = DateTime.UtcNow;
        public List<Item> Items = new List<Item>();
        public string Folder, Error, Cut; // Cut says why only the first videos of a playlist are here
        public bool Login; // it did not work without your login
        public int Waiting; // requests that wait for an answer. Guarded by Items, like the next one.
        public DateTime Asked = DateTime.UtcNow; // when the last answer was given
        public long Ms;
    }

    // What the button asks for. A button that is older or wants nothing special leaves out everything after the title.
    static readonly string[] Asked = { "url", "index", "format", "style", "title", "from", "to", "subs", "beside", "cover", "chapters" };

    class Job
    {
        public int Id;
        public Dictionary<string, string> Asked;
        public string Url, Index, Format, Style, Title, State = "waiting", File = "", Error = "", How = "", Missing = "", Note = "";
        public double From, To; // the part to take, in seconds. A `To` of 0 is the end of the video
        public double Part, Pace;
        public double Base, Done, Total, Speed;
        public long SiteMs, StartMs, DownloadMs, ConvertMs, TotalMs;
        public bool Cancelled, Had;
        public Process Proc;
        public string Temp = "", Source = ""; // the folder with its files until it is done, and which file of the site they come from
        public double Best, Stopped; // the most that arrived so far, and since when it waits for Continue, in seconds since 1970
        public int Tries; // runs in a row that brought nothing new
        public bool Resumed, Skip, Over; // it went on from its files, it may leave out pieces that the site does not have, and it already started over
        public bool Ended { get { return State == "done" || State == "error" || State == "cancelled"; } }
        public bool Active { get { return !Ended && State != "interrupted"; } }
    }

    // Why a download stops before its end while its files stay. When the connection is lost it goes on by itself, otherwise you decide.
    class Pause : Exception
    {
        public bool Lost;
        public Pause(string why, bool lost) : base(why) { Lost = lost; }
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
        if (args.Length > 0 && args[0] == "--clean") // for the setup, before it removes everything
        {
            ReadList(false);
            for (int i = 0; RemoveOld(TimeSpan.Zero) && i < 20; i++) Thread.Sleep(500); // nobody tries again later, so it waits for an antivirus
            return 0;
        }
        if (args.Length > 0 && args[0] == "--version") { Console.WriteLine(Version); return 0; } // an older helper asks this before it lets us take its place
        bool updated = args.Length > 0 && args[0] == "--updated"; // and then it starts us with this

        // Only one process can own the port, so this also stops two helpers from running at once.
        listener = new TcpListener(IPAddress.Loopback, Port);
        if (Windows) listener.ExclusiveAddressUse = true;
        for (int i = 0; ; i++)
            try { listener.Start(64); break; }
            catch (SocketException) { if (i == (updated ? 100 : 5)) return 0; Thread.Sleep(100); } // the port of a helper that just ended needs a moment

        try { if (Directory.Exists(cache)) Directory.Delete(cache, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        Directory.CreateDirectory(cache);
        RemoveLeftovers();
        token = File.ReadAllText(Path.Combine(dir, "key.txt")).Trim();
        ReadList(updated);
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

        // yt-dlp copies the login of a browser there, and nothing of it may stay when it is ended. Only now, or a browser that was started above would have it too.
        Environment.SetEnvironmentVariable("TMPDIR", cache);
        Next(); // after an update the queue goes on by itself
        using (new Timer(delegate { CloseIfIdle(); }, null, 15000, 15000))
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
        RemoveFolder(cache);
        if (restarting)
        {
            for (int i = 0; i < 40 && openRequests > 0; i++) Thread.Sleep(50); // the last answers are still on their way
            Process.Start(new ProcessStartInfo(Me, "--updated") { UseShellExecute = false });
        }
        return 0;
    }

    static void CloseIfIdle()
    {
        if (DateTime.UtcNow - cleaned > TimeSpan.FromDays(1)) { cleaned = DateTime.UtcNow; try { RemoveOld(TimeSpan.FromDays(7)); } catch (Exception) { } } // tomorrow it tries again
        lock (StepGate) if (step != "") return;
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
                    if (method != "POST" || token == "" || !SameText(key ?? "", token)) { code = 403; text = "{}"; } // an empty key.txt must not let everyone in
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
                    Probe p = GetProbe(CheckUrl(Get(f, "url")), Get(f, "list") == "1");
                    int from; List<Item> items;
                    lock (p.Items) p.Waiting++;
                    try { if (int.TryParse(Get(f, "from"), out from) && from >= 0) WaitForMore(p, from); else p.Done.Wait(); }
                    finally { lock (p.Items) { p.Waiting--; p.Asked = DateTime.UtcNow; } }
                    bool ended = p.Done.IsCompleted; // before the videos, so that none is missed
                    if (ended && p.Error != null) return "{\"ok\":false,\"error\":" + J(p.Error) + ",\"ms\":" + p.Ms + "}";
                    bool more;
                    lock (p.Items) { from = Math.Min(from, p.Items.Count); items = p.Items.GetRange(from, Math.Min(1000, p.Items.Count - from)); more = !ended || from + items.Count < p.Items.Count; }
                    StringBuilder b = new StringBuilder("{\"ok\":true,\"ms\":" + p.Ms + ",\"more\":" + (more ? "true" : "false") + ",\"cut\":" + J(more ? "" : p.Cut) + ",\"items\":[");
                    for (int i = 0; i < items.Count; i++)
                        b.Append(i > 0 ? "," : "").Append("{\"index\":").Append(J(items[i].Index)).Append(",\"info\":")
                         .Append(items[i].Info).Append(",\"formats\":").Append(items[i].Formats)
                         .Append(",\"subs\":").Append(J(items[i].Subs)).Append(",\"auto\":").Append(J(items[i].Auto)).Append('}');
                    return b.Append("]}").ToString();
                }
            case "/start": return "{\"ok\":true,\"id\":" + StartJob(f) + "}";
            case "/jobs": return ListJobs();
            case "/continue": Continue(Which(f)); return "{\"ok\":true}";
            case "/cancel": Cancel(Which(f), Get(f, "id") == "all"); return "{\"ok\":true}";
            case "/clear":
                lock (Gate) { Jobs.RemoveAll(delegate(Job j) { lock (j) return j.Ended; }); forgotten = 0; }
                return "{\"ok\":true}";
            case "/show": Show(Get(f, "id")); return "{\"ok\":true}";
            case "/settings": return Settings(f);
            case "/update":
                {
                    if (Get(f, "do") != "") return Updates(Get(f, "do"));
                    string problem = Update(); // a button from before 3.5.0 waits for this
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
        string host = u.Host.Trim('[', ']').TrimEnd('.').ToLowerInvariant(); // "localhost." is the same as "localhost"
        bool local = u.IsLoopback || host.EndsWith(".local", StringComparison.Ordinal) || host.EndsWith(".localhost", StringComparison.Ordinal) || host.IndexOf('.') < 0 && u.HostNameType == UriHostNameType.Dns;
        if (IPAddress.TryParse(host, out ip))
        {
            byte[] a = ip.GetAddressBytes();
            local = local || a.Length == 16 || a[0] == 0 || a[0] == 10 || a[0] == 127 || a[0] == 169 && a[1] == 254 ||
                a[0] == 172 && a[1] >= 16 && a[1] <= 31 || a[0] == 192 && a[1] == 168 || a[0] == 100 && a[1] >= 64 && a[1] <= 127;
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
                bool failed = p.Done.IsCompleted && (p.Error != null || p.Cut != null);
                if (!failed && DateTime.UtcNow - p.At < ProbeLife) { p.At2 = ++probeClock; return p; }
                Drop(key, p);
            }
            // A playlist can have thousands of videos, so only the newest one is remembered
            if (list) foreach (string k in new List<string>(Probes.Keys)) if (k.StartsWith("L ", StringComparison.Ordinal) && Probes[k].Done.IsCompleted) Drop(k, Probes[k]);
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
        AskSite(p, url, list);
        if (p.Error != null)
        {
            string said = p.Error;
            Dictionary<string, string> chosen = ReadSettings();
            bool closed = NeedsLogin(said), allowed = Get(chosen, "login") != "";
            p.Error = WithoutAdvice(said);
            if (closed && allowed && Get(chosen, "from") != "")
            {
                p.Error = null; p.Login = true;
                AskSite(p, url, list);
                if (p.Error != null) p.Error = "With your login: " + WithoutAdvice(p.Error);
            }
            else if (closed && allowed) p.Error = p.Error.TrimEnd('.') + ". To try it with your login, choose where that comes from in the settings";
            else if (closed && (said.Contains("--cookies") || !said.Contains("HTTP Error"))) // an HTTP error can have many reasons
                p.Error = p.Error.TrimEnd('.') + ". You can allow your login for such videos in the settings";
        }
        p.Ms = w.ElapsedMilliseconds;
        lock (Gate) LetGo(p);
    }

    static void AskSite(Probe p, string url, bool list)
    {
        string login = "";
        try
        {
            Directory.CreateDirectory(p.Folder);
            bool mix = url.IndexOf("list=RD", StringComparison.Ordinal) >= 0;
            List<string> a = new List<string> {
                "--ignore-config", "--encoding", "utf-8", "--no-warnings", "--flat-playlist",
                list ? "--yes-playlist" : "--no-playlist", "--playlist-items", list ? (mix ? "1:25" : "1:") : "1:50",
                "--socket-timeout", "15", "--no-simulate", "--skip-download", "--write-info-json", "--no-write-playlist-metafiles",
                // Splits YouTube files into pieces, so several can download at once
                "--extractor-args", "youtube:formats=dashy",
                "-o", "infojson:" + p.Folder.Replace("%", "%%") + Path.DirectorySeparatorChar + "%(video_autonumber)s.%(ext)s",
                "--print", "%(video_autonumber)s\t%(.{id,title,duration,thumbnail,webpage_url,url,ie_key,extractor_key,live_status,playlist_count})j\t" +
                    "%(formats.:.{height,width,fps,ext,filesize,filesize_approx,vcodec,acodec})j\t%(subtitles)l\t%(automatic_captions)l",
                "--", url };
            if (list) a.Insert(0, "--lazy-playlist"); // gives each video as soon as it is known. A playlist never ends for some channels.
            if (p.Login) a.InsertRange(0, LoginArgs(p, out login));
            StringBuilder err = new StringBuilder();
            using (Process proc = Launch(a))
            {
                proc.OutputDataReceived += Safely(proc, err, delegate(object o, DataReceivedEventArgs e)
                {
                    if (e.Data == null) return;
                    string[] c = e.Data.Split('\t');
                    if (c.Length != 5 || !c[1].StartsWith("{", StringComparison.Ordinal)) return;
                    List<string> auto = Names(c[4]);
                    // YouTube translates its automatic subtitles into every language. Only the ones of the spoken language are useful.
                    if (auto.Exists(IsOriginal)) auto = auto.FindAll(IsOriginal);
                    lock (p.Items) p.Items.Add(new Item { Index = c[0], Info = c[1], Formats = c[2].StartsWith("[", StringComparison.Ordinal) ? c[2] : "[]", Subs = Names(c[3]), Auto = auto });
                });
                proc.ErrorDataReceived += delegate(object o, DataReceivedEventArgs e) { lock (err) if (e.Data != null && err.Length < 4000) err.AppendLine(e.Data); };
                proc.BeginOutputReadLine(); proc.BeginErrorReadLine();
                DateTime news = DateTime.UtcNow;
                for (int had = 0; !proc.WaitForExit(1000); )
                    lock (p.Items)
                    {
                        if (p.Items.Count > had) { had = p.Items.Count; news = DateTime.UtcNow; } // a long playlist still arrives
                        string why = DateTime.UtcNow - news > TimeSpan.FromSeconds(90) ? "The site took more than 90 seconds to answer"
                            : list && p.Waiting == 0 && DateTime.UtcNow - p.Asked > ListLimit ? "Nobody waited for the rest" : null;
                        if (why != null) { KillTree(proc); throw new Exception(why); }
                    }
                proc.WaitForExit(); // also waits until all output was read
                if (p.Items.Count == 0) p.Error = CleanError(err.ToString(), "No video found on this page");
                else if (list && proc.ExitCode != 0) p.Cut = CleanError(err.ToString(), "The site stopped answering");
            }
        }
        catch (Exception e) { if (list && p.Items.Count > 0) p.Cut = e.Message; else p.Error = e.Message; }
        finally { RemoveFile(login); }
    }

    static void RemoveFile(string path)
    {
        try { if (path != "") File.Delete(path); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    // ---------- login ----------

    // Sites say it in many ways. It decides only whether your login is tried, and only when you switched that on.
    static bool NeedsLogin(string error)
    {
        string words = Regex.Replace(error, @"https?://\S+", ""); // a link can hold such a word too
        return !IsLost(error) && Regex.IsMatch(words, "--cookies|sign in|log-?in|logged|log in|members|private|registered|subscri|authenticat|HTTP Error 40[13]", RegexOptions.IgnoreCase);
    }

    static string WithoutAdvice(string error) { return Regex.Replace(error, @"\.? *Use --.*", ""); } // yt-dlp's advice is for its own command line

    // The browsers here whose login yt-dlp can read. On Windows the others lock it with a key that only they can use (yt-dlp issue 10927).
    // Only looks whether the folder exists. helper.py has the list for Mac and Linux.
    static List<string> LoginBrowsers()
    {
        List<string> found = new List<string>();
        foreach (string[] place in new[] { new[] { "APPDATA", @"Mozilla\Firefox\Profiles" }, new[] { "LOCALAPPDATA", @"Packages\Mozilla.Firefox_n80bbvh6b1yt2\LocalCache\Roaming\Mozilla\Firefox\Profiles" } })
            if (found.Count == 0 && Directory.Exists(Path.Combine(Environment.GetEnvironmentVariable(place[0]) ?? "", place[1]))) found.Add("Firefox");
        return found;
    }

    // yt-dlp also writes into the file that it gets. So it gets a copy, and the file that you chose never changes. Delete the copy when yt-dlp has ended.
    static string[] LoginArgs(Probe p, out string copy)
    {
        copy = "";
        Dictionary<string, string> now = ReadSettings();
        string from = Get(now, "from"), file = Get(now, "cookies");
        if (from != "file") return new[] { "--cookies-from-browser", from };
        if (!File.Exists(file)) throw new Exception("The file " + file + " is gone. Choose another one in the settings");
        copy = Path.Combine(p.Folder, "login-" + RandomHex(6));
        File.WriteAllBytes(copy, File.ReadAllBytes(file)); // File.Copy also copies the write protection, and then nobody could delete it
        return new[] { "--cookies", copy.Substring(dir.Length) }; // without our folder, because yt-dlp replaces %NAME% in a path
    }

    // What a site answered to your login holds it too, and yt-dlp would send it again. So these answers go when you change the login or switch it off.
    static void ForgetLogins()
    {
        lock (Gate) foreach (string k in new List<string>(Probes.Keys)) if (Probes[k].Login) Drop(k, Probes[k]);
    }

    // Until there are videos after the first `from`, or the lookup ended. Not longer than 20 seconds, because Chrome ends an extension
    // that waits 30 seconds for an answer. The button asks again.
    static void WaitForMore(Probe p, int from)
    {
        int last = -1;
        for (int i = 0; i < 400 && !p.Done.Wait(50); i++)
        {
            int count; lock (p.Items) count = p.Items.Count;
            if (count > from && (count == last || count >= from + 500)) return; // a site gives about 100 at once
            last = count;
        }
    }

    static bool IsOriginal(string name) { return name.EndsWith("-orig", StringComparison.Ordinal); }

    static List<string> Names(string text)
    {
        return new List<string>(text.Split(new[] { ", " }, StringSplitOptions.RemoveEmptyEntries)).FindAll(delegate(string k)
        {
            return Regex.IsMatch(k, @"^[\w-]+$") && k != "NA" && k != "live_chat" && k != "rechat";
        });
    }

    // ---------- downloading ----------

    // One download, or with "items" many of them with the same choices: [["link", "index", "title"], ...]
    static int StartJob(Dictionary<string, string> f)
    {
        Dictionary<string, string> asked = new Dictionary<string, string>();
        foreach (string k in Asked) asked[k] = Get(f, k);
        if (asked["style"] != "plays" && !IsForced(asked["style"])) asked["style"] = "small";
        string format = asked["format"], from = asked["from"], to = asked["to"];
        int height;
        if (!IsSound(format) && format != "best" && !(int.TryParse(format, out height) && height >= 144 && height <= 4320))
            throw new Exception("Unknown format");
        const string time = @"^([0-9]{1,6}(\.[0-9]{1,3})?)?$";
        if (!Regex.IsMatch(from, time) || !Regex.IsMatch(to, time) || to != "" && Num(to) <= Num(from)) throw new Exception("The end of the part has to be after its start");
        if (!Regex.IsMatch(asked["subs"], "^([A-Za-z0-9_-]{1,40}(,[A-Za-z0-9_-]{1,40}){0,99})?$")) throw new Exception("Unknown subtitles");

        bool one = Get(f, "items") == "";
        List<string[]> items = one ? new List<string[]> { new[] { asked["url"], asked["index"], asked["title"] } } : new JavaScriptSerializer().Deserialize<List<string[]>>(f["items"]);
        List<Job> added = new List<Job>(), known = new List<Job>();
        int first = 0;
        lock (Gate)
        {
            Dictionary<string, Job> open = new Dictionary<string, Job>();
            foreach (Job j in Jobs) lock (j) if (!j.Ended) open[Same(j.Asked)] = j;
            foreach (string[] item in items)
            {
                string problem = "";
                Dictionary<string, string> mine = new Dictionary<string, string>(asked);
                mine["url"] = item[0] ?? ""; mine["index"] = item[1] ?? ""; mine["title"] = OneLine(item[2] ?? "");
                try
                {
                    mine["url"] = CheckUrl(mine["url"]);
                    if (!Regex.IsMatch(mine["index"], "^[0-9]{0,6}$")) throw new Exception("Unknown video");
                }
                catch (Exception e) { if (one) throw; problem = e.Message; } // one bad link must not stop a playlist
                Job job;
                if (open.TryGetValue(Same(mine), out job)) known.Add(job); // a double click must not download the same thing twice
                else
                {
                    job = NewJob(nextJob++, mine);
                    Jobs.Add(job);
                    if (problem != "") { job.State = "error"; job.Error = problem; }
                    else { added.Add(job); open[Same(mine)] = job; }
                }
                if (first == 0) first = job.Id;
            }
        }
        AddToList(added, false);
        Continue(known);
        Next();
        return first;
    }

    static string Same(Dictionary<string, string> asked)
    {
        StringBuilder b = new StringBuilder();
        foreach (string k in Asked) if (k != "title") b.Append(asked[k]).Append('\n');
        return b.ToString();
    }

    static Job NewJob(int id, Dictionary<string, string> asked)
    {
        return new Job { Id = id, Asked = asked, Url = asked["url"], Format = asked["format"], Style = asked["style"], Index = asked["index"], Title = asked["title"], From = Num(asked["from"]), To = Num(asked["to"]) };
    }

    // Starts waiting downloads, three at a time. Asking a site about 200 songs at once would get you blocked.
    // While 8 wait for FFmpeg, the ones that need it too stay in the queue. Or a long playlist would fill the disk with files that are not converted yet.
    static void Next()
    {
        lock (Gate)
            foreach (Job j in Jobs)
            {
                if (downloading >= 3 || restarting) return;
                Job job = j;
                lock (job)
                {
                    if (job.State != "waiting" || converting >= 8 && IsOwn(job)) continue;
                    job.State = "reading";
                }
                downloading++;
                Thread t = new Thread(delegate() { Work(job); });
                t.IsBackground = true;
                t.Start();
            }
    }

    // Whether our own FFmpeg makes the final file from the one of yt-dlp
    static bool IsOwn(Job job) { return !IsSound(job.Format) && (IsForced(job.Style) || job.From > 0 || job.To > 0); }

    static void Work(Job job)
    {
        bool slot = true, ended;
        try
        {
            while (true)
            {
                try { if (!Run(job, ref slot)) break; }
                catch (Pause p) { if (!p.Lost || !WaitForSite(job)) { Interrupt(job, p.Lost ? "The connection was lost again and again" : p.Message); break; } }
            }
        }
        catch (Exception e) { lock (job) if (!job.Cancelled) { job.State = "error"; job.Error = e.Message; } }
        lock (job) ended = job.Ended;
        if (ended) Forget(job);
        lock (Gate)
        {
            if (slot) downloading--; else converting--;
            lastUse = DateTime.UtcNow;
            // The newest 300 stay in the list. The ones that failed stay longer.
            List<Job> old = Jobs.FindAll(delegate(Job j) { lock (j) return j.Ended && j.State != "error"; });
            int good = old.Count;
            old.AddRange(Jobs.FindAll(delegate(Job j) { lock (j) return j.State == "error"; }));
            for (int i = 0; i < old.Count - 300; i++) { Jobs.Remove(old[i]); if (i < good && old[i].State == "done") forgotten++; }
        }
        Next();
    }

    static bool SetState(Job job, string state)
    {
        lock (job) { if (job.Cancelled) return false; job.State = state; return true; }
    }

    static bool IsLost(string error)
    {
        return !error.Contains("HTTP Error") && Regex.IsMatch(error, @"TransportError|Failed to (resolve|establish)|timed out|Connection (aborted|reset|refused|broken)|more expected|(WinError 1[01]0|Errno 1[01])\d|unreachable|RemoteDisconnected|EOF occurred|took more than");
    }

    // After the connection was lost. Says when to try again: as soon as the site can be reached, and every minute anyway, because a proxy can hide it.
    // When the site can be reached but 5 runs in a row bring nothing new, it is not the connection, and you decide.
    static bool WaitForSite(Job job)
    {
        if (!SetState(job, "offline")) return false;
        Uri u = new Uri(job.Url);
        for (int i = 0; ; i++)
        {
            bool there = false;
            using (TcpClient c = new TcpClient())
                try { there = c.BeginConnect(u.DnsSafeHost, u.Port, null, null).AsyncWaitHandle.WaitOne(3000) && c.Connected; } catch (SocketException) { }
            if (there) break;
            if (i == 20) return true;
            if (!Rest(job, 3)) return false;
        }
        lock (job) if (++job.Tries > 5) return false;
        return Rest(job, 1 << job.Tries);
    }

    static bool Rest(Job job, int seconds)
    {
        for (int i = 0; i < seconds * 10; i++) { lock (job) if (job.Cancelled) return false; Thread.Sleep(100); }
        return true;
    }

    // Downloads and converts. Its files stay in job.Temp when it stops, so that the next run goes on from them.
    // Says whether to run it again at once, because the links of the site do not work anymore.
    static bool Run(Job job, ref bool slot)
    {
        Stopwatch all = Stopwatch.StartNew();
        Probe probe = null;
        try
        {
            string home;
            bool audio = IsSound(job.Format), forced = !audio && IsForced(job.Style), part = job.From > 0 || job.To > 0, own = IsOwn(job);
            lock (job) home = job.Temp == "" ? "" : Path.GetDirectoryName(job.Temp);
            if (home == "") home = Folder(audio); // before the site is asked, because without its drive a long playlist would ask for every video
            else if (!Directory.Exists(home)) throw new Pause("The folder " + home + " is gone. Connect its drive, then continue", false);
            if (!SetState(job, "reading")) return false;
            lock (Gate) { probe = GetProbe(job.Url, false); probe.Users++; }
            while (!probe.Done.Wait(50)) lock (job) if (job.Cancelled) return false;
            lock (job) job.SiteMs = all.ElapsedMilliseconds;
            if (probe.Error != null) { if (IsLost(probe.Error)) throw new Pause(probe.Error, true); throw new Exception(probe.Error); }

            string index = job.Index == "" ? probe.Items[0].Index : job.Index;
            string info = Path.Combine(probe.Folder, index + ".info.json");
            // Plain sites have no real ids: two different videos can both be called "video". A short code from the link keeps them apart.
            string name = "%(id).40B";
            int room = 40;
            double length = 0;
            List<string> subs = new List<string>();
            foreach (Item it in probe.Items)
            {
                if (it.Index != index) continue;
                if (it.Info.Contains("\"extractor_key\": \"Generic\"") || it.Info.Contains("\"extractor_key\": \"HTML5MediaEmbed\""))
                    using (SHA256 sha = SHA256.Create())
                        name = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(job.Url + "#" + index)), 0, 4).Replace("-", "").ToLowerInvariant();
                room = Math.Min(40, Math.Max(8, Regex.Match(it.Info, "\"id\": \"([^\"]*)").Groups[1].Length));
                length = Num(Regex.Match(it.Info, "\"duration\": ([0-9.]+)").Groups[1].Value);
                if (!audio) { string missing = FindSubtitles(job.Asked["subs"], it.Subs, it.Auto, subs); lock (job) job.Missing = missing; }
            }
            name += "]";
            if (part)
            {
                if (length > 0 && job.From >= length) throw new Exception("The part starts after the end of the video");
                length = (job.To == 0 ? length : length == 0 ? job.To : Math.Min(job.To, length)) - job.From;
                name += " " + Stamp(job.From) + "-" + (job.To > 0 ? Stamp(job.To) : "end");
                room += 26;
            }
            // Windows allows 259 letters for a file with its folder. The longest one is a piece in our own folder: 38 for that folder, 14 for the size
            // and the codec, and 40 for an end like ".f137.mp4.part-Frag1234.part". The title gets the rest.
            room = Math.Min(150, 259 - home.Length - 38 - room - 3 - 14 - 40);
            if (Windows && room < 10) throw new Exception("The folder " + home + " is so deep that Windows does not allow a file in it. Choose another one in the settings");
            // Same drive as the final folder, so the finished file moves instantly.
            // Every download has its own folder, so none can delete another one's files. yt-dlp never writes outside of it.
            if (job.Temp == "") { lock (job) job.Temp = Path.Combine(home, ".yt-download-" + RandomHex(8)); Remember(job); }
            string temp = job.Temp, source = Path.Combine(temp, "source");
            lock (job) job.Resumed = Directory.Exists(temp);
            DirectoryInfo made = Directory.CreateDirectory(temp);
            if (Windows) made.Attributes |= FileAttributes.Hidden;
            double kept = RemoveUnsure(temp, audio);

            string login = "";
            List<string> a = new List<string> {
                "--ignore-config", "--encoding", "utf-8", "--no-warnings", "--no-playlist", "--newline", "--progress", "--no-simulate",
                "--socket-timeout", "15", "--windows-filenames", "--no-mtime", "-N", "8", "--extractor-args", "youtube:formats=dashy",
                "--progress-delta", "0.2",
                "--progress-template", "download:P|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.fragment_index)s|%(progress.fragment_count)s",
                "--progress-template", "postprocess:C|%(progress.status)s",
                // JSON, because a site can put a line break or a "|" into the title and the format, and then it would write our lines
                "--print", "before_dl:N|%(.{title,filesize,filesize_approx,format_id,filename})j", "--print", "after_move:F|%(filepath)s",
                "-P", "home:" + source, "-P", "temp:" + temp, "-o", "%(title)." + (Windows ? room : 150) + "B [" + name + (audio ? "" : "%(height& {}p|)s" + (forced ? "" : "%(vcodec& {}|).5s")) + ".%(ext)s" };
            // The pieces of a video stay until all are joined, so that they can be joined again. Without "force" it does not repair a file
            // that was finished in an earlier run.
            a.AddRange(new[] { "--keep-fragments", "--fixup", "force" });
            // yt-dlp leaves out pieces that it cannot get. After a lost connection the video would have a hole.
            if (!job.Skip) a.Add("--abort-on-unavailable-fragments");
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
                        "--merge-output-format", part ? "mp4" : "mkv" });
                else if (job.Style == "small") a.AddRange(new[] { "-S", size + "vcodec:av01,acodec:opus", "--merge-output-format", part ? "mp4" : "webm/mp4/mkv" });
                else a.AddRange(new[] { "-S", size + "vcodec:h264,acodec:aac", "--merge-output-format", part ? "mp4" : "mp4/mkv", "--remux-video", "mp4" });
            }
            if (part) PickPart(job, audio, a);
            string chapters = "";
            // yt-dlp does not move the chapters when it takes only a part, so that is done here
            if (!audio && job.Asked["chapters"] != "") a.AddRange(part ? new[] { "--print", "before_dl:H|%(chapters)j" } : new[] { "--embed-chapters" });
            List<string> extras = new List<string>();
            if (audio && job.Asked["cover"] != "" && job.Format != "wav") // WAV has no place for a picture
                extras.AddRange(new[] { "--embed-thumbnail", "--convert-thumbnails", "jpg" });
            else if (subs.Count > 0)
            {
                extras.AddRange(new[] { "--write-subs", "--write-auto-subs", "--sub-langs", string.Join(",", subs.ToArray()), "--sub-format", "srt/vtt/best" });
                // WebM only takes VTT, and the other types take it too
                extras.AddRange(own || job.Asked["beside"] != "" ? new[] { "--convert-subs", "srt" } : new[] { "--convert-subs", "vtt", "--embed-subs", "--compat-options", "no-keep-subs" });
            }

            string final = "";
            long began, ready, firstByte, lastByte;
        again:
            StringBuilder err = new StringBuilder();
            bool had = false, other = false;
            double arrived = 0, reached = 0;
            string whole = "";
            began = all.ElapsedMilliseconds; ready = firstByte = lastByte = 0;
            List<string> line = new List<string>(a);
            line.AddRange(extras);
            Process proc = null;
            try
            {
                if (probe.Login && Get(ReadSettings(), "login") != "") line.AddRange(LoginArgs(probe, out login));
                // Reuse what the lookup already learned, so the site is not asked twice.
                line.AddRange(File.Exists(info) ? new[] { "--load-info-json", info } : new[] { "--playlist-items", index, "--", job.Url });
                lock (job)
                {
                    // Started and stored in one step, so Cancel can never miss it.
                    if (job.Cancelled) return false;
                    job.State = "starting";
                    job.Base = job.Done = job.Total = job.Speed = 0;
                    proc = Launch(line);
                    job.Proc = proc;
                }
                proc.ErrorDataReceived += Safely(proc, err, delegate(object o, DataReceivedEventArgs e)
                {
                    if (e.Data == null) return;
                    if (e.Data.StartsWith("C|", StringComparison.Ordinal)) // yt-dlp tells this here
                    {
                        lock (job) { if (job.Cancelled || firstByte == 0 || job.State == "converting") return; job.State = "converting"; }
                        foreach (string f in Directory.GetFiles(temp, "*.part-Frag*")) RemoveFile(f); // now they only take space
                        return;
                    }
                    lock (err) if (err.Length < 4000) err.AppendLine(e.Data);
                    if (e.Data.Contains("unable to continue")) KillTree(proc); // it would still try all other pieces, which can take an hour without a connection
                });
                proc.OutputDataReceived += Safely(proc, err, delegate(object o, DataReceivedEventArgs e)
                {
                    if (e.Data == null) return;
                    if (part && e.Data.StartsWith("total_size=", StringComparison.Ordinal)) arrived = Num(e.Data.Substring(11)); // FFmpeg downloads parts, and tells how far it is
                    else if (part && e.Data.StartsWith("out_time_us=", StringComparison.Ordinal))
                        lock (job)
                        {
                            if (job.Cancelled) return;
                            lastByte = all.ElapsedMilliseconds;
                            if (firstByte == 0) firstByte = lastByte;
                            job.State = "downloading";
                            Arrived(job, arrived);
                            reached = Math.Max(reached, Num(e.Data.Substring(12)) / 1e6);
                            double share = length > 0 ? Math.Min(1, reached / length) : 0;
                            job.Total = share > 0 ? job.Done / share : 0;
                            job.Speed = job.Done * 1000 / Math.Max(1, lastByte - firstByte);
                        }
                    if (e.Data.Length < 2 || e.Data[1] != '|') return;
                    string[] c = e.Data.Split('|');
                    lock (job)
                    {
                        if (job.Cancelled) return;
                        long now = all.ElapsedMilliseconds;
                        if (c[0] == "F") job.File = e.Data.Substring(2);
                        else if (c[0] == "H") chapters = e.Data.Substring(2);
                        else if (c[0] == "N")
                        {
                            Dictionary<string, object> d = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<Dictionary<string, object>>(e.Data.Substring(2));
                            object size;
                            if (!d.TryGetValue("filesize", out size) || size == null) d.TryGetValue("filesize_approx", out size);
                            ready = now; whole = System.Convert.ToString(size, CultureInfo.InvariantCulture); job.Total = part ? 0 : Num(whole);
                            if (Text(d, "title") != "") job.Title = OneLine(Text(d, "title"));
                            string file = Path.GetFileName(Text(d, "filename")), start = Path.Combine(home, Path.GetFileNameWithoutExtension(file) + (forced ? " " + job.Style.ToUpperInvariant() : ""));
                            // Only MP4 can start a part exactly where you want it. The others start at the last full picture before that.
                            // The type is not known yet when the sound is copied as it is.
                            string[] ends = own ? new[] { job.Style == "av1" && !part ? ".webm" : ".mp4" } : job.Format == "sound" ? new[] { ".opus", ".m4a", ".mp3", ".ogg", ".flac" } :
                                audio ? new[] { "." + job.Format } : new[] { Path.GetExtension(file), ".mp4" };
                            final = start + (Array.Find(ends, delegate(string x) { return File.Exists(start + x); }) ?? ends[0]);
                            // With subtitles the file is made again, because the one you have may not hold them
                            if (subs.Count == 0 && File.Exists(final)) { had = true; KillTree(proc); return; }
                            string from = Text(d, "format_id") + "|" + whole + "|" + file;
                            if (job.Source != "" && job.Source != from) { other = true; KillTree(proc); return; }
                            if (job.Source == "") { job.Source = from; Remember(job); }
                        }
                        else if (c[0] == "P" && c.Length > 4 && ready > 0) // before that it only gets subtitles
                        {
                            if (firstByte == 0) firstByte = now;
                            lastByte = now;
                            job.State = "downloading";
                            double got = Num(c[2]), all1 = Num(c[3]);
                            if (c[1] == "finished") kept = 0; // it tells the whole size now
                            Arrived(job, job.Base + kept + got);
                            // While 8 pieces arrive at once, yt-dlp guesses a size that is several times too high. It also does not count the
                            // pieces of an earlier run. So this counts the pieces: the complete ones, and half of each that is on its way.
                            double count = c.Length > 6 ? Num(c[6]) : 0, here = count > 0 ? Num(c[5]) : 0;
                            if (count > 0) all1 = Num(whole) > 0 ? 0 : (kept + got) * count / (here + Math.Min(8, count - here) / 2);
                            all1 = Math.Max(all1, kept + got);
                            job.Total = part ? job.Done : Num(whole) > 0 ? Math.Max(job.Total, job.Base + all1) : job.Base + all1;
                            if (Num(c[4]) > 0) job.Speed = Num(c[4]);
                            if (c[1] == "finished") job.Base += Math.Max(got, all1);
                        }
                    }
                });
                proc.BeginOutputReadLine(); proc.BeginErrorReadLine();
                proc.WaitForExit();
                int exit = proc.ExitCode;
                string said; lock (err) said = err.ToString();
                if (other)
                {
                    // The site gives another file than the one that is half here, and the two must not be mixed
                    RemoveOurs(temp);
                    made = Directory.CreateDirectory(temp);
                    if (Windows) made.Attributes |= FileAttributes.Hidden;
                    lock (job) { job.Source = ""; job.Best = 0; job.Resumed = false; }
                    kept = 0;
                    goto again;
                }
                int tries; lock (job) tries = job.Tries;
                bool optional = extras.Count > 0 && Regex.IsMatch(said, "rocessing:|subtitles"); // it is about the picture or the subtitles
                if (exit != 0 && !had && IsLost(said) && !(optional && tries > 1)) throw new Pause(CleanError(said, "The connection was lost"), true);
                if (exit != 0 && !had && optional)
                {
                    // A picture or subtitles that the site does not give must not cost you the download
                    extras.Clear(); subs.Clear();
                    lock (job) job.Note = audio ? "Without a cover, because the picture of this video cannot be used" : "Without subtitles, because the site did not give them";
                    goto again;
                }
                if (exit != 0 && !had && firstByte > 0 && said.Contains("HTTP Error 4"))
                {
                    if (tries == 0)
                    {
                        // The links of a site stop working after some hours, for example while the PC sleeps. New ones go on at the same place.
                        lock (job) job.Tries++;
                        lock (Gate) { Probe p; if (Probes.TryGetValue("P " + job.Url, out p) && p == probe) Drop("P " + job.Url, p); }
                        return true;
                    }
                    if (!job.Skip && said.Contains("unable to continue") && !IsYouTube(job.Url))
                    {
                        lock (job) { job.Skip = true; job.Note = "The site does not have every piece of this video, so it can jump"; }
                        return true;
                    }
                }
                if (exit != 0 && !had)
                    lock (job)
                        if (job.Resumed && !job.Over && !job.Cancelled)
                        {
                            job.Over = true; job.Source = ""; job.Best = 0; // maybe it is because of the old files, so start over once
                            RemoveOurs(temp);
                            return true;
                        }
                if (exit == 0 && part && length > 0 && reached > 0 && reached < length - 1.5 && tries < 2)
                {
                    RemoveFolder(source); // FFmpeg ends without an error when the connection is lost, so yt-dlp calls the short file finished
                    throw new Pause("The connection was lost", true);
                }
                lock (job)
                {
                    long now = all.ElapsedMilliseconds;
                    job.Had = had;
                    if (firstByte == 0) firstByte = lastByte = now;
                    if (ready == 0) ready = firstByte;
                    job.StartMs = ready - began;          // yt-dlp starting up
                    job.SiteMs += firstByte - ready;      // the site making us wait (YouTube does this on purpose)
                    job.DownloadMs = lastByte - firstByte;
                    job.ConvertMs = now - lastByte;
                    if (job.Cancelled) return false;
                    if (had) { job.File = final; job.State = "done"; }
                    else if (exit == 0 && job.File != "")
                    {
                        job.Done = job.Total;
                        if (!own) // subtitles can lie next to the video
                        {
                            foreach (string f in Directory.GetFiles(source)) Move(f, Path.Combine(home, Path.GetFileName(f)));
                            job.File = Path.Combine(home, Path.GetFileName(job.File));
                        }
                        job.State = own ? "converting" : "done";
                        if (own && !forced) final = Path.ChangeExtension(final, null) + Path.GetExtension(job.File);
                    }
                    else { job.State = "error"; job.Error = WithoutAdvice(CleanError(said, "The download stopped (code " + exit + ")")); }
                }
            }
            finally { lock (job) { job.Proc = null; if (proc != null) proc.Dispose(); } RemoveFile(login); }

            lock (job) if (!own || job.State != "converting") return false;
            lock (Gate) { downloading--; converting++; } // let the next download start while this one converts
            slot = false;
            Next();
            Convert(job, final, temp, subs, chapters, part ? length : 0);
            lock (job) if (!job.Cancelled) { job.File = final; job.State = "done"; job.ConvertMs = all.ElapsedMilliseconds - lastByte; }
            return false;
        }
        finally
        {
            lock (job) job.TotalMs = all.ElapsedMilliseconds;
            if (probe != null) lock (Gate) LetGo(probe);
        }
    }

    // Call it only while holding the job
    static void Arrived(Job job, double bytes)
    {
        job.Done = Math.Max(job.Done, bytes);
        if (job.Done > job.Best) { job.Best = job.Done; job.Tries = 0; }
    }

    // Before a download goes on: removes what may be only half there, although it does not look like it. Returns the size of the pieces
    // that are here.
    static double RemoveUnsure(string temp, bool audio)
    {
        double kept = 0;
        foreach (string file in Directory.GetFiles(temp))
        {
            string start = Path.ChangeExtension(file, null), end = Path.GetExtension(file).ToLowerInvariant();
            int piece = file.LastIndexOf(".part-Frag", StringComparison.Ordinal);
            if (piece > 0)
            {
                if (File.Exists(file.Substring(0, piece))) File.Delete(file); // all of them are in there
                else if (end != ".part") kept += new FileInfo(file).Length;
                continue;
            }
            // yt-dlp joins the pieces of a video while others still arrive, and notes how far it is. That note can be wrong when it was ended,
            // and then the video would have a hole. So they are always joined again.
            if (end == ".part" && !File.Exists(start + ".ytdl") && Directory.GetFiles(temp, Path.GetFileName(file) + "-Frag*").Length == 0) continue;
            // Converted files get their final name before they are finished. The one they are made from is still next to them.
            bool sure = end == ".webm" || end == ".mkv" || end == ".mp4" && !File.Exists(start + ".webm") && !File.Exists(start + ".mkv")
                || !audio && Array.IndexOf(new[] { ".m4a", ".mp3", ".ogg", ".opus", ".aac", ".ts", ".flv", ".mov" }, end) >= 0;
            if (!sure) File.Delete(file);
        }
        return kept;
    }

    // ---------- the list on disk ----------

    // Every download that is not done has a line in downloads.txt, so that it survives a restart. A later line with the same number replaces
    // it, and a line with nothing but the number removes it. So each change is one short line at the end. helper.py writes the same.
    // The line break comes first, so that half a line, from a full disk, does not damage the next one.
    static string ListFile { get { return Path.Combine(dir, "downloads.txt"); } }
    static DateTime cleaned = DateTime.MinValue;

    static void Remember(params Job[] jobs) { AddToList(jobs, false); }

    static void AddToList(ICollection<Job> jobs, bool ended)
    {
        if (jobs.Count == 0) return;
        StringBuilder b = new StringBuilder();
        foreach (Job j in jobs) b.Append('\n').Append(ended || j.Cancelled ? "{\"id\":" + j.Id + "}" : ListLine(j));
        // An antivirus can have the file open for a moment. Without this line the download still works, it only does not survive a restart.
        lock (ListGate)
            for (int i = 0; i < 20; i++)
                try { File.AppendAllText(ListFile, b.ToString()); return; }
                catch (IOException) { Thread.Sleep(50); }
                catch (UnauthorizedAccessException) { return; }
    }

    static string ListLine(Job j)
    {
        lock (j)
        {
            StringBuilder b = new StringBuilder("{\"id\":").Append(j.Id);
            foreach (string k in Asked) b.Append(",\"").Append(k).Append("\":").Append(J(k == "title" ? j.Title : j.Asked[k]));
            return b.Append(",\"temp\":").Append(J(j.Temp)).Append(",\"source\":").Append(J(j.Source)).Append(",\"stopped\":").Append(N(j.Stopped)).Append('}').ToString();
        }
    }

    static double Now { get { return (DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalSeconds; } }

    // What an earlier helper did not finish. It waits for Continue. Only after an update, what was in the queue goes on by itself.
    static void ReadList(bool updated)
    {
        if (!File.Exists(ListFile)) return;
        SortedDictionary<int, Dictionary<string, object>> found = new SortedDictionary<int, Dictionary<string, object>>();
        JavaScriptSerializer json = new JavaScriptSerializer();
        string[] lines = null;
        Patiently(delegate { lines = File.ReadAllLines(ListFile, Encoding.UTF8); });
        foreach (string l in lines)
        {
            try
            {
                Dictionary<string, object> d = json.Deserialize<Dictionary<string, object>>(l);
                if (d == null) continue;
                int id = (int)d["id"];
                if (d.ContainsKey("url")) { CheckUrl(Text(d, "url")); found[id] = d; } else found.Remove(id);
            }
            catch (Exception) { } // half a line, because the PC lost power
        }
        StringBuilder b = new StringBuilder();
        foreach (KeyValuePair<int, Dictionary<string, object>> e in found)
        {
            Dictionary<string, string> asked = new Dictionary<string, string>();
            foreach (string k in Asked) asked[k] = Text(e.Value, k);
            Job job = NewJob(e.Key, asked);
            string temp = Text(e.Value, "temp");
            if (IsOurs(temp)) { job.Temp = temp; job.Source = Text(e.Value, "source"); job.Done = SizeOf(temp); }
            object stopped;
            e.Value.TryGetValue("stopped", out stopped);
            job.Stopped = Num(System.Convert.ToString(stopped, CultureInfo.InvariantCulture));
            if (updated && job.Stopped <= 0) job.Done = 0;
            else { job.State = "interrupted"; if (job.Stopped <= 0) job.Stopped = Now; }
            Jobs.Add(job);
            nextJob = e.Key + 1;
            b.Append(ListLine(job)).Append('\n');
        }
        // One line for each again. When the disk is full the old list stays, and it says the same.
        try { File.WriteAllText(ListFile + ".new", b.ToString()); File.Replace(ListFile + ".new", ListFile, null); }
        catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    static string Text(Dictionary<string, object> d, string k) { object v; return d.TryGetValue(k, out v) ? v as string ?? "" : ""; }

    // Only folders with such a name are ever deleted
    static bool IsOurs(string path) { return Regex.IsMatch(path, @"[\\/]\.yt-download-[0-9a-f]{16}$"); }

    // How much of a download is here. The pieces of a video stay after they were joined, so it counts either them or the joined file.
    static double SizeOf(string folder)
    {
        Dictionary<string, double[]> sizes = new Dictionary<string, double[]>();
        try
        {
            foreach (FileInfo f in new DirectoryInfo(folder).GetFiles("*", SearchOption.AllDirectories))
            {
                string name = Regex.Replace(f.FullName, @"\.part(-Frag[0-9]+(\.part)?)?$", "");
                if (!sizes.ContainsKey(name)) sizes[name] = new double[2];
                sizes[name][f.Name.Contains(".part-Frag") ? 1 : 0] += f.Length;
            }
        }
        catch (IOException) { } catch (UnauthorizedAccessException) { }
        double size = 0;
        foreach (double[] s in sizes.Values) size += Math.Max(s[0], s[1]);
        return size;
    }

    static void Interrupt(Job job, string why)
    {
        lock (job)
        {
            if (job.Cancelled) return;
            job.State = "interrupted"; job.Error = why; job.Stopped = Now;
        }
        Remember(job);
    }

    // Downloads that ended. First their lines in the list, so that none comes back when the helper is closed right now, then their files.
    static void Forget(params Job[] jobs)
    {
        AddToList(jobs, true);
        List<string> held = new List<string>();
        foreach (Job j in jobs) { RemoveOurs(j.Temp); if (IsOurs(j.Temp) && Directory.Exists(j.Temp)) held.Add(j.Temp); }
        if (held.Count == 0) return;
        // An antivirus can hold a file for longer. No other download gets this folder, so there is no hurry.
        Thread t = new Thread(delegate()
        {
            for (int i = 0; i < 120 && held.Count > 0; i++) { Thread.Sleep(1000); held.RemoveAll(delegate(string d) { RemoveFolder(d); return !Directory.Exists(d); }); }
        });
        t.IsBackground = true;
        t.Start();
    }

    static void RemoveOurs(string temp)
    {
        // Windows can need a moment until the files of a program that was ended are free
        if (IsOurs(temp)) for (int i = 0; i < 10 && Directory.Exists(temp); i++) { if (i > 0) Thread.Sleep(100); RemoveFolder(temp); }
    }

    // Removes downloads that nobody continued, and folders that are not in the list, because the PC lost power or an older version made them.
    // Returns whether another program still holds one of them.
    static bool RemoveOld(TimeSpan age)
    {
        bool held = false;
        List<Job> old;
        List<string> used = new List<string>();
        lock (Gate)
        {
            old = Jobs.FindAll(delegate(Job j) { lock (j) return j.State == "interrupted" && Now - j.Stopped >= age.TotalSeconds; });
            foreach (Job j in old) Jobs.Remove(j);
            foreach (Job j in Jobs) lock (j) used.Add(j.Temp);
        }
        if (old.Count > 0) Forget(old.ToArray());
        Dictionary<string, string> chosen = ReadSettings();
        foreach (string place in new[] { UsualFolder(true), UsualFolder(false), Get(chosen, "music"), Get(chosen, "videos") })
            try
            {
                if (place == "" || !Directory.Exists(place)) continue;
                foreach (DirectoryInfo d in new DirectoryInfo(place).GetDirectories(".yt-download-*"))
                {
                    if (!IsOurs(d.FullName) || used.Contains(d.FullName) || (d.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                    DateTime last = d.LastWriteTimeUtc;
                    foreach (FileInfo f in d.GetFiles("*", SearchOption.AllDirectories)) if (f.LastWriteTimeUtc > last) last = f.LastWriteTimeUtc;
                    if (DateTime.UtcNow - last < age) continue;
                    RemoveFolder(d.FullName);
                    held |= Directory.Exists(d.FullName);
                }
            }
            catch (IOException) { } catch (UnauthorizedAccessException) { }
        return held;
    }

    // Which subtitles of this video fit the wanted languages. Adds their names to `found` and returns the languages that it does not have.
    // The ones that people made come first, unless "a-" in front of a language asks for the automatic ones. Any kind of
    // English fits when yours is not there. The button chooses in the same way.
    static string FindSubtitles(string wanted, List<string> manual, List<string> auto, List<string> found)
    {
        List<string> missing = new List<string>();
        foreach (string code in wanted.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string spoken = code.StartsWith("a-", StringComparison.Ordinal) ? code.Substring(2) : code, start = spoken.Split('-')[0];
            List<string> people = manual.FindAll(delegate(string k) { return k == spoken; }), machine = new List<string>();
            people.AddRange(manual.FindAll(delegate(string k) { return k.Split('-')[0] == start; }));
            foreach (string k in new[] { spoken + "-orig", spoken, start + "-orig", start }) if (auto.Contains(k)) machine.Add(k);
            List<string> ways = new List<string>(code == spoken ? people : machine);
            ways.AddRange(code == spoken ? machine : people);
            if (ways.Count == 0) missing.Add(code); else if (!found.Contains(ways[0])) found.Add(ways[0]);
        }
        return string.Join(",", missing.ToArray());
    }

    // A time for a file name, which cannot hold a colon.
    static string Stamp(double seconds)
    {
        int whole = (int)seconds;
        string start = whole >= 3600 ? whole / 3600 + "h" + (whole / 60 % 60).ToString("00") + "m" : whole / 60 + "m";
        return start + (whole % 60).ToString("00") + (seconds - whole).ToString(".###", CultureInfo.InvariantCulture) + "s";
    }

    static bool IsYouTube(string url) { return Regex.IsMatch(url, @"^https?://([\w-]+\.)*(youtube\.com|youtu\.be)/"); }

    static readonly Lazy<bool> Sized = new Lazy<bool>(delegate
    {
        using (Process p = Run("ffmpeg", new List<string> { "-hide_banner", "-h", "protocol=http" }))
        {
            p.ErrorDataReceived += delegate { }; p.BeginErrorReadLine();
            bool has = p.StandardOutput.ReadToEnd().Contains("-request_size");
            p.WaitForExit();
            return has;
        }
    });

    // yt-dlp lets FFmpeg download a part, because FFmpeg can start in the middle of a video.
    static void PickPart(Job job, bool audio, List<string> a)
    {
        a.AddRange(new[] { "--download-sections", "*" + job.From.ToString(CultureInfo.InvariantCulture) + "-" + (job.To > 0 ? job.To.ToString(CultureInfo.InvariantCulture) : "inf"),
            "--downloader-args", "ffmpeg_o:-loglevel error -nostats -progress pipe:1 -strict -2" + (audio ? " -copypriorss:a 0" : "") });
        if (audio) a.Add("--no-embed-chapters"); // they would be at the wrong places
        // YouTube slows a long request down to about the speed of watching. FFmpeg 8.1 and newer can ask for small pieces instead.
        if (IsYouTube(job.Url) && Sized.Value) a.AddRange(new[] { "--downloader-args", "ffmpeg_i:-request_size 10000000" });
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

    // The .srt files that yt-dlp left next to the video, as { file, language }. For a part they are moved to its start.
    static List<string[]> ReadSubtitles(string source, List<string> names, double begin, double cut)
    {
        List<string[]> result = new List<string[]>();
        foreach (string name in names)
        {
            string file = Path.ChangeExtension(source, null) + "." + name + ".srt";
            if (!File.Exists(file)) continue;
            if (cut > 0)
            {
                string text = CutSubtitles(File.ReadAllText(file, Encoding.UTF8), begin, cut);
                if (text == "") continue;
                File.WriteAllText(file, text);
            }
            result.Add(new[] { file, name });
        }
        return result;
    }

    static string CutSubtitles(string text, double begin, double length)
    {
        StringBuilder b = new StringBuilder();
        int count = 0;
        // First the blocks and then the time in each. One pattern for all of it needs hours when somebody made a subtitle of 300,000 spaces.
        foreach (string block in Regex.Split(text.Replace("\r\n", "\n"), @"\n[^\S\n]*\n"))
        {
            Match m = Regex.Match(block, @"^(\d{1,9}):(\d\d):(\d\d)[,.](\d{3}) --> (\d{1,9}):(\d\d):(\d\d)[,.](\d{3})[^\n]*\n", RegexOptions.Multiline);
            if (!m.Success) continue;
            double[] t = new double[2];
            for (int i = 0; i < 2; i++) t[i] = Num(m.Groups[i * 4 + 1].Value) * 3600 + Num(m.Groups[i * 4 + 2].Value) * 60 + Num(m.Groups[i * 4 + 3].Value) + Num(m.Groups[i * 4 + 4].Value) / 1000 - begin;
            if (t[1] <= 0 || t[0] >= length) continue;
            const string clock = @"hh\:mm\:ss\,fff";
            b.Append(count++ > 0 ? "\n" : "").Append(count).Append('\n').Append(TimeSpan.FromMilliseconds(Math.Round(Math.Max(0, t[0]) * 1000)).ToString(clock, CultureInfo.InvariantCulture))
             .Append(" --> ").Append(TimeSpan.FromMilliseconds(Math.Round(Math.Min(length, t[1]) * 1000)).ToString(clock, CultureInfo.InvariantCulture)).Append('\n').Append(block.Substring(m.Index + m.Length).TrimEnd()).Append('\n');
        }
        return b.ToString();
    }

    // Writes the chapters of a part in the format that FFmpeg reads. Says whether there are any.
    static bool WriteChapters(string json, double begin, double length, string file)
    {
        if (!json.StartsWith("[", StringComparison.Ordinal)) return false;
        StringBuilder b = new StringBuilder(";FFMETADATA1\n");
        bool any = false;
        foreach (Dictionary<string, object> c in new JavaScriptSerializer().Deserialize<List<Dictionary<string, object>>>(json))
        {
            double from = Math.Max(0, System.Convert.ToDouble(c["start_time"], CultureInfo.InvariantCulture) - begin), to = Math.Min(length, System.Convert.ToDouble(c["end_time"], CultureInfo.InvariantCulture) - begin);
            if (from >= to) continue;
            any = true;
            object title; c.TryGetValue("title", out title);
            b.Append("[CHAPTER]\nTIMEBASE=1/1000\nSTART=").Append((long)(from * 1000)).Append("\nEND=").Append((long)(to * 1000))
             .Append("\ntitle=").Append(Regex.Replace(title as string ?? "", @"([\\=;#\n])", @"\$1")).Append('\n');
        }
        File.WriteAllText(file, b.ToString());
        return any;
    }

    // Makes the final file from the one in "source". `cut` is the length of a part, or 0 for a whole video.
    static void Convert(Job job, string final, string temp, List<string> names, string chapters, double cut)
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
            if (kind == "") throw new Exception(cut > 0 || job.From > 0 || job.To > 0 ? "The part that arrived cannot be read. Maybe the disk is full, or this site only gives whole videos"
                : "The file that arrived cannot be read. Maybe the disk is full, or the site sent something else");
            if (video == "") throw new Exception("This download has no picture to convert. Pick a sound format instead");

            bool copy = !IsForced(job.Style) || video == (job.Style == "h265" ? "hevc" : job.Style);
            string encoder = job.Style == "h264" ? "h264_nvenc" : job.Style == "h265" ? "hevc_nvenc" : "av1_nvenc";
            bool gpu = !copy && HasGpu(encoder);
            string made = Path.Combine(temp, "made" + Path.GetExtension(final)), listed = Path.Combine(temp, "chapters");
            List<string[]> subs = ReadSubtitles(source, names, job.From, cut), inside = job.Asked["beside"] != "" ? new List<string[]>() : subs;
            if (cut == 0 || !WriteChapters(chapters, job.From, cut, listed)) listed = "";
            string problem = Encode(job, source, made, length, copy, gpu, encoder, sound, inside, listed);
            // Some videos are too much for the card. The processor can do all of them.
            if (problem != null && gpu) problem = Encode(job, source, made, length, copy, false, encoder, sound, inside, listed);
            lock (job) if (job.Cancelled) return;
            if (problem != null) throw new Exception("Converting failed: " + problem);
            lock (MoveGate)
            {
                if (names.Count > 0 || !File.Exists(final)) Move(made, final);
                if (inside != subs) foreach (string[] one in subs) Move(one[0], Path.ChangeExtension(final, null) + "." + one[1] + ".srt");
            }
        }
        finally { Converters.Release(); }
    }

    static void Move(string from, string to)
    {
        lock (MoveGate) { File.Delete(to); File.Move(from, to); }
    }

    // Returns null when it worked.
    static string Encode(Job job, string source, string made, double length, bool copy, bool gpu, string encoder, string sound, List<string[]> subs, string chapters)
    {
        bool mp4 = made.EndsWith(".mp4", StringComparison.Ordinal);
        List<string> a = new List<string> { "-v", "error", "-nostdin", "-y", "-nostats", "-progress", "pipe:1", "-i", source };
        foreach (string[] one in subs) a.AddRange(new[] { "-i", one[0] });
        if (chapters != "") a.AddRange(new[] { "-i", chapters, "-map_chapters", (subs.Count + 1).ToString() });
        a.AddRange(new[] { "-map", "0:v:0", "-map", "0:a:0?" });
        for (int i = 0; i < subs.Count; i++) a.AddRange(new[] { "-map", i + 1 + ":0", "-metadata:s:s:" + i, "language=" + LongLanguage(subs[i][1]) });
        if (subs.Count > 0) a.AddRange(new[] { "-c:s", mp4 ? "mov_text" : made.EndsWith(".webm", StringComparison.Ordinal) ? "webvtt" : "srt" });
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
        if (!IsForced(job.Style) || sound == (job.Style == "av1" ? "opus" : "aac")) a.AddRange(new[] { "-c:a", "copy" });
        else a.AddRange(job.Style == "av1" ? new[] { "-c:a", "libopus", "-b:a", "160k", "-ac", "2" } : new[] { "-c:a", "aac", "-b:a", "192k" });
        if (mp4) a.AddRange(new[] { "-movflags", "+faststart", "-strict", "-2" }); // older versions of FFmpeg ask for the last one when the sound is Opus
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
            proc.OutputDataReceived += Safely(proc, err, delegate(object o, DataReceivedEventArgs e)
            {
                if (e.Data == null) return;
                if (e.Data.StartsWith("out_time_us=", StringComparison.Ordinal)) { lock (job) if (length > 0) job.Part = Math.Max(job.Part, Math.Min(1, Num(e.Data.Substring(12)) / 1e6 / length)); }
                else if (e.Data.StartsWith("speed=", StringComparison.Ordinal))
                    lock (job) { double x = Num(e.Data.Substring(6).Trim().TrimEnd('x')); if (x > 0 && length > 0) job.Pace = x / length; }
            });
            proc.BeginOutputReadLine(); proc.BeginErrorReadLine();
            proc.WaitForExit();
            if (proc.ExitCode == 0) return null;
            string t; lock (err) t = err.ToString().Trim();
            return t == "" ? "code " + proc.ExitCode : t.Length > 200 ? t.Substring(0, 200) : t;
        }
        finally { lock (job) { job.Proc = null; proc.Dispose(); } }
    }

    // The short name of each language and the long one that MP4 files need, as in yt-dlp. The same list is in helper.py.
    const string Languages =
        "aaaarababkaeaveafafrakakaamamhanargararaasasmavavaayaymazazebabakbebelbgbulbhbihbibisbmbambnbenbobodbrbrebsboscacat" +
        "cechechchacocoscrcrecscescuchucvchvcycymdadandedeudvdivdzdzoeeeweelellenengeoepoesspaetesteueusfafasfffulfifinfjfij" +
        "fofaofrfrafyfrygaglegdglaglglggngrngugujgvglvhahauhehebiwhebhihinhohmohrhrvhthathuhunhyhyehzheriainaidindinindieile" +
        "igiboiiiiiikipkioidoisislititaiuikujajpnjvjavkakatkgkonkikikkjkuakkkazklkalkmkhmknkankokorkrkaukskaskukurkvkomkwcor" +
        "kykirlalatlbltzlgluglilimlnlinlolaoltlitlulublvlavmgmlgmhmahmimrimkmkdmlmalmnmonmrmarmsmsamtmltmymyananaunbnobndnde" +
        "nenepngndonlnldnnnnononornrnblnvnavnynyaocociojojiomormororiososspapanpeperpipliplpolpspusptporququermrohrnrunroron" +
        "rurusrwkinsasanscsrdsdsndsesmesgsagsisinskslkslslvsmsmosnsnasosomsqsqisrsrpsssswstsotsusunsvsweswswatatamteteltgtgk" +
        "ththatitirtktuktltgltntsntotontrturtstsotttattwtwitytahuguigukukrururduzuzbvevenvivievovolwawlnwowolxhxhoyiyidjiyid" +
        "yoyorzazhazhzhozuzul";

    static string LongLanguage(string name)
    {
        string start = name.Split('-')[0];
        for (int i = 0; i < Languages.Length; i += 5) if (Languages.Substring(i, 2) == start) return Languages.Substring(i + 2, 3);
        return start.Length == 3 ? start : "und";
    }

    static List<Job> Which(Dictionary<string, string> f)
    {
        if (Get(f, "id") != "all") return new List<Job> { Find(Get(f, "id")) };
        lock (Gate) return new List<Job>(Jobs);
    }

    static void Continue(List<Job> some)
    {
        List<Job> found = new List<Job>();
        foreach (Job j in some)
            lock (j)
            {
                if (j.State != "interrupted") continue;
                j.State = "waiting"; j.Error = ""; j.Stopped = j.Done = 0; j.Tries = 0;
                found.Add(j);
            }
        if (found.Count == 0) return;
        AddToList(found, false);
        Next();
    }

    static void Cancel(List<Job> some, bool all)
    {
        List<Job> idle = new List<Job>(), busy = new List<Job>();
        lock (Gate) // so that none of them starts in between
        {
            foreach (Job j in some)
                lock (j)
                {
                    if (j.Ended) continue;
                    (j.State == "waiting" || j.State == "interrupted" ? idle : busy).Add(j);
                    j.Cancelled = true;
                    j.State = "cancelled";
                    if (j.Proc != null) KillTree(j.Proc);
                }
            if (all) { HashSet<Job> gone = new HashSet<Job>(idle); Jobs.RemoveAll(gone.Contains); } // thousands of lines that only say "Cancelled" help nobody
        }
        AddToList(busy, true); // their own thread removes the files
        Forget(idle.ToArray());
    }

    static Job Find(string id)
    {
        lock (Gate) foreach (Job j in Jobs) if (j.Id.ToString() == id) return j;
        throw new Exception("That download is not in the list anymore");
    }

    static void Show(string id)
    {
        string file; Job job = Find(id);
        lock (job) file = job.File;
        if (!File.Exists(file)) throw new Exception("The file was moved or deleted");
        if (Windows) Process.Start(new ProcessStartInfo("explorer.exe", "/select,\"" + file + "\"") { UseShellExecute = false });
    }

    // A playlist can have thousands of downloads. So this gives at most 50 of each kind, in the order of the panel, and how many there are.
    static readonly string[] Kinds = { "running", "interrupted", "error", "waiting", "done", "cancelled" };

    static string ListJobs()
    {
        StringBuilder b = new StringBuilder("{\"ok\":true,\"counts\":{");
        lock (Gate)
        {
            // The state is read once, so that the numbers and the list say the same
            List<KeyValuePair<Job, string>>[] all = new List<KeyValuePair<Job, string>>[Kinds.Length];
            for (int i = 0; i < all.Length; i++) all[i] = new List<KeyValuePair<Job, string>>();
            foreach (Job j in Jobs) { string state; lock (j) state = j.State; all[Math.Max(0, Array.IndexOf(Kinds, state))].Add(new KeyValuePair<Job, string>(j, state)); }
            List<KeyValuePair<Job, string>> shown = new List<KeyValuePair<Job, string>>();
            for (int i = 0; i < all.Length; i++)
            {
                b.Append(i > 0 ? "," : "").Append(J(Kinds[i])).Append(':').Append(all[i].Count + (Kinds[i] == "done" ? forgotten : 0));
                if (i == 2 || i > 3) all[i].Reverse(); // of the ones that ended, the newest come first
                shown.AddRange(all[i].GetRange(0, Math.Min(50, all[i].Count)));
            }
            b.Append("},\"jobs\":[");
            bool first = true;
            foreach (KeyValuePair<Job, string> one in shown) lock (one.Key)
            {
                Job j = one.Key;
                b.Append(first ? "" : ",").Append("{\"id\":").Append(j.Id);
                foreach (string k in Asked) b.Append(",\"").Append(k).Append("\":").Append(J(k == "title" ? j.Title : j.Asked[k]));
                b.Append(",\"state\":").Append(J(one.Value)).Append(",\"error\":").Append(J(j.Error)).Append(",\"missing\":").Append(J(j.Missing)).Append(",\"note\":").Append(J(j.Note))
                 .Append(",\"how\":").Append(J(j.How)).Append(",\"part\":").Append(j.Part.ToString("0.####", CultureInfo.InvariantCulture)).Append(",\"pace\":").Append(j.Pace.ToString("0.######", CultureInfo.InvariantCulture)).Append(",\"had\":").Append(j.Had ? "true" : "false").Append(",\"resumed\":").Append(j.Resumed ? "true" : "false").Append(",\"done\":").Append(N(j.Done)).Append(",\"total\":").Append(N(j.Total)).Append(",\"speed\":").Append(N(j.Speed))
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

    // Windows ends the whole helper, with every download, when something goes wrong while a line is read. This ends only the program that wrote the line.
    static DataReceivedEventHandler Safely(Process proc, StringBuilder err, DataReceivedEventHandler read)
    {
        return delegate(object o, DataReceivedEventArgs e)
        {
            try { read(o, e); }
            catch (Exception x) { lock (err) err.AppendLine("ERROR: " + x.Message); KillTree(proc); }
        };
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
                using (Web web = new Web())
                {
                    string want = null;
                    foreach (string l in web.DownloadString(Release + "SHA2-256SUMS").Split('\n'))
                        if (l.TrimEnd().EndsWith(" " + name, StringComparison.Ordinal)) want = l.Substring(0, 64);
                    web.DownloadFile(Release + name, zip);
                    if (want == null || Checksum(zip) != want) return "The yt-dlp download did not match its checksum, so it was not installed";
                }
                ZipFile.ExtractToDirectory(zip, Path.Combine(dir, "engine-" + id));
                // Running downloads keep the old copy. Only new ones read this file.
                string pointer = Path.Combine(dir, "engine.txt"), fresh = pointer + "." + id;
                File.WriteAllText(fresh, "engine-" + id);
                lock (PointerGate) Take(fresh, pointer);
                if (Get(ReadSettings(), "engine") != "") SaveSetting("engine", "");
                return null;
            }
            catch (Exception e) { return "Could not update yt-dlp: " + e.Message; }
            finally { RemoveFile(zip); }
        }
    }

    // Empty when it cannot run, because an antivirus took it or its folder is damaged. Then every version is newer, so Update repairs it.
    static string EngineVersion() { try { return Say(EnginePath(), "--version"); } catch (Exception) { return ""; } }

    static string Checksum(string file)
    {
        using (SHA256 sha = SHA256.Create()) using (FileStream s = File.OpenRead(file)) return BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
    }

    // Puts a finished file in the place of an old one, in one step
    static void Take(string fresh, string file) { if (File.Exists(file)) File.Replace(fresh, file, null); else File.Move(fresh, file); }

    // What earlier updates left here, also one that was stopped halfway
    static void RemoveLeftovers()
    {
        try
        {
            string keep = File.ReadAllText(Path.Combine(dir, "engine.txt")).Trim();
            foreach (string d in Directory.GetDirectories(dir, "engine-*")) if (Path.GetFileName(d) != keep) RemoveFolder(d);
        }
        catch (IOException) { } catch (UnauthorizedAccessException) { }
        foreach (string d in Directory.GetDirectories(dir, "update-*")) RemoveFolder(d);
        foreach (string f in Directory.GetFiles(dir, "download-*.zip")) RemoveFile(f);
        RemoveFile(Me + ".old"); // Windows keeps it until the helper before this one has ended, and then the next start removes it
    }

    // ---------- updates ----------

    class Web : WebClient
    {
        protected override WebRequest GetWebRequest(Uri address)
        {
            HttpWebRequest r = (HttpWebRequest)base.GetWebRequest(address);
            r.UserAgent = "YT-Download"; // GitHub refuses requests without a name
            r.Timeout = 20000; r.ReadWriteTimeout = 30000;
            return r;
        }
    }

    // "look" asks GitHub for newer versions, once a day at most. "yt-dlp" installs the new one, and "all" also a new version of this tool.
    // "page" gives the address of the page that replaces the button. An update can take minutes, so nobody waits for it here:
    // the button asks again until "step" is empty.
    static string Updates(string what)
    {
        string page = "", now, problem;
        if (what == "look")
        {
            Task t;
            lock (StepGate)
            {
                bool due = Math.Abs(Now - Num(Get(ReadSettings(), "checked"))) > 86400;
                if (due && step == "" && (looking == null || looking.IsCompleted)) looking = Task.Factory.StartNew(Look, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
                t = looking;
            }
            if (t != null) t.Wait(20000);
        }
        else if (what == "all" || what == "yt-dlp")
            lock (StepGate)
                if (step == "")
                {
                    step = "Looking for new versions"; trouble = "";
                    Thread t = new Thread(delegate() { InstallUpdates(what == "all"); });
                    t.IsBackground = true;
                    t.Start();
                }
        if (what == "page")
            lock (Gate)
            {
                if (setupPath == null) setupPath = "/setup/" + RandomHex(16) + "/";
                paired = "no"; // so that the page does not take another browser for this one
                page = "http://127.0.0.1:" + Port + setupPath + "#update";
            }
        lock (StepGate) { now = step; problem = trouble; }
        Dictionary<string, string> kept = ReadSettings();
        return "{\"ok\":true,\"version\":" + J(Version) + ",\"tool\":" + J(IsNewer(Get(kept, "tool"), Version) ? Get(kept, "tool") : "") + ",\"engine\":" + J(Get(kept, "engine")) +
            ",\"step\":" + J(now) + ",\"problem\":" + J(problem) + ",\"page\":" + J(page) + "}";
    }

    static bool IsNewer(string a, string b)
    {
        System.Version x, y;
        return System.Version.TryParse(a, out x) && (!System.Version.TryParse(b, out y) || x > y);
    }

    // The newest release of a project on GitHub, and the checksum of one of its files
    static string Newest(string project, string file, out string sum)
    {
        sum = "";
        string answer, version = "";
        using (Web web = new Web()) answer = web.DownloadString(Api + project + "/releases/latest");
        try
        {
            Dictionary<string, object> d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(answer);
            foreach (object o in (System.Collections.IEnumerable)d["assets"])
            {
                Dictionary<string, object> a = (Dictionary<string, object>)o;
                if (Text(a, "name") == file) sum = Text(a, "digest");
            }
            version = Text(d, "tag_name").TrimStart('v');
        }
        catch (Exception) { } // half an answer, or the login page of a hotel. The text of this error would hold all of it.
        if (!IsNewer(version, "")) throw new Exception("GitHub did not say which version is the newest");
        return version;
    }

    static void Look()
    {
        try
        {
            SaveSetting("checked", N(Now)); // first, so that a day without GitHub counts too
            string sum, engine;
            SaveSetting("tool", Newest(Tool, "", out sum));
            engine = Newest(Engine, "", out sum);
            SaveSetting("engine", IsNewer(engine, EngineVersion()) ? engine : "");
        }
        catch (Exception) { } // no news then, and tomorrow it asks again
    }

    static void Step(string text) { lock (StepGate) step = text; }

    static void InstallUpdates(bool all)
    {
        string problem = "", folder = Path.Combine(dir, "update-" + RandomHex(6));
        bool swapped = false;
        try
        {
            string sum, engine = Newest(Engine, "", out sum);
            if (IsNewer(engine, EngineVersion())) { Step("Downloading yt-dlp " + engine); problem = Update() ?? ""; }
            else SaveSetting("engine", "");
            if (all)
            {
                string version = Newest(Tool, ToolZip, out sum);
                SaveSetting("tool", version);
                // An older release never replaces this one
                if (IsNewer(version, Version)) { Prepare(version, sum, folder); Swap(folder); swapped = true; }
            }
        }
        catch (WebException e) { problem = "GitHub could not be reached, so the update did not finish. " + e.Message; }
        catch (Exception e) { problem = e.Message; }
        finally
        {
            RemoveFolder(folder);
            lock (StepGate) { trouble = problem; if (!swapped) step = ""; }
        }
    }

    // Downloads the new version, builds it and tries it, all in its own folder. Until then nothing of this version changes.
    static void Prepare(string version, string sum, string folder)
    {
        Step("Downloading YT Download " + version);
        Directory.CreateDirectory(folder);
        string zip = Path.Combine(folder, ToolZip);
        using (Web web = new Web()) web.DownloadFile(GitHub + Tool + "/releases/download/v" + version + "/" + ToolZip, zip);
        if (sum != "sha256:" + Checksum(zip)) throw new Exception("The new version did not match its checksum, so it was not installed");
        using (ZipArchive z = ZipFile.OpenRead(zip))
            foreach (ZipArchiveEntry e in z.Entries)
                if (Regex.IsMatch(e.FullName, @"^yt-download/(button/[\w-]+(\.[\w-]+)+|helper/helper\.cs)$")) e.ExtractToFile(Path.Combine(folder, e.Name));
        File.Delete(zip);
        Step("Building the new version");
        string built = Path.Combine(folder, "new.exe"), source = Path.Combine(folder, "helper.cs");
        // The same as in setup/windows.ps1
        Say(Path.Combine(RuntimeEnvironment.GetRuntimeDirectory(), "csc.exe"), "/nologo", "/optimize", "/target:winexe", "/out:" + built, "/r:System.IO.Compression.dll", "/r:System.IO.Compression.FileSystem.dll", source);
        if (!File.Exists(Path.Combine(folder, "button.js")) || !File.Exists(Path.Combine(folder, "setup.html")) || !File.Exists(built) || Say(built, "--version") != version)
            throw new Exception("The new version does not work here, so it was not installed. Get its zip from GitHub and run the setup in it");
    }

    // Runs a program that ends soon, and gives what it printed, or nothing when it failed
    static string Say(string program, params string[] args)
    {
        using (Process p = Run(program, new List<string>(args)))
        {
            StringBuilder said = new StringBuilder();
            p.OutputDataReceived += delegate(object o, DataReceivedEventArgs e) { if (e.Data != null) said.AppendLine(e.Data); };
            p.ErrorDataReceived += delegate { };
            p.BeginOutputReadLine(); p.BeginErrorReadLine();
            if (!p.WaitForExit(120000)) { KillTree(p); return ""; }
            p.WaitForExit(); // also waits until all output was read
            return p.ExitCode == 0 ? said.ToString().Trim() : "";
        }
    }

    // An antivirus can have a file open for a moment
    static void Patiently(Action work)
    {
        for (int i = 0; ; i++)
            try { work(); return; }
            catch (Exception e) { if (i == 50 || !(e is IOException || e is UnauthorizedAccessException)) throw; }
            finally { Thread.Sleep(i == 0 ? 0 : 100); }
    }

    // Replacing the program takes 2 steps in Windows, and the second one can fail
    static void KeepProgram() { if (!File.Exists(Me)) File.Move(Me + ".old", Me); }

    // Lets the running downloads finish, takes the new files and makes room for the new helper. It goes on with the queue.
    static void Swap(string folder)
    {
        lock (Gate) restarting = true;
        try
        {
            while (true)
            {
                int busy;
                bool read = false; // a panel still reads a playlist or a page
                lock (Gate)
                {
                    busy = downloading + converting - Jobs.FindAll(delegate(Job j) { lock (j) return j.State == "offline"; }).Count; // the ones without a connection only wait
                    foreach (KeyValuePair<string, Probe> e in Probes)
                        lock (e.Value.Items) read |= e.Value.Waiting > 0 || e.Key.StartsWith("L ", StringComparison.Ordinal) && DateTime.UtcNow - e.Value.Asked < TimeSpan.FromSeconds(3);
                }
                if (busy <= 0 && !read) break;
                Step(busy <= 0 ? "Waiting for the site to answer" : busy == 1 ? "Waiting for 1 download to finish" : "Waiting for " + busy + " downloads to finish");
                Thread.Sleep(200);
            }
            Step("Starting the new version");
            // The program comes last, because its version decides whether there is something to update. So after a stop in between, Update repairs everything.
            string built = Path.Combine(folder, "new.exe");
            foreach (string file in Directory.GetFiles(folder)) if (file != built) Patiently(delegate { Take(file, Path.Combine(dir, Path.GetFileName(file))); });
            Patiently(delegate { KeepProgram(); File.Replace(built, Me, Me + ".old", true); }); // a running program can only be renamed
        }
        catch { KeepProgram(); lock (Gate) restarting = false; Next(); throw; }
        lock (Gate) closing = true;
        listener.Stop();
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

    // Where to save. A folder that you chose and that is gone is told, and never replaced by another one.
    static string Folder(bool audio)
    {
        Dictionary<string, string> chosen = ReadSettings();
        string path = Get(chosen, "choose") != "" ? Get(chosen, audio ? "music" : "videos") : "";
        if (path == "") return UsualFolder(audio);
        if (!Directory.Exists(path)) throw new Pause("The folder " + path + " is gone. Connect its drive, or choose another folder in the settings", false);
        return path;
    }

    // What you chose and what only the helper knows, one "name=value" in each line. helper.py writes the same.
    static Dictionary<string, string> ReadSettings()
    {
        Dictionary<string, string> found = new Dictionary<string, string>();
        string file = Path.Combine(dir, "settings.txt");
        lock (FolderGate)
            if (File.Exists(file))
                Patiently(delegate { foreach (string l in File.ReadAllLines(file, Encoding.UTF8)) { int e = l.IndexOf('='); if (e > 0) found[l.Substring(0, e)] = l.Substring(e + 1); } });
        return found;
    }

    static void SaveSetting(string name, string value)
    {
        lock (FolderGate)
        {
            Dictionary<string, string> now = ReadSettings();
            now[name] = value;
            string file = Path.Combine(dir, "settings.txt"), text = "";
            foreach (KeyValuePair<string, string> e in now) text += e.Key + "=" + e.Value + "\n";
            Patiently(delegate { File.WriteAllText(file + ".new", text); Take(file + ".new", file); });
        }
    }

    static void Choose(string name)
    {
        string problem = "";
        try
        {
            string old = Get(ReadSettings(), name);
            if (name == "cookies")
            {
                string at = "";
                try { at = Path.GetDirectoryName(old); } catch (ArgumentException) { } // nothing chosen yet, or damaged settings
                if (!Directory.Exists(at)) at = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                string file = PickPath("Choose your cookies.txt", at, true);
                if (file == "") return;
                using (StreamReader r = new StreamReader(file))
                    if (!Regex.IsMatch(r.ReadLine() ?? "", "^#( Netscape)? HTTP Cookie File")) throw new Exception("This is not a cookies.txt file. Its first line has to be: # Netscape HTTP Cookie File");
                SaveSetting(name, file);
                SaveSetting("from", "file");
                ForgetLogins();
                return;
            }
            string path = PickPath("Where to save " + name, Directory.Exists(old) ? old : UsualFolder(name == "music"), false);
            if (path != "")
            {
                if (ReadByYtDlp(path) != path) throw new Exception("This folder has a name that cannot be used");
                try { string test = Path.Combine(path, ".yt-download-test"); File.WriteAllText(test, "test"); File.Delete(test); }
                catch (Exception e) { throw new Exception("This folder cannot be used: " + e.Message); }
                SaveSetting(name, path);
            }
        }
        catch (Exception e) { problem = e.Message; }
        finally { lock (FolderGate) { picking = ""; pickProblem = problem; } }
    }

    // Changes one of them if asked to, and tells all of them.
    // The folder window can stay open for minutes, and script managers give up on a request that takes so long.
    // So this never waits for it. The button asks again until "picking" is empty.
    static string Settings(Dictionary<string, string> f)
    {
        string name = Get(f, "pick"), choose = Get(f, "choose"), login = Get(f, "login"), from = Get(f, "from"), open, problem;
        if (name != "")
        {
            if (name != "music" && name != "videos" && name != "cookies") throw new Exception("Unknown folder");
            lock (FolderGate)
            {
                if (picking != "") throw new Exception("The window to choose is already open. Look behind the other windows");
                picking = name; pickProblem = "";
            }
            Thread t = new Thread(delegate() { Choose(name); });
            t.SetApartmentState(ApartmentState.STA); // Windows needs this for its own windows
            t.IsBackground = true;
            t.Start();
        }
        else if (choose != "") SaveSetting("choose", choose == "1" ? "1" : "");
        else if (login != "") { SaveSetting("login", login == "1" ? "1" : ""); ForgetLogins(); }
        else if (from != "")
        {
            if (from != "file" && !LoginBrowsers().Exists(delegate(string one) { return one.ToLowerInvariant() == from; })) throw new Exception("The login of this browser cannot be read");
            SaveSetting("from", from);
            ForgetLogins();
        }
        lock (FolderGate) { open = picking; problem = pickProblem; } // before the folders, so an empty one means that they are the new ones
        Dictionary<string, string> now = ReadSettings();
        StringBuilder b = new StringBuilder("{\"ok\":true,\"choose\":").Append(Get(now, "choose") != "" ? "true" : "false").Append(",\"picking\":").Append(J(open)).Append(",\"problem\":").Append(J(problem));
        foreach (string kind in new[] { "music", "videos" })
        {
            string path = Get(now, kind);
            if (path == "") path = UsualFolder(kind == "music");
            b.Append(",\"").Append(kind).Append("\":{\"path\":").Append(J(path)).Append(",\"gone\":").Append(Directory.Exists(path) ? "false" : "true").Append('}');
        }
        string cookies = Get(now, "cookies");
        return b.Append(",\"login\":").Append(Get(now, "login") != "" ? "true" : "false").Append(",\"from\":").Append(J(Get(now, "from"))).Append(",\"browsers\":").Append(J(LoginBrowsers()))
            .Append(",\"cookies\":{\"path\":").Append(J(cookies)).Append(",\"gone\":").Append(cookies == "" || File.Exists(cookies) ? "false" : "true").Append("}}").ToString();
    }

    // yt-dlp replaces %NAME% and $NAME in a path when Windows has such a variable. Such a folder would be another one.
    static string ReadByYtDlp(string path)
    {
        return Regex.Replace(path.Replace("%%", "%").Replace("$$", "$"), @"%([^%]+)%|\$(\w+)|\$\{([^}]*)\}", delegate(Match m)
        {
            return Environment.GetEnvironmentVariable(m.Groups[1].Value + m.Groups[2].Value + m.Groups[3].Value) ?? m.Value;
        });
    }

    static string PickPath(string title, string start, bool file)
    {
#if TEST
        string fake = Path.Combine(Environment.GetEnvironmentVariable("HOME"), "pick"); // the tests cannot click in a window
        if (File.Exists(fake)) { File.AppendAllText(fake + "ed", title + "|" + start + "\n"); return File.ReadAllText(fake, Encoding.UTF8); }
#endif
        return PathWindow.Open(title, start, file);
    }

    static string UsualFolder(bool audio)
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
        return double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out v) && !double.IsNaN(v) && !double.IsInfinity(v) ? v : 0;
    }

    // A title of a site can hold line breaks, or be as long as a book
    static string OneLine(string title)
    {
        title = Regex.Replace(title, @"[\x00-\x1f\x7f\u2028\u2029]+", " ");
        return title.Length > 300 ? title.Substring(0, 300) : title;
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

    static string J(List<string> list)
    {
        StringBuilder b = new StringBuilder("[");
        foreach (string s in list) b.Append(b.Length > 1 ? "," : "").Append(J(s));
        return b.Append(']').ToString();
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
