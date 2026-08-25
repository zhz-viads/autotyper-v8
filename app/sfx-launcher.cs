using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Auto Typer V8")]
[assembly: AssemblyCompany("z-fdg")]
[assembly: AssemblyProduct("Auto Typer V8")]
[assembly: AssemblyVersion("8.0.0.0")]

internal static class Program
{
    const string ResourceName = "AutoTyper.Payload.zip";
    const string AppExe = "\u81EA\u52A8\u6253\u5B57\u5668v8.exe";
    const string ReadyFile = ".autotyper-v8-ready";

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            string cache = EnsurePayload();
            if (HasArg(args, "--self-test")) return Validate(cache) ? 0 : 3;

            string exe = Path.Combine(cache, AppExe);
            ProcessStartInfo start = new ProcessStartInfo(exe);
            start.WorkingDirectory = cache;
            start.UseShellExecute = true;
            start.Arguments = ForwardArgs(args);
            Process.Start(start);
            return 0;
        }
        catch (Exception ex)
        {
            if (!HasArg(args, "--self-test"))
                MessageBox.Show("Auto Typer V8 could not start.\r\n\r\n" + ex.Message,
                    "Auto Typer V8", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    static string EnsurePayload()
    {
        Assembly assembly = Assembly.GetExecutingAssembly();
        string hash;
        using (Stream input = assembly.GetManifestResourceStream(ResourceName))
        using (SHA256 sha = SHA256.Create())
            hash = Hex(sha.ComputeHash(input)).Substring(0, 20);

        string root = Path.Combine(Environment.GetFolderPath(
            Environment.SpecialFolder.LocalApplicationData), "AutoTyperV8", "cache");
        string target = Path.Combine(root, hash);
        if (Validate(target)) return target;

        Directory.CreateDirectory(root);
        using (Mutex mutex = new Mutex(false, "Local\\AutoTyperV8_" + hash))
        {
            if (!mutex.WaitOne(TimeSpan.FromMinutes(5)))
                throw new IOException("Timed out while preparing the application cache.");
            try
            {
                if (Validate(target)) return target;
                string temp = target + ".building-" + Guid.NewGuid().ToString("N");
                Directory.CreateDirectory(temp);
                try
                {
                    using (Stream input = assembly.GetManifestResourceStream(ResourceName))
                    using (ZipArchive zip = new ZipArchive(input, ZipArchiveMode.Read))
                        ExtractSafe(zip, temp);
                    File.WriteAllText(Path.Combine(temp, ReadyFile), hash, Encoding.ASCII);
                    if (Directory.Exists(target)) Directory.Delete(target, true);
                    Directory.Move(temp, target);
                }
                finally { if (Directory.Exists(temp)) Directory.Delete(temp, true); }
            }
            finally { mutex.ReleaseMutex(); }
        }
        if (!Validate(target)) throw new IOException("The extracted application is incomplete.");
        return target;
    }

    static void ExtractSafe(ZipArchive zip, string root)
    {
        string prefix = Path.GetFullPath(root + Path.DirectorySeparatorChar);
        foreach (ZipArchiveEntry entry in zip.Entries)
        {
            string path = Path.GetFullPath(Path.Combine(root, entry.FullName));
            if (!path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("The embedded archive contains an invalid path.");
            if (String.IsNullOrEmpty(entry.Name)) { Directory.CreateDirectory(path); continue; }
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            entry.ExtractToFile(path, true);
        }
    }

    static bool Validate(string root)
    {
        if (String.IsNullOrEmpty(root) || !Directory.Exists(root)) return false;
        return File.Exists(Path.Combine(root, ReadyFile)) &&
            File.Exists(Path.Combine(root, AppExe)) &&
            File.Exists(Path.Combine(root, "resources", "app.asar")) &&
            File.Exists(Path.Combine(root, "resources", "app.asar.unpacked", "node_modules",
                "@koromix", "koffi-win32-x64", "win32_x64", "koffi.node"));
    }

    static bool HasArg(string[] args, string value)
    {
        foreach (string arg in args)
            if (String.Equals(arg, value, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    static string ForwardArgs(string[] args)
    {
        StringBuilder text = new StringBuilder();
        foreach (string arg in args)
        {
            if (String.Equals(arg, "--self-test", StringComparison.OrdinalIgnoreCase)) continue;
            if (text.Length > 0) text.Append(' ');
            text.Append('"').Append(arg.Replace("\\", "\\\\").Replace("\"", "\\\"")).Append('"');
        }
        return text.ToString();
    }

    static string Hex(byte[] bytes)
    {
        StringBuilder text = new StringBuilder(bytes.Length * 2);
        foreach (byte value in bytes) text.Append(value.ToString("x2"));
        return text.ToString();
    }
}
