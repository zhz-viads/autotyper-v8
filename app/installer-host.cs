using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Windows.Forms;

[assembly: AssemblyTitle("AutoTyper V8 Setup")]
[assembly: AssemblyCompany("z-fdg")]
[assembly: AssemblyProduct("AutoTyper V8")]
[assembly: AssemblyVersion("8.0.0.0")]

internal static class Program
{
    const string AppExe = "\u81EA\u52A8\u6253\u5B57\u5668v8.exe";
    const string Guide = "\u4F7F\u7528\u8BF4\u660E.md";
    const string Product = "AutoTyper V8";
    static readonly string Root = Path.Combine(Environment.GetFolderPath(
        Environment.SpecialFolder.LocalApplicationData), "Programs", "AutoTyperV8");
    static readonly string LogPath = Path.Combine(Environment.GetFolderPath(
        Environment.SpecialFolder.LocalApplicationData), "AutoTyperV8", "installer.log");

    [STAThread]
    static int Main(string[] args)
    {
        bool quiet = Has(args, "--silent") || Has(args, "--uninstall-silent");
        try
        {
            Log("start " + String.Join(" ", args));
            if (Has(args, "--remove")) return Remove(args);
            if (Has(args, "--uninstall") || Has(args, "--uninstall-silent"))
                return Uninstall(quiet);
            return Install(quiet);
        }
        catch (Exception ex)
        {
            Log("ERROR " + ex);
            if (!quiet) MessageBox.Show(
                "\u5B89\u88C5\u5931\u8D25\u3002\r\n\r\n" + ex.Message +
                "\r\n\r\n\u65E5\u5FD7\uFF1A" + LogPath,
                Product, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    static int Install(bool quiet)
    {
        if (!quiet && MessageBox.Show(
            "\u5C06\u5B89\u88C5\u81EA\u52A8\u6253\u5B57\u5668 V8\uFF0C\u5E76\u521B\u5EFA\u684C\u9762\u548C\u5F00\u59CB\u83DC\u5355\u5FEB\u6377\u65B9\u5F0F\u3002\r\n\r\n\u662F\u5426\u7EE7\u7EED\uFF1F",
            Product, MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return 2;

        if (Process.GetProcessesByName(Path.GetFileNameWithoutExtension(AppExe)).Length > 0)
            throw new InvalidOperationException("\u8BF7\u5148\u9000\u51FA\u6B63\u5728\u8FD0\u884C\u7684\u81EA\u52A8\u6253\u5B57\u5668\u3002");

        string payload = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "payload.zip");
        if (!File.Exists(payload)) throw new FileNotFoundException("payload.zip missing");
        string stage = Root + ".new-" + Guid.NewGuid().ToString("N");
        string backup = Root + ".backup";
        Directory.CreateDirectory(stage);
        try
        {
            using (ZipArchive zip = ZipFile.OpenRead(payload)) ExtractSafe(zip, stage);
            Validate(stage);
            if (Directory.Exists(backup)) Directory.Delete(backup, true);
            if (Directory.Exists(Root)) Directory.Move(Root, backup);
            try
            {
                Directory.Move(stage, Root);
                File.Copy(Application.ExecutablePath, Path.Combine(Root, "Uninstall.exe"), true);
                Validate(Root);
                CreateShortcuts();
                if (Directory.Exists(backup)) Directory.Delete(backup, true);
            }
            catch
            {
                if (Directory.Exists(Root)) Directory.Delete(Root, true);
                if (Directory.Exists(backup)) Directory.Move(backup, Root);
                throw;
            }
        }
        finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }

        Log("installed " + Root);
        if (!quiet && MessageBox.Show(
            "\u5B89\u88C5\u5B8C\u6210\u3002\u662F\u5426\u73B0\u5728\u542F\u52A8\uFF1F",
            Product, MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
            StartApp();
        return 0;
    }

    static int Uninstall(bool quiet)
    {
        string current = Path.GetFullPath(Path.GetDirectoryName(Application.ExecutablePath));
        if (!Same(current, Root)) throw new InvalidOperationException("Invalid uninstall location.");
        if (!quiet && MessageBox.Show(
            "\u786E\u5B9A\u5378\u8F7D\u81EA\u52A8\u6253\u5B57\u5668 V8\uFF1F",
            Product, MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return 2;
        if (Process.GetProcessesByName(Path.GetFileNameWithoutExtension(AppExe)).Length > 0)
            throw new InvalidOperationException("\u8BF7\u5148\u9000\u51FA\u81EA\u52A8\u6253\u5B57\u5668\u3002");
        DeleteShortcuts();
        string helper = Path.Combine(Path.GetDirectoryName(LogPath), "uninstall-helper.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(helper));
        File.Copy(Application.ExecutablePath, helper, true);
        Process.Start(new ProcessStartInfo(helper,
            "--remove \"" + Root + "\" " + Process.GetCurrentProcess().Id) { UseShellExecute = false });
        return 0;
    }

    static int Remove(string[] args)
    {
        int at = Array.FindIndex(args, x => String.Equals(x, "--remove", StringComparison.OrdinalIgnoreCase));
        if (at < 0 || at + 2 >= args.Length || !Same(args[at + 1], Root)) return 4;
        int pid; if (!Int32.TryParse(args[at + 2], out pid)) return 4;
        try { Process.GetProcessById(pid).WaitForExit(15000); } catch { }
        if (Directory.Exists(Root)) Directory.Delete(Root, true);
        Log("uninstalled");
        return 0;
    }

    static void ExtractSafe(ZipArchive zip, string root)
    {
        string prefix = Path.GetFullPath(root + Path.DirectorySeparatorChar);
        foreach (ZipArchiveEntry entry in zip.Entries)
        {
            string path = Path.GetFullPath(Path.Combine(root, entry.FullName));
            if (!path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Invalid archive path.");
            if (String.IsNullOrEmpty(entry.Name)) { Directory.CreateDirectory(path); continue; }
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            entry.ExtractToFile(path, true);
        }
    }

    static void Validate(string root)
    {
        string[] files = { AppExe, Guide, Path.Combine("resources", "app.asar"),
            Path.Combine("resources", "app.asar.unpacked", "node_modules", "@koromix",
                "koffi-win32-x64", "win32_x64", "koffi.node") };
        foreach (string file in files) if (!File.Exists(Path.Combine(root, file)))
            throw new IOException("Installed file missing: " + file);
    }

    static void CreateShortcuts()
    {
        string exe = Path.Combine(Root, AppExe);
        Shortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Product + ".lnk"), exe, "");
        string menu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Product);
        Directory.CreateDirectory(menu);
        Shortcut(Path.Combine(menu, Product + ".lnk"), exe, "");
        Shortcut(Path.Combine(menu, "Uninstall.lnk"), Path.Combine(Root, "Uninstall.exe"), "--uninstall");
    }

    static void DeleteShortcuts()
    {
        Delete(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Product + ".lnk"));
        string menu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Product);
        if (Directory.Exists(menu)) Directory.Delete(menu, true);
    }

    static void Shortcut(string path, string target, string args)
    {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic link = shell.CreateShortcut(path);
        link.TargetPath = target; link.Arguments = args; link.WorkingDirectory = Root;
        link.IconLocation = target + ",0"; link.Save();
    }

    static void StartApp() { Process.Start(new ProcessStartInfo(Path.Combine(Root, AppExe)) { WorkingDirectory = Root, UseShellExecute = true }); }
    static void Delete(string path) { if (File.Exists(path)) File.Delete(path); }
    static bool Same(string a, string b) { return String.Equals(Path.GetFullPath(a).TrimEnd('\\'), Path.GetFullPath(b).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase); }
    static bool Has(string[] args, string value) { return Array.Exists(args, x => String.Equals(x, value, StringComparison.OrdinalIgnoreCase)); }
    static void Log(string text) { Directory.CreateDirectory(Path.GetDirectoryName(LogPath)); File.AppendAllText(LogPath, DateTime.Now.ToString("s") + " " + text + Environment.NewLine, Encoding.UTF8); }
}
