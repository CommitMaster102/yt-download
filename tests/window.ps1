# Uses the window of Windows that chooses a folder or a file the way a person would, but only with messages to that one window.
# An empty folder is a click on Cancel.
param([string]$Title, [string]$Folder)
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public static class Window {
    delegate bool Each(IntPtr w, IntPtr x);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string kind, string title);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, Each e, IntPtr x);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr w, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr w);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr w, int i);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr w, uint m, IntPtr a, string b);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr w, uint m, IntPtr a, IntPtr b);
    public static string Use(string title, string folder) {
        IntPtr w = IntPtr.Zero;
        for (int i = 0; i < 200 && (w == IntPtr.Zero || !IsWindowVisible(w)); i++) { Thread.Sleep(50); w = FindWindow("#32770", title); }
        if (w == IntPtr.Zero) return "no window";
        Thread.Sleep(700);
        string about = "topmost " + ((GetWindowLong(w, -20) & 8) != 0) + ", in front " + (GetForegroundWindow() == w);
        IntPtr edit = IntPtr.Zero;
        EnumChildWindows(w, delegate(IntPtr c, IntPtr x) { StringBuilder s = new StringBuilder(99); GetClassName(c, s, 99); if (s.ToString() == "Edit" && (GetDlgCtrlID(c) == 1152 || GetDlgCtrlID(c) == 1148)) edit = c; return true; }, IntPtr.Zero);
        if (folder != "") { SendMessage(edit, 0xC, IntPtr.Zero, folder); Thread.Sleep(200); }
        // The first click goes into the folder, and the next one takes it
        for (int i = 0; i < 10 && IsWindowVisible(w); i++) { PostMessage(w, 0x111, (IntPtr)(folder == "" ? 2 : 1), IntPtr.Zero); Thread.Sleep(800); }
        return about + (IsWindowVisible(w) ? ", still open" : ", closed");
    }
}
'@
[Window]::Use($Title, $Folder)
