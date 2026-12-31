using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Management;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Antigravity <-> Muse Bridge Installer")]
[assembly: AssemblyDescription("Standalone Windows GUI/CLI installer and uninstaller for Antigravity <-> Muse Bridge")]
[assembly: AssemblyCompany("kaite0481")]
[assembly: AssemblyProduct("Antigravity <-> Muse Bridge")]
[assembly: AssemblyCopyright("MIT License")]
[assembly: AssemblyVersion("3.3.2.0")]
[assembly: AssemblyFileVersion("3.3.2.0")]

namespace AntigravityMuseBridgeInstaller
{
    internal static class InstallerInfo
    {
        public const string Version = "3.3.2";
        public const string RepoUrl = "https://github.com/kaite0481/antigravity-muse-bridge";
        public const string PayloadResourceName = "MuseBridgePayload.zip";
        public const string LogoResourceName = "MuseBridgeLogo.png";
        public const string StartupShortcutName = "AntigravityMuseBridge.lnk";
        public const int DefaultPort = 18790;
        public const int DefaultCdpPort = 9229;
        public const int MinNodeMajor = 22;
        public const string MusePolicySubKey = @"Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments";
        public const string MusePolicyValueName = "Muse.Root.exe";
        public const string MuseAumid = @"shell:AppsFolder\Facebook.Muse_8xx8rvfyw5nnt!App";
    }

    internal sealed class CliOptions
    {
        public string Mode = "gui";
        public string InstallDir = null;
        public bool SkipAutostart = false;
        public bool NoBrowser = false;
        public bool NoAutoNode = false;
        public bool PurgeData = false;
        public bool Quiet = false;
        public bool EnableDesktopCdp = false;
        public bool DisableDesktopCdp = false;
        public bool RestartAntigravity = false;
        public int CdpPort = InstallerInfo.DefaultCdpPort;
        public string LogFile = null;
        public string ParseError = null;
    }

    internal sealed class BridgeStatus
    {
        public string version;
        public bool installed;
        public string installDir;
        public bool pluginInstalled;
        public string pluginVersion;
        public bool autostartEnabled;
        public bool daemonHealthy;
        public string nodePath;
        public string nodeVersion;
        public int port;
        public bool museDesktopInstalled;
        public bool museDesktopPolicyEnabled;
        public bool museDesktopCdpOnline;
        public int museDesktopCdpPort;
    }

    internal sealed class NodeProbeResult
    {
        public string Path;
        public string VersionText;
        public int Major;
        public bool IsValid;
    }

    internal sealed class Logger
    {
        private readonly object _sync = new object();
        private readonly string _logFile;
        private readonly Action<string> _sink;

        public Logger(string logFile, Action<string> sink)
        {
            _logFile = string.IsNullOrWhiteSpace(logFile) ? null : Path.GetFullPath(logFile);
            _sink = sink;
            if (_logFile != null)
            {
                string parent = Path.GetDirectoryName(_logFile);
                if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
                {
                    Directory.CreateDirectory(parent);
                }
            }
        }

        public void Log(string message)
        {
            string line = string.Format("[{0}] {1}", DateTime.Now.ToString("HH:mm:ss"), message);
            lock (_sync)
            {
                if (_logFile != null)
                {
                    try
                    {
                        using (var writer = new StreamWriter(_logFile, true, new UTF8Encoding(false)))
                        {
                            writer.WriteLine(line);
                        }
                    }
                    catch
                    {
                    }
                }
            }
            if (_sink != null)
            {
                _sink(line);
            }
        }

        public void Raw(string message)
        {
            lock (_sync)
            {
                if (_logFile != null)
                {
                    try
                    {
                        using (var writer = new StreamWriter(_logFile, true, new UTF8Encoding(false)))
                        {
                            writer.WriteLine(message);
                        }
                    }
                    catch
                    {
                    }
                }
            }
            if (_sink != null)
            {
                _sink(message);
            }
        }
    }

    internal static class InstallerCore
    {
        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);

        public static string GetDefaultInstallDir()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "AntigravityMuseBridge");
        }

        public static string GetBridgeHome()
        {
            string envHome = Environment.GetEnvironmentVariable("MUSE_BRIDGE_HOME");
            if (!string.IsNullOrWhiteSpace(envHome))
            {
                return Path.GetFullPath(envHome.Trim());
            }
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".antigravity-muse-bridge");
        }

        public static string GetPluginDestDir()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @".gemini\config\plugins\muse-bridge");
        }

        public static string GetAgyExePath()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @".gemini\bin\agy.exe");
        }

        public static string GetStartupShortcutPath()
        {
            string startup = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
            return Path.Combine(startup, InstallerInfo.StartupShortcutName);
        }

        public static string NormalizeDir(string path)
        {
            if (string.IsNullOrWhiteSpace(path))
            {
                return GetDefaultInstallDir();
            }
            return Path.GetFullPath(path.Trim()).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        }

        public static int GetConfiguredPort()
        {
            string cfgPath = Path.Combine(GetBridgeHome(), "config.json");
            if (File.Exists(cfgPath))
            {
                try
                {
                    string raw = File.ReadAllText(cfgPath, Encoding.UTF8);
                    var dict = DeserializeDict(raw);
                    object portObj;
                    if (dict != null && dict.TryGetValue("port", out portObj) && portObj != null)
                    {
                        int parsed;
                        if (int.TryParse(portObj.ToString(), out parsed) && parsed > 0 && parsed < 65536)
                        {
                            return parsed;
                        }
                    }
                }
                catch
                {
                }
            }
            return InstallerInfo.DefaultPort;
        }

        public static BridgeStatus CollectStatus(string installDir)
        {
            string dir = NormalizeDir(installDir);
            string pluginDir = GetPluginDestDir();
            string pluginJson = Path.Combine(pluginDir, "plugin.json");
            int port = GetConfiguredPort();
            NodeProbeResult node = ProbeNode();

            string pluginVersion = null;
            bool pluginInstalled = File.Exists(pluginJson) && File.Exists(Path.Combine(pluginDir, "mcp_config.json"));
            if (File.Exists(pluginJson))
            {
                try
                {
                    var dict = DeserializeDict(File.ReadAllText(pluginJson, Encoding.UTF8));
                    object verObj;
                    if (dict != null && dict.TryGetValue("version", out verObj) && verObj != null)
                    {
                        pluginVersion = verObj.ToString();
                    }
                }
                catch
                {
                }
            }

            int cdpPort = GetConfiguredCdpPort();
            var status = new BridgeStatus();
            status.version = InstallerInfo.Version;
            status.installed = File.Exists(Path.Combine(dir, @"daemon\server.mjs"));
            status.installDir = dir;
            status.pluginInstalled = pluginInstalled;
            status.pluginVersion = pluginVersion;
            status.autostartEnabled = File.Exists(GetStartupShortcutPath());
            status.daemonHealthy = CheckDaemonHealth(port, 1000);
            status.nodePath = node.Path;
            status.nodeVersion = node.VersionText;
            status.port = port;
            status.museDesktopInstalled = CheckMuseDesktopInstalled();
            status.museDesktopPolicyEnabled = CheckMuseDesktopCdpPolicy(cdpPort);
            status.museDesktopCdpOnline = CheckMuseDesktopCdpOnline(cdpPort);
            status.museDesktopCdpPort = cdpPort;
            return status;
        }

        public static int GetConfiguredCdpPort()
        {
            string cfgPath = Path.Combine(GetBridgeHome(), "config.json");
            if (File.Exists(cfgPath))
            {
                try
                {
                    var dict = DeserializeDict(File.ReadAllText(cfgPath, Encoding.UTF8));
                    object mdObj;
                    if (dict != null && dict.TryGetValue("museDesktop", out mdObj))
                    {
                        var md = mdObj as Dictionary<string, object>;
                        object pObj;
                        if (md != null && md.TryGetValue("cdpPort", out pObj) && pObj != null)
                        {
                            int parsed;
                            if (int.TryParse(pObj.ToString(), out parsed) && parsed >= 1024 && parsed <= 65535)
                            {
                                return parsed;
                            }
                        }
                    }
                }
                catch
                {
                }
            }
            return InstallerInfo.DefaultCdpPort;
        }

        public static bool CheckMuseDesktopInstalled()
        {
            try
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string pkgData = Path.Combine(localAppData, @"Packages\Facebook.Muse_8xx8rvfyw5nnt");
                if (Directory.Exists(pkgData)) return true;
                string aliasDir = Path.Combine(localAppData, @"Microsoft\WindowsApps\Facebook.Muse_8xx8rvfyw5nnt");
                if (Directory.Exists(aliasDir)) return true;
            }
            catch
            {
            }
            return false;
        }

        public static bool CheckMuseDesktopCdpPolicy(int port)
        {
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(InstallerInfo.MusePolicySubKey, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(InstallerInfo.MusePolicyValueName);
                    if (val == null) return false;
                    string s = val.ToString();
                    return s.IndexOf("--remote-debugging-port=", StringComparison.OrdinalIgnoreCase) >= 0;
                }
            }
            catch
            {
                return false;
            }
        }

        public static bool CheckMuseDesktopCdpOnline(int port)
        {
            try
            {
                string url = string.Format("http://127.0.0.1:{0}/json/version", port);
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Proxy = null;
                req.Timeout = 1000;
                req.ReadWriteTimeout = 1000;
                req.KeepAlive = false;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)resp.StatusCode != 200) return false;
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        string body = sr.ReadToEnd();
                        return body.IndexOf("webSocketDebuggerUrl", StringComparison.OrdinalIgnoreCase) >= 0;
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        public static void ApplyDesktopCdpPolicyDirect(int port, Logger log)
        {
            using (RegistryKey key = Registry.LocalMachine.CreateSubKey(InstallerInfo.MusePolicySubKey))
            {
                if (key == null) throw new InvalidOperationException("Failed to open HKLM WebView2 policy key.");
                key.SetValue(InstallerInfo.MusePolicyValueName, "--remote-debugging-port=" + port, RegistryValueKind.String);
            }
            log.Log(string.Format("[OK] Wrote HKLM policy {0} = --remote-debugging-port={1}", InstallerInfo.MusePolicyValueName, port));
            RestartMuseDesktop(log);
        }

        public static void RemoveDesktopCdpPolicyDirect(Logger log)
        {
            using (RegistryKey key = Registry.LocalMachine.OpenSubKey(InstallerInfo.MusePolicySubKey, true))
            {
                if (key != null)
                {
                    key.DeleteValue(InstallerInfo.MusePolicyValueName, false);
                    log.Log("[OK] Removed HKLM policy value: " + InstallerInfo.MusePolicyValueName);
                }
            }
            RestartMuseDesktop(log);
        }

        public static string DetectAntigravityDesktopPath()
        {
            try
            {
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT ExecutablePath FROM Win32_Process WHERE Name = 'Antigravity.exe'"))
                {
                    foreach (ManagementObject obj in searcher.Get())
                    {
                        try
                        {
                            string exe = obj["ExecutablePath"] as string;
                            if (!string.IsNullOrEmpty(exe) && File.Exists(exe))
                            {
                                return exe;
                            }
                        }
                        finally
                        {
                            obj.Dispose();
                        }
                    }
                }
            }
            catch
            {
            }

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string[] candidates = new string[]
            {
                Path.Combine(localAppData, @"Programs\antigravity\Antigravity.exe"),
                Path.Combine(localAppData, @"Programs\Antigravity\Antigravity.exe"),
                Path.Combine(programFiles, @"Antigravity\Antigravity.exe")
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (File.Exists(candidates[i])) return candidates[i];
            }
            return null;
        }

        public static bool IsAntigravityDesktopRunning()
        {
            try
            {
                Process[] procs = Process.GetProcessesByName("Antigravity");
                bool any = procs.Length > 0;
                for (int i = 0; i < procs.Length; i++)
                {
                    try { procs[i].Dispose(); } catch { }
                }
                return any;
            }
            catch
            {
                return false;
            }
        }

        public static bool RestartAntigravityDesktop(Logger log)
        {
            string exePath = DetectAntigravityDesktopPath();
            if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath))
            {
                if (log != null) log.Log("[WARN] Antigravity.exe path not found; skipped automatic restart.");
                return false;
            }

            if (log != null) log.Log("[INFO] Gracefully closing running Antigravity Desktop instances...");
            try
            {
                Process[] procs = Process.GetProcessesByName("Antigravity");
                for (int i = 0; i < procs.Length; i++)
                {
                    try
                    {
                        if (procs[i].MainWindowHandle != IntPtr.Zero)
                        {
                            procs[i].CloseMainWindow();
                        }
                    }
                    catch { }
                    finally { procs[i].Dispose(); }
                }
            }
            catch { }

            DateTime deadline = DateTime.UtcNow.AddSeconds(6);
            while (DateTime.UtcNow < deadline && IsAntigravityDesktopRunning())
            {
                Thread.Sleep(250);
            }

            if (IsAntigravityDesktopRunning())
            {
                try
                {
                    Process[] left = Process.GetProcessesByName("Antigravity");
                    for (int i = 0; i < left.Length; i++)
                    {
                        try { left[i].Kill(); left[i].WaitForExit(2000); } catch { }
                        finally { left[i].Dispose(); }
                    }
                }
                catch { }
                Thread.Sleep(900);
            }
            else
            {
                Thread.Sleep(600);
            }

            try
            {
                Process.Start(new ProcessStartInfo(exePath)
                {
                    UseShellExecute = true,
                    WorkingDirectory = Path.GetDirectoryName(exePath)
                });
                if (log != null) log.Log("[OK] Relaunched Antigravity Desktop: " + exePath);
                return true;
            }
            catch (Exception ex)
            {
                if (log != null) log.Log("[WARN] Failed to relaunch Antigravity Desktop: " + ex.Message);
                return false;
            }
        }

        private static void RestartMuseDesktop(Logger log)
        {
            try
            {
                Process[] procs = Process.GetProcessesByName("Muse.Root");
                for (int i = 0; i < procs.Length; i++)
                {
                    try { procs[i].Kill(); procs[i].WaitForExit(3000); } catch { }
                    finally { procs[i].Dispose(); }
                }
            }
            catch
            {
            }
            Thread.Sleep(1500);
            try
            {
                Process.Start(new ProcessStartInfo("explorer.exe", InstallerInfo.MuseAumid) { UseShellExecute = true });
                log.Log("[OK] Relaunched Muse Desktop via Explorer shell activation.");
            }
            catch (Exception ex)
            {
                log.Log("[WARN] Failed to relaunch Muse Desktop: " + ex.Message);
            }
        }

        public static bool RunElevatedPolicyHelper(bool enable, int port, Logger log)
        {
            try
            {
                string args = enable
                    ? string.Format("--apply-desktop-cdp-policy --cdp-port {0}", port)
                    : "--remove-desktop-cdp-policy";
                var psi = new ProcessStartInfo();
                psi.FileName = Application.ExecutablePath;
                psi.Arguments = args;
                psi.Verb = "runas";
                psi.UseShellExecute = true;
                using (Process proc = Process.Start(psi))
                {
                    if (proc == null) return false;
                    proc.WaitForExit(30000);
                    bool ok = proc.ExitCode == 0;
                    log.Log(string.Format("[{0}] Elevated policy helper exited with code {1}.", ok ? "OK" : "ERROR", proc.ExitCode));
                    return ok;
                }
            }
            catch (Exception ex)
            {
                log.Log("[ERROR] Elevated policy helper canceled or failed: " + ex.Message);
                return false;
            }
        }

        public static string SerializeJson(object value)
        {
            var serializer = new JavaScriptSerializer();
            return serializer.Serialize(value);
        }

        public static Dictionary<string, object> DeserializeDict(string json)
        {
            var serializer = new JavaScriptSerializer();
            return serializer.Deserialize<Dictionary<string, object>>(json);
        }

        private static string JsonString(string value)
        {
            var sb = new StringBuilder();
            sb.Append('"');
            if (value != null)
            {
                for (int i = 0; i < value.Length; i++)
                {
                    char c = value[i];
                    if (c == '\\') sb.Append("\\\\");
                    else if (c == '"') sb.Append("\\\"");
                    else if (c == '\b') sb.Append("\\b");
                    else if (c == '\f') sb.Append("\\f");
                    else if (c == '\n') sb.Append("\\n");
                    else if (c == '\r') sb.Append("\\r");
                    else if (c == '\t') sb.Append("\\t");
                    else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                    else sb.Append(c);
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        public static NodeProbeResult ProbeNode()
        {
            var candidates = new List<string>();
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            string[] parts = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < parts.Length; i++)
            {
                string part = parts[i].Trim().Trim('"');
                if (part.Length == 0) continue;
                try
                {
                    string candidate = Path.Combine(part, "node.exe");
                    if (File.Exists(candidate)) AddUniquePath(candidates, candidate);
                }
                catch
                {
                }
            }

            AddUniqueIfExists(candidates, @"C:\Program Files\nodejs\node.exe");
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!string.IsNullOrEmpty(programFiles))
            {
                AddUniqueIfExists(candidates, Path.Combine(programFiles, @"nodejs\node.exe"));
            }
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrEmpty(localAppData))
            {
                AddUniqueIfExists(candidates, Path.Combine(localAppData, @"Programs\nodejs\node.exe"));
            }

            var best = new NodeProbeResult();
            for (int i = 0; i < candidates.Count; i++)
            {
                NodeProbeResult probed = ProbeSingleNode(candidates[i]);
                if (probed.IsValid)
                {
                    return probed;
                }
                if (best.Path == null && probed.Path != null)
                {
                    best = probed;
                }
            }
            return best;
        }

        private static void AddUniqueIfExists(List<string> list, string path)
        {
            if (File.Exists(path)) AddUniquePath(list, path);
        }

        private static void AddUniquePath(List<string> list, string path)
        {
            string full = Path.GetFullPath(path);
            for (int i = 0; i < list.Count; i++)
            {
                if (string.Equals(list[i], full, StringComparison.OrdinalIgnoreCase)) return;
            }
            list.Add(full);
        }

        private static NodeProbeResult ProbeSingleNode(string exePath)
        {
            var res = new NodeProbeResult();
            res.Path = exePath;
            try
            {
                var psi = new ProcessStartInfo();
                psi.FileName = exePath;
                psi.Arguments = "--version";
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.CreateNoWindow = true;
                using (var proc = Process.Start(psi))
                {
                    if (proc == null) return res;
                    string output = proc.StandardOutput.ReadToEnd().Trim();
                    proc.WaitForExit(5000);
                    if (proc.ExitCode == 0 && output.Length > 0)
                    {
                        res.VersionText = output;
                        Match m = Regex.Match(output, @"v?(\d+)\.");
                        if (m.Success)
                        {
                            int major;
                            if (int.TryParse(m.Groups[1].Value, out major))
                            {
                                res.Major = major;
                                res.IsValid = major >= InstallerInfo.MinNodeMajor;
                            }
                        }
                    }
                }
            }
            catch
            {
            }
            return res;
        }

        private static void RefreshPathFromRegistry()
        {
            try
            {
                string machine = Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.Machine) ?? string.Empty;
                string user = Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User) ?? string.Empty;
                string combined = machine;
                if (user.Length > 0)
                {
                    combined = combined.Length > 0 ? (combined.TrimEnd(';') + ";" + user) : user;
                }
                if (combined.Length > 0)
                {
                    Environment.SetEnvironmentVariable("PATH", combined, EnvironmentVariableTarget.Process);
                }
            }
            catch
            {
            }
        }

        private static bool InstallNodeViaWinget(Logger log)
        {
            log.Log("[INFO] Attempting to install Node.js LTS (>= 22) via winget...");
            try
            {
                var psi = new ProcessStartInfo();
                psi.FileName = "winget.exe";
                psi.Arguments = "install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements";
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.CreateNoWindow = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;

                using (var proc = Process.Start(psi))
                {
                    if (proc == null) return false;
                    proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                    {
                        if (!string.IsNullOrWhiteSpace(e.Data)) log.Log("  [winget] " + e.Data.Trim());
                    };
                    proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                    {
                        if (!string.IsNullOrWhiteSpace(e.Data)) log.Log("  [winget] " + e.Data.Trim());
                    };
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    if (!proc.WaitForExit(300000))
                    {
                        try { proc.Kill(); } catch { }
                        log.Log("[ERROR] winget install timed out after 5 minutes.");
                        return false;
                    }
                    log.Log(string.Format("[INFO] winget exited with code {0}.", proc.ExitCode));
                }
                RefreshPathFromRegistry();
                return true;
            }
            catch (Exception ex)
            {
                log.Log("[ERROR] Failed to launch winget: " + ex.Message);
                return false;
            }
        }

        public static bool VerifyEmbeddedResources(out string error)
        {
            error = null;
            var asm = Assembly.GetExecutingAssembly();
            using (Stream payload = asm.GetManifestResourceStream(InstallerInfo.PayloadResourceName))
            {
                if (payload == null || payload.Length < 1024)
                {
                    error = "Embedded resource missing or too small: " + InstallerInfo.PayloadResourceName;
                    return false;
                }
            }
            using (Stream logo = asm.GetManifestResourceStream(InstallerInfo.LogoResourceName))
            {
                if (logo == null || logo.Length < 128)
                {
                    error = "Embedded resource missing or too small: " + InstallerInfo.LogoResourceName;
                    return false;
                }
            }
            return true;
        }

        public static bool CheckDaemonHealth(int port, int timeoutMs)
        {
            try
            {
                string url = string.Format("http://127.0.0.1:{0}/api/v1/health", port);
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Proxy = null;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.KeepAlive = false;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)resp.StatusCode != 200) return false;
                    using (var stream = resp.GetResponseStream())
                    {
                        if (stream == null) return false;
                        using (var reader = new StreamReader(stream, Encoding.UTF8))
                        {
                            string body = reader.ReadToEnd();
                            var dict = DeserializeDict(body);
                            object okObj;
                            if (dict != null && dict.TryGetValue("ok", out okObj) && okObj is bool)
                            {
                                return (bool)okObj;
                            }
                            return body.IndexOf("\"ok\":true", StringComparison.OrdinalIgnoreCase) >= 0;
                        }
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        private static bool IsPortOpen(int port)
        {
            try
            {
                using (var client = new TcpClient())
                {
                    IAsyncResult ar = client.BeginConnect("127.0.0.1", port, null, null);
                    bool connected = ar.AsyncWaitHandle.WaitOne(250, false);
                    if (!connected) return false;
                    client.EndConnect(ar);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void KillProcessSafely(int pid, string reason, Logger log)
        {
            if (pid <= 0 || pid == Process.GetCurrentProcess().Id) return;
            try
            {
                using (var p = Process.GetProcessById(pid))
                {
                    string pName = p.ProcessName.ToLowerInvariant();
                    if (pName.IndexOf("antigravity") >= 0 || pName.IndexOf("language_server") >= 0)
                    {
                        return;
                    }
                    p.Kill();
                    p.WaitForExit(3000);
                    log.Log(string.Format("[OK] Stopped {0} (PID {1}: {2})", p.ProcessName, pid, reason));
                }
            }
            catch
            {
            }
        }

        private static void StopBridgeProcesses(string targetInstallDir, bool stopMcpInInstallDir, Logger log)
        {
            int selfPid = Process.GetCurrentProcess().Id;
            string normTarget = string.IsNullOrEmpty(targetInstallDir) ? null : NormalizeDir(targetInstallDir).ToLowerInvariant();
            string normTargetSlash = normTarget == null ? null : normTarget.Replace('\\', '/');

            try
            {
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, Name, CommandLine FROM Win32_Process WHERE Name = 'wscript.exe' OR Name = 'node.exe'"))
                {
                    foreach (ManagementObject obj in searcher.Get())
                    {
                        try
                        {
                            object pidObj = obj["ProcessId"];
                            if (pidObj == null) continue;
                            int pid = Convert.ToInt32(pidObj);
                            if (pid == selfPid) continue;

                            string name = (obj["Name"] ?? string.Empty).ToString().ToLowerInvariant();
                            string cmd = (obj["CommandLine"] ?? string.Empty).ToString().ToLowerInvariant();

                            if (name == "wscript.exe" && cmd.IndexOf("launch-daemon-hidden.vbs", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                KillProcessSafely(pid, "launch-daemon-hidden.vbs", log);
                            }
                            else if (name == "node.exe" &&
                                     (cmd.IndexOf(@"daemon\server.mjs", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                      cmd.IndexOf("daemon/server.mjs", StringComparison.OrdinalIgnoreCase) >= 0))
                            {
                                KillProcessSafely(pid, "daemon/server.mjs", log);
                            }
                            else if (stopMcpInInstallDir && name == "node.exe" && normTarget != null &&
                                     cmd.IndexOf("mcp-stdio.mjs", StringComparison.OrdinalIgnoreCase) >= 0 &&
                                     (cmd.IndexOf(normTarget, StringComparison.OrdinalIgnoreCase) >= 0 ||
                                      cmd.IndexOf(normTargetSlash, StringComparison.OrdinalIgnoreCase) >= 0))
                            {
                                KillProcessSafely(pid, "installDir mcp-stdio.mjs", log);
                            }
                        }
                        finally
                        {
                            obj.Dispose();
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                log.Log("[WARN] WMI process scan failed: " + ex.Message);
            }

            string pidFile = Path.Combine(GetBridgeHome(), "daemon.pid");
            if (File.Exists(pidFile))
            {
                try
                {
                    string raw = File.ReadAllText(pidFile, Encoding.UTF8).Trim();
                    int pid;
                    if (int.TryParse(raw, out pid) && pid > 0)
                    {
                        try
                        {
                            using (var proc = Process.GetProcessById(pid))
                            {
                                string pName = proc.ProcessName.ToLowerInvariant();
                                if (pName == "node" || pName == "wscript")
                                {
                                    KillProcessSafely(pid, "daemon.pid", log);
                                }
                            }
                        }
                        catch
                        {
                        }
                    }
                }
                catch
                {
                }
                try { File.Delete(pidFile); } catch { }
            }
        }

        private static void WaitForPortClosed(int port, int maxWaitMs)
        {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < maxWaitMs)
            {
                if (!IsPortOpen(port)) return;
                Thread.Sleep(250);
            }
        }

        private static void ExtractPayloadZip(string installDir, Logger log, Action<int, string> onProgress)
        {
            if (!Directory.Exists(installDir))
            {
                Directory.CreateDirectory(installDir);
            }
            string fullRoot = Path.GetFullPath(installDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            var asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(InstallerInfo.PayloadResourceName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("Embedded payload stream not found: " + InstallerInfo.PayloadResourceName);
                }
                using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    int total = archive.Entries.Count;
                    int done = 0;
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        done++;
                        string entryName = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (string.IsNullOrEmpty(entryName)) continue;

                        if (entryName.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal))
                        {
                            string dirPath = Path.GetFullPath(Path.Combine(installDir, entryName));
                            if (!dirPath.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase) &&
                                !string.Equals(dirPath.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, fullRoot, StringComparison.OrdinalIgnoreCase))
                            {
                                throw new InvalidOperationException("Blocked unsafe directory path in payload: " + entry.FullName);
                            }
                            if (!Directory.Exists(dirPath)) Directory.CreateDirectory(dirPath);
                            continue;
                        }

                        string destPath = Path.GetFullPath(Path.Combine(installDir, entryName));
                        if (!destPath.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidOperationException("Blocked unsafe file path in payload: " + entry.FullName);
                        }
                        string parent = Path.GetDirectoryName(destPath);
                        if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
                        {
                            Directory.CreateDirectory(parent);
                        }

                        Exception lastErr = null;
                        bool extracted = false;
                        for (int attempt = 1; attempt <= 3; attempt++)
                        {
                            try
                            {
                                using (Stream entryStream = entry.Open())
                                using (var fileStream = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None))
                                {
                                    entryStream.CopyTo(fileStream);
                                }
                                extracted = true;
                                break;
                            }
                            catch (Exception ex)
                            {
                                lastErr = ex;
                                if (attempt < 3) Thread.Sleep(300);
                            }
                        }
                        if (!extracted)
                        {
                            throw new IOException(string.Format("Failed to extract '{0}': {1}", destPath, lastErr != null ? lastErr.Message : "unknown error"));
                        }

                        if (onProgress != null && (done == total || done % 15 == 0))
                        {
                            int pct = 25 + (int)(30.0 * done / Math.Max(1, total));
                            onProgress(pct, string.Format("正在解压文件 ({0}/{1})...", done, total));
                        }
                    }
                    log.Log(string.Format("[OK] Extracted {0} payload entries to {1}", total, installDir));
                }
            }

            string[] required = new string[]
            {
                @"daemon\server.mjs",
                @"extension\manifest.json",
                @"plugin\plugin.json",
                @"ui\dist\sidebar.html",
                @"node_modules\ws\package.json"
            };
            for (int i = 0; i < required.Length; i++)
            {
                string checkPath = Path.Combine(installDir, required[i]);
                if (!File.Exists(checkPath))
                {
                    throw new FileNotFoundException("Extracted payload missing required file: " + required[i], checkPath);
                }
            }
        }

        private static void CopyDirectoryWithRetries(string sourceDir, string destDir)
        {
            if (!Directory.Exists(destDir)) Directory.CreateDirectory(destDir);
            foreach (string file in Directory.GetFiles(sourceDir))
            {
                string target = Path.Combine(destDir, Path.GetFileName(file));
                Exception lastErr = null;
                bool copied = false;
                for (int attempt = 1; attempt <= 3; attempt++)
                {
                    try
                    {
                        if (File.Exists(target))
                        {
                            File.SetAttributes(target, FileAttributes.Normal);
                        }
                        File.Copy(file, target, true);
                        copied = true;
                        break;
                    }
                    catch (Exception ex)
                    {
                        lastErr = ex;
                        if (attempt < 3) Thread.Sleep(300);
                    }
                }
                if (!copied)
                {
                    throw new IOException(string.Format("Failed to copy '{0}' to '{1}': {2}", file, target, lastErr != null ? lastErr.Message : "unknown error"));
                }
            }
            foreach (string sub in Directory.GetDirectories(sourceDir))
            {
                CopyDirectoryWithRetries(sub, Path.Combine(destDir, Path.GetFileName(sub)));
            }
        }

        private static bool HasUtf8Bom(string path)
        {
            byte[] buf = new byte[3];
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                if (fs.Read(buf, 0, 3) < 3) return false;
            }
            return buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF;
        }

        private static void InstallPlugin(string installDir, string nodeExe, int port, Logger log)
        {
            string srcDir = Path.Combine(installDir, "plugin");
            string destDir = GetPluginDestDir();
            if (!Directory.Exists(srcDir))
            {
                throw new DirectoryNotFoundException("Plugin source directory not found: " + srcDir);
            }
            CopyDirectoryWithRetries(srcDir, destDir);

            string mcpStdioPath = Path.Combine(installDir, @"mcp\mcp-stdio.mjs");
            string mcpConfigJson =
                "{\n" +
                "  \"mcpServers\": {\n" +
                "    \"muse-bridge\": {\n" +
                "      \"command\": " + JsonString(nodeExe) + ",\n" +
                "      \"args\": [\n" +
                "        " + JsonString(mcpStdioPath) + "\n" +
                "      ],\n" +
                "      \"env\": {\n" +
                "        \"MUSE_BRIDGE_URL\": " + JsonString(string.Format("http://127.0.0.1:{0}", port)) + "\n" +
                "      }\n" +
                "    }\n" +
                "  }\n" +
                "}\n";
            File.WriteAllText(Path.Combine(destDir, "mcp_config.json"), mcpConfigJson, Utf8NoBom);

            string sidecarDir = Path.Combine(destDir, @"sidecars\desktop_relay");
            if (!Directory.Exists(sidecarDir)) Directory.CreateDirectory(sidecarDir);
            string sidecarJson =
                "{\n" +
                "  \"command\": " + JsonString(nodeExe) + ",\n" +
                "  \"args\": [\n" +
                "    \"relay.mjs\"\n" +
                "  ],\n" +
                "  \"restart_policy\": \"always\",\n" +
                "  \"display_name\": \"Muse Desktop Relay\",\n" +
                "  \"description\": \"Connects Antigravity Desktop ConversationService to the local Muse Bridge Daemon so remote Muse tasks create visible conversations in Antigravity Desktop.\"\n" +
                "}\n";
            File.WriteAllText(Path.Combine(sidecarDir, "sidecar.json"), sidecarJson, Utf8NoBom);

            string[] expected = new string[]
            {
                @"plugin.json",
                @"mcp_config.json",
                @"assets\logo.svg",
                @"agents\muse.md",
                @"rules\AGENTS.md",
                @"skills\muse-loop\SKILL.md",
                @"sidecars\desktop_relay\sidecar.json",
                @"sidecars\desktop_relay\relay.mjs",
                @"sidecars\desktop_relay\transcript-reader.mjs"
            };

            for (int i = 0; i < expected.Length; i++)
            {
                string full = Path.Combine(destDir, expected[i]);
                if (!File.Exists(full))
                {
                    throw new FileNotFoundException("Plugin verification failed; missing: " + expected[i], full);
                }
                if (HasUtf8Bom(full))
                {
                    throw new InvalidDataException("Plugin file unexpectedly contains UTF-8 BOM: " + expected[i]);
                }
            }
            log.Log(string.Format("[OK] Installed muse-bridge plugin to {0} (9 core files verified, no BOM)", destDir));

            string agyExe = GetAgyExePath();
            if (File.Exists(agyExe))
            {
                log.Log("[INFO] Running strict plugin validation via " + agyExe + " ...");
                var psi = new ProcessStartInfo();
                psi.FileName = agyExe;
                psi.Arguments = string.Format("plugin validate \"{0}\" --strict", destDir);
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.CreateNoWindow = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                using (var proc = Process.Start(psi))
                {
                    if (proc == null) throw new InvalidOperationException("Failed to start agy.exe for validation.");
                    string stdout = proc.StandardOutput.ReadToEnd();
                    string stderr = proc.StandardError.ReadToEnd();
                    proc.WaitForExit(30000);
                    if (!string.IsNullOrWhiteSpace(stdout)) log.Log("  [agy] " + stdout.Trim());
                    if (!string.IsNullOrWhiteSpace(stderr)) log.Log("  [agy] " + stderr.Trim());
                    if (proc.ExitCode != 0)
                    {
                        throw new InvalidOperationException(string.Format("agy.exe plugin validate --strict failed with exit code {0}", proc.ExitCode));
                    }
                }
                log.Log("[OK] agy.exe plugin validate --strict passed.");
            }
            else
            {
                log.Log("[WARN] agy.exe not found at " + agyExe + "; skipped strict validation.");
            }
        }

        private static void CreateAutostartShortcut(string installDir, Logger log)
        {
            string lnkPath = GetStartupShortcutPath();
            string vbsPath = Path.Combine(installDir, @"scripts\launch-daemon-hidden.vbs");
            string wscriptPath = Path.Combine(Environment.SystemDirectory, "wscript.exe");
            string parent = Path.GetDirectoryName(lnkPath);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
            {
                Directory.CreateDirectory(parent);
            }

            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null)
            {
                throw new InvalidOperationException("WScript.Shell COM object is unavailable.");
            }
            object shell = Activator.CreateInstance(shellType);
            object shortcut = null;
            try
            {
                shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
                Type scType = shortcut.GetType();
                scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { wscriptPath });
                scType.InvokeMember("Arguments", BindingFlags.SetProperty, null, shortcut, new object[] { string.Format("//B //Nologo \"{0}\"", vbsPath) });
                scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { installDir });
                scType.InvokeMember("WindowStyle", BindingFlags.SetProperty, null, shortcut, new object[] { 7 });
                scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Antigravity <-> Muse Bridge Daemon" });
                scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
                log.Log("[OK] Created autostart shortcut: " + lnkPath);
            }
            finally
            {
                if (shortcut != null) Marshal.FinalReleaseComObject(shortcut);
                if (shell != null) Marshal.FinalReleaseComObject(shell);
            }
        }

        private static void StartDaemonAndWait(string installDir, int port, Logger log)
        {
            string vbsPath = Path.Combine(installDir, @"scripts\launch-daemon-hidden.vbs");
            if (!File.Exists(vbsPath))
            {
                throw new FileNotFoundException("Launcher script not found: " + vbsPath, vbsPath);
            }
            string wscriptPath = Path.Combine(Environment.SystemDirectory, "wscript.exe");
            var psi = new ProcessStartInfo();
            psi.FileName = wscriptPath;
            psi.Arguments = string.Format("//B //Nologo \"{0}\"", vbsPath);
            psi.WorkingDirectory = installDir;
            psi.UseShellExecute = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            Process.Start(psi);

            log.Log(string.Format("[INFO] Waiting for daemon health at http://127.0.0.1:{0}/api/v1/health ...", port));
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < 15000)
            {
                if (CheckDaemonHealth(port, 1200))
                {
                    log.Log(string.Format("[OK] Daemon is healthy at http://127.0.0.1:{0}/", port));
                    return;
                }
                Thread.Sleep(400);
            }
            throw new TimeoutException(string.Format("Daemon did not respond healthy on port {0} within 15s. Check {1}", port, Path.Combine(GetBridgeHome(), @"logs\bridge.jsonl")));
        }

        private static void WriteLocalPairFile(string installDir, int port, Logger log)
        {
            string tokenPath = Path.Combine(GetBridgeHome(), "token");
            string token = null;
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < 3000)
            {
                if (File.Exists(tokenPath))
                {
                    string raw = File.ReadAllText(tokenPath, Encoding.UTF8).Trim();
                    if (raw.Length >= 16)
                    {
                        token = raw;
                        break;
                    }
                }
                Thread.Sleep(200);
            }
            if (string.IsNullOrEmpty(token))
            {
                throw new FileNotFoundException("Bridge Bearer Token file missing or empty: " + tokenPath, tokenPath);
            }

            string pairPath = Path.Combine(installDir, @"extension\local-pair.json");
            string pairJson =
                "{\n" +
                "  \"daemonUrl\": " + JsonString(string.Format("http://127.0.0.1:{0}", port)) + ",\n" +
                "  \"token\": " + JsonString(token) + "\n" +
                "}\n";
            File.WriteAllText(pairPath, pairJson, Utf8NoBom);
            log.Log("[OK] Wrote zero-paste pairing file: " + pairPath);
        }

        public static void SetClipboardTextSafe(string text, Logger log)
        {
            try
            {
                if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA)
                {
                    Clipboard.SetText(text);
                }
                else
                {
                    Exception threadErr = null;
                    var t = new Thread(delegate()
                    {
                        try { Clipboard.SetText(text); }
                        catch (Exception ex) { threadErr = ex; }
                    });
                    t.SetApartmentState(ApartmentState.STA);
                    t.Start();
                    t.Join(3000);
                    if (threadErr != null) throw threadErr;
                }
                if (log != null) log.Log("[OK] Copied extension path to clipboard: " + text);
            }
            catch (Exception ex)
            {
                if (log != null) log.Log("[WARN] Could not copy to clipboard: " + ex.Message);
            }
        }

        public static void OpenEdgeGuidance(int port, Logger log)
        {
            string[] urls = new string[]
            {
                "edge://extensions",
                "https://muse.ai/",
                string.Format("http://127.0.0.1:{0}/", port)
            };
            string edgePath = FindEdgeExe();
            if (edgePath != null)
            {
                try
                {
                    var psi = new ProcessStartInfo();
                    psi.FileName = edgePath;
                    psi.Arguments = string.Join(" ", urls);
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                    if (log != null) log.Log("[OK] Opened Edge guidance tabs.");
                    return;
                }
                catch (Exception ex)
                {
                    if (log != null) log.Log("[WARN] Failed to open msedge.exe directly: " + ex.Message);
                }
            }
            for (int i = 0; i < urls.Length; i++)
            {
                try
                {
                    Process.Start(new ProcessStartInfo(urls[i]) { UseShellExecute = true });
                }
                catch
                {
                }
            }
        }

        public static string FindEdgeExe()
        {
            string[] candidates = new string[]
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\Edge\Application\msedge.exe")
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (File.Exists(candidates[i])) return candidates[i];
            }
            return null;
        }

        public static void OpenConsoleUrl(int port)
        {
            string url = string.Format("http://127.0.0.1:{0}/", port);
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }

        public static bool AddAllowedWorkspace(string folderPath, out string message)
        {
            string normalized = NormalizeDir(folderPath);
            int port = GetConfiguredPort();
            string bridgeHome = GetBridgeHome();
            string tokenPath = Path.Combine(bridgeHome, "token");
            string cfgPath = Path.Combine(bridgeHome, "config.json");

            if (CheckDaemonHealth(port, 1000) && File.Exists(tokenPath))
            {
                try
                {
                    string token = File.ReadAllText(tokenPath, Encoding.UTF8).Trim();
                    string url = string.Format("http://127.0.0.1:{0}/api/v1/config", port);

                    var getReq = (HttpWebRequest)WebRequest.Create(url);
                    getReq.Method = "GET";
                    getReq.Proxy = null;
                    getReq.Timeout = 3000;
                    getReq.Headers["Authorization"] = "Bearer " + token;
                    string getBody;
                    using (var resp = (HttpWebResponse)getReq.GetResponse())
                    using (var reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        getBody = reader.ReadToEnd();
                    }

                    var root = DeserializeDict(getBody);
                    Dictionary<string, object> reverse = null;
                    object revObj;
                    if (root != null && root.TryGetValue("reverse", out revObj))
                    {
                        reverse = revObj as Dictionary<string, object>;
                    }
                    if (reverse == null) reverse = new Dictionary<string, object>();

                    var list = ExtractStringList(reverse, "allowedWorkspaces");
                    if (!ContainsIgnoreCase(list, normalized))
                    {
                        list.Add(normalized);
                    }
                    var payload = new Dictionary<string, object>();
                    var revPatch = new Dictionary<string, object>();
                    revPatch.Add("allowedWorkspaces", list.ToArray());
                    payload.Add("reverse", revPatch);

                    byte[] bytes = Utf8NoBom.GetBytes(SerializeJson(payload));
                    var putReq = (HttpWebRequest)WebRequest.Create(url);
                    putReq.Method = "PUT";
                    putReq.Proxy = null;
                    putReq.Timeout = 4000;
                    putReq.ContentType = "application/json; charset=utf-8";
                    putReq.Headers["Authorization"] = "Bearer " + token;
                    putReq.ContentLength = bytes.Length;
                    using (var reqStream = putReq.GetRequestStream())
                    {
                        reqStream.Write(bytes, 0, bytes.Length);
                    }
                    using (var resp = (HttpWebResponse)putReq.GetResponse())
                    {
                        if ((int)resp.StatusCode == 200)
                        {
                            message = "已实时推送至在线守护进程：" + normalized;
                            return true;
                        }
                    }
                }
                catch
                {
                }
            }

            try
            {
                if (!Directory.Exists(bridgeHome)) Directory.CreateDirectory(bridgeHome);
                Dictionary<string, object> cfg = File.Exists(cfgPath)
                    ? DeserializeDict(File.ReadAllText(cfgPath, Encoding.UTF8))
                    : new Dictionary<string, object>();
                if (cfg == null) cfg = new Dictionary<string, object>();

                object revObj;
                Dictionary<string, object> reverse = cfg.TryGetValue("reverse", out revObj)
                    ? (revObj as Dictionary<string, object>)
                    : null;
                if (reverse == null)
                {
                    reverse = new Dictionary<string, object>();
                    cfg["reverse"] = reverse;
                }
                var list = ExtractStringList(reverse, "allowedWorkspaces");
                if (!ContainsIgnoreCase(list, normalized))
                {
                    list.Add(normalized);
                }
                reverse["allowedWorkspaces"] = list.ToArray();
                File.WriteAllText(cfgPath, SerializeJson(cfg), Utf8NoBom);
                message = "已写入本地配置文件（下次启动守护进程生效）：" + normalized;
                return true;
            }
            catch (Exception ex)
            {
                message = "写入工作区白名单失败：" + ex.Message;
                return false;
            }
        }

        private static List<string> ExtractStringList(Dictionary<string, object> dict, string key)
        {
            var result = new List<string>();
            object val;
            if (!dict.TryGetValue(key, out val) || val == null) return result;
            var arr = val as System.Collections.IEnumerable;
            if (arr != null && !(val is string))
            {
                foreach (object item in arr)
                {
                    if (item != null)
                    {
                        string s = item.ToString().Trim();
                        if (s.Length > 0 && !ContainsIgnoreCase(result, s)) result.Add(s);
                    }
                }
            }
            return result;
        }

        private static bool ContainsIgnoreCase(List<string> list, string target)
        {
            for (int i = 0; i < list.Count; i++)
            {
                if (string.Equals(list[i], target, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static bool IsSafeInstallDirToDelete(string dir, out string reason)
        {
            reason = null;
            string norm = NormalizeDir(dir);
            string root = Path.GetPathRoot(norm);
            if (!string.IsNullOrEmpty(root) &&
                string.Equals(norm, root.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase))
            {
                reason = "Refusing to delete drive root: " + norm;
                return false;
            }

            string[] forbidden = new string[]
            {
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData)
            };
            for (int i = 0; i < forbidden.Length; i++)
            {
                if (string.IsNullOrEmpty(forbidden[i])) continue;
                string fNorm = NormalizeDir(forbidden[i]);
                if (string.Equals(norm, fNorm, StringComparison.OrdinalIgnoreCase) ||
                    fNorm.StartsWith(norm + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                {
                    reason = "Refusing to delete protected system/user directory: " + norm;
                    return false;
                }
            }

            if (Directory.Exists(Path.Combine(norm, ".git")))
            {
                reason = "Refusing to delete directory containing a .git repository: " + norm;
                return false;
            }

            bool looksLikeBridge = File.Exists(Path.Combine(norm, @"daemon\server.mjs"));
            bool isDefaultDir = string.Equals(norm, NormalizeDir(GetDefaultInstallDir()), StringComparison.OrdinalIgnoreCase);
            if (!looksLikeBridge && !isDefaultDir)
            {
                reason = "Directory does not appear to be an Antigravity Muse Bridge install (missing daemon\\server.mjs): " + norm;
                return false;
            }
            return true;
        }

        private static void DeleteDirectoryWithRetries(string path, int retries, Logger log)
        {
            if (!Directory.Exists(path)) return;
            Exception lastErr = null;
            for (int attempt = 1; attempt <= retries; attempt++)
            {
                try
                {
                    ClearReadOnlyRecursive(path);
                    Directory.Delete(path, true);
                    log.Log("[OK] Removed directory: " + path);
                    return;
                }
                catch (Exception ex)
                {
                    lastErr = ex;
                    if (attempt < retries) Thread.Sleep(400);
                }
            }
            throw new IOException(string.Format("Failed to remove directory '{0}': {1}", path, lastErr != null ? lastErr.Message : "unknown error"));
        }

        private static void ClearReadOnlyRecursive(string dir)
        {
            foreach (string file in Directory.GetFiles(dir))
            {
                try
                {
                    var attrs = File.GetAttributes(file);
                    if ((attrs & FileAttributes.ReadOnly) != 0)
                    {
                        File.SetAttributes(file, attrs & ~FileAttributes.ReadOnly);
                    }
                }
                catch
                {
                }
            }
            foreach (string sub in Directory.GetDirectories(dir))
            {
                ClearReadOnlyRecursive(sub);
            }
        }

        public static void RunInstall(CliOptions opts, Logger log, Action<int, string> onProgress)
        {
            string installDir = NormalizeDir(opts.InstallDir);
            int port = GetConfiguredPort();

            if (onProgress != null) onProgress(5, "正在检测 Node.js >= 22...");
            log.Log("=== Antigravity <-> Muse Bridge v" + InstallerInfo.Version + " Install ===");
            log.Log("[INFO] Target install dir: " + installDir);

            NodeProbeResult node = ProbeNode();
            if (!node.IsValid)
            {
                log.Log(string.Format("[WARN] Compatible Node.js (>= {0}) not found (current: {1}).",
                    InstallerInfo.MinNodeMajor, string.IsNullOrEmpty(node.VersionText) ? "none" : node.VersionText));
                if (!opts.NoAutoNode)
                {
                    InstallNodeViaWinget(log);
                    node = ProbeNode();
                }
            }
            if (!node.IsValid)
            {
                throw new InvalidOperationException("Node.js >= 22 LTS is required. Install from https://nodejs.org/ and re-run this installer.");
            }
            log.Log(string.Format("[OK] Node.js ready: {0} ({1})", node.VersionText, node.Path));

            if (onProgress != null) onProgress(15, "正在停止旧版守护进程...");
            StopBridgeProcesses(installDir, false, log);
            WaitForPortClosed(port, 6000);

            if (onProgress != null) onProgress(25, "正在释放安装载荷...");
            ExtractPayloadZip(installDir, log, onProgress);

            if (onProgress != null) onProgress(60, "正在安装 Antigravity 原生插件...");
            InstallPlugin(installDir, node.Path, port, log);

            if (!opts.SkipAutostart)
            {
                if (onProgress != null) onProgress(72, "正在配置开机自启...");
                CreateAutostartShortcut(installDir, log);
            }
            else
            {
                log.Log("[INFO] Skipped autostart shortcut (--skip-autostart).");
            }

            if (onProgress != null) onProgress(80, "正在启动后台守护进程...");
            StartDaemonAndWait(installDir, port, log);

            if (onProgress != null) onProgress(90, "正在生成免密配对文件...");
            WriteLocalPairFile(installDir, port, log);

            string extDir = Path.Combine(installDir, "extension");
            SetClipboardTextSafe(extDir, log);

            if (opts.EnableDesktopCdp)
            {
                if (onProgress != null) onProgress(93, "正在启用 Muse 桌面版 CDP 直连策略...");
                RunElevatedPolicyHelper(true, opts.CdpPort, log);
            }
            else if (opts.DisableDesktopCdp)
            {
                if (onProgress != null) onProgress(93, "正在移除 Muse 桌面版 CDP 直连策略...");
                RunElevatedPolicyHelper(false, opts.CdpPort, log);
            }

            bool desktopCdpOnline = CheckMuseDesktopCdpOnline(opts.CdpPort);
            if (!opts.NoBrowser && !desktopCdpOnline)
            {
                if (onProgress != null) onProgress(96, "正在打开 Edge 引导页...");
                OpenEdgeGuidance(port, log);
            }
            else if (desktopCdpOnline)
            {
                log.Log(string.Format("[OK] Muse Desktop CDP already online on 127.0.0.1:{0}; skipped forcing Edge tabs.", opts.CdpPort));
            }

            if (opts.RestartAntigravity)
            {
                if (onProgress != null) onProgress(98, "正在自动重启 Antigravity 桌面端...");
                RestartAntigravityDesktop(log);
            }
            else if (IsAntigravityDesktopRunning())
            {
                log.Log("[TIP] Antigravity Desktop is running; restart Antigravity Desktop once (or pass --restart-antigravity) so sidebar plugin bindings refresh cleanly.");
            }

            if (onProgress != null) onProgress(100, "安装完成！");
            log.Log("[DONE] Installation completed successfully. Extension path: " + extDir);
        }

        public static void RunUninstall(CliOptions opts, Logger log, Action<int, string> onProgress)
        {
            string installDir = NormalizeDir(opts.InstallDir);
            int port = GetConfiguredPort();

            log.Log("=== Antigravity <-> Muse Bridge v" + InstallerInfo.Version + " Uninstall ===");
            log.Log("[INFO] Target install dir: " + installDir);

            if (onProgress != null) onProgress(15, "正在停止桥接进程...");
            StopBridgeProcesses(installDir, true, log);
            WaitForPortClosed(port, 6000);

            if (onProgress != null) onProgress(35, "正在移除开机自启快捷方式...");
            string lnkPath = GetStartupShortcutPath();
            if (File.Exists(lnkPath))
            {
                try
                {
                    File.Delete(lnkPath);
                    log.Log("[OK] Removed autostart shortcut: " + lnkPath);
                }
                catch (Exception ex)
                {
                    log.Log("[WARN] Could not delete autostart shortcut: " + ex.Message);
                }
            }

            if (onProgress != null) onProgress(55, "正在移除 Antigravity 插件...");
            string pluginDir = GetPluginDestDir();
            if (Directory.Exists(pluginDir))
            {
                DeleteDirectoryWithRetries(pluginDir, 5, log);
            }
            else
            {
                log.Log("[INFO] Plugin directory not present: " + pluginDir);
            }

            if (onProgress != null) onProgress(75, "正在移除程序安装目录...");
            if (Directory.Exists(installDir))
            {
                string safetyErr;
                if (!IsSafeInstallDirToDelete(installDir, out safetyErr))
                {
                    throw new InvalidOperationException(safetyErr);
                }
                DeleteDirectoryWithRetries(installDir, 5, log);
            }
            else
            {
                log.Log("[INFO] Install directory not present: " + installDir);
            }

            if (opts.PurgeData)
            {
                if (onProgress != null) onProgress(90, "正在清除本地配置与 Token...");
                string bridgeHome = GetBridgeHome();
                if (Directory.Exists(bridgeHome))
                {
                    DeleteDirectoryWithRetries(bridgeHome, 5, log);
                }
            }
            else
            {
                log.Log("[INFO] Preserved runtime data directory: " + GetBridgeHome());
            }

            if (onProgress != null) onProgress(100, "卸载完成！");
            log.Log("[DONE] Uninstall completed cleanly.");
        }
    }

    internal sealed class StatusCard : Panel
    {
        private readonly Label _titleLabel;
        private readonly Label _valueLabel;
        private readonly Label _detailLabel;
        private readonly Panel _dot;

        public StatusCard(string title)
        {
            BackColor = Color.FromArgb(24, 27, 34);
            Padding = new Padding(12, 10, 12, 8);
            Paint += OnCardPaint;

            _dot = new Panel();
            _dot.Size = new Size(9, 9);
            _dot.Location = new Point(12, 14);
            _dot.BackColor = Color.FromArgb(156, 163, 175);
            Controls.Add(_dot);

            _titleLabel = new Label();
            _titleLabel.Text = title;
            _titleLabel.ForeColor = Color.FromArgb(156, 163, 175);
            _titleLabel.Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular);
            _titleLabel.Location = new Point(26, 10);
            _titleLabel.AutoSize = true;
            Controls.Add(_titleLabel);

            _valueLabel = new Label();
            _valueLabel.Text = "检测中...";
            _valueLabel.ForeColor = Color.FromArgb(243, 244, 246);
            _valueLabel.Font = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Bold);
            _valueLabel.Location = new Point(12, 31);
            _valueLabel.Size = new Size(150, 22);
            Controls.Add(_valueLabel);

            _detailLabel = new Label();
            _detailLabel.Text = "";
            _detailLabel.ForeColor = Color.FromArgb(107, 114, 128);
            _detailLabel.Font = new Font("Consolas", 7.5f, FontStyle.Regular);
            _detailLabel.Location = new Point(12, 54);
            _detailLabel.Size = new Size(150, 16);
            Controls.Add(_detailLabel);
        }

        public void SetState(string value, string detail, Color dotColor)
        {
            _valueLabel.Text = value;
            _detailLabel.Text = detail ?? string.Empty;
            _dot.BackColor = dotColor;
        }

        protected override void OnResize(EventArgs eventargs)
        {
            base.OnResize(eventargs);
            if (_valueLabel != null) _valueLabel.Width = Math.Max(80, Width - 24);
            if (_detailLabel != null) _detailLabel.Width = Math.Max(80, Width - 24);
        }

        private void OnCardPaint(object sender, PaintEventArgs e)
        {
            using (var pen = new Pen(Color.FromArgb(42, 47, 58), 1f))
            {
                e.Graphics.DrawRectangle(pen, 0, 0, Width - 1, Height - 1);
            }
        }
    }

    internal sealed class MainForm : Form
    {
        private static readonly Color BgColor = Color.FromArgb(15, 17, 21);
        private static readonly Color SurfaceColor = Color.FromArgb(24, 27, 34);
        private static readonly Color BorderColor = Color.FromArgb(42, 47, 58);
        private static readonly Color Indigo = Color.FromArgb(99, 102, 241);
        private static readonly Color Emerald = Color.FromArgb(16, 185, 129);
        private static readonly Color Amber = Color.FromArgb(245, 158, 11);
        private static readonly Color Rose = Color.FromArgb(239, 68, 68);
        private static readonly Color TextPrimary = Color.FromArgb(243, 244, 246);
        private static readonly Color TextMuted = Color.FromArgb(156, 163, 175);

        private readonly CliOptions _initialOpts;
        private readonly Logger _logger;
        private readonly StatusCard _cardNode;
        private readonly StatusCard _cardDaemon;
        private readonly StatusCard _cardPlugin;
        private readonly StatusCard _cardDesktopCdp;
        private readonly TextBox _txtInstallDir;
        private readonly CheckBox _chkAutostart;
        private readonly CheckBox _chkOpenEdge;
        private readonly CheckBox _chkPurgeData;
        private readonly Button _btnInstall;
        private readonly Button _btnEnableDesktop;
        private readonly Button _btnOpenEdge;
        private readonly Button _btnAddWorkspace;
        private readonly Button _btnUninstall;
        private readonly ProgressBar _progress;
        private readonly Label _lblProgress;
        private readonly TextBox _txtLog;
        private bool _busy;
        public bool IsStatusRendered { get; private set; }

        public MainForm(CliOptions opts)
        {
            _initialOpts = opts ?? new CliOptions();
            _logger = new Logger(_initialOpts.LogFile, AppendLog);

            Text = "Antigravity ↔ Muse Bridge 安装器 v" + InstallerInfo.Version;
            BackColor = BgColor;
            ForeColor = TextPrimary;
            Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular);
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleMode = AutoScaleMode.Dpi;
            ClientSize = new Size(780, 620);
            MinimumSize = new Size(760, 600);

            try
            {
                Icon assoc = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (assoc != null) Icon = assoc;
            }
            catch
            {
            }

            // Header
            var header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 82;
            header.BackColor = SurfaceColor;
            header.Paint += delegate(object s, PaintEventArgs e)
            {
                using (var pen = new Pen(BorderColor, 1f))
                {
                    e.Graphics.DrawLine(pen, 0, header.Height - 1, header.Width, header.Height - 1);
                }
            };
            Controls.Add(header);

            var picLogo = new PictureBox();
            picLogo.Size = new Size(50, 50);
            picLogo.Location = new Point(20, 16);
            picLogo.SizeMode = PictureBoxSizeMode.Zoom;
            picLogo.Image = LoadEmbeddedLogo();
            header.Controls.Add(picLogo);

            var lblTitle = new Label();
            lblTitle.Text = "Antigravity ↔ Muse Bridge";
            lblTitle.Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold);
            lblTitle.ForeColor = TextPrimary;
            lblTitle.Location = new Point(82, 16);
            lblTitle.AutoSize = true;
            header.Controls.Add(lblTitle);

            var lblSubtitle = new Label();
            lblSubtitle.Text = "零凭据本机双向自动交互安装器 · 一键部署原生插件 / 守护进程 / 免密配对 / 彻底卸载";
            lblSubtitle.Font = new Font("Microsoft YaHei UI", 8.8f, FontStyle.Regular);
            lblSubtitle.ForeColor = TextMuted;
            lblSubtitle.Location = new Point(84, 48);
            lblSubtitle.AutoSize = true;
            header.Controls.Add(lblSubtitle);

            // Body container
            var body = new Panel();
            body.Dock = DockStyle.Fill;
            body.Padding = new Padding(20, 14, 20, 12);
            Controls.Add(body);
            body.BringToFront();

            // 4 Status Cards
            var cardGrid = new TableLayoutPanel();
            cardGrid.ColumnCount = 4;
            cardGrid.RowCount = 1;
            cardGrid.Location = new Point(20, 14);
            cardGrid.Size = new Size(740, 82);
            cardGrid.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            for (int i = 0; i < 4; i++)
            {
                cardGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 25f));
            }
            cardGrid.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));

            _cardNode = new StatusCard("Node.js 运行时");
            _cardNode.Dock = DockStyle.Fill;
            _cardNode.Margin = new Padding(0, 0, 6, 0);
            _cardDaemon = new StatusCard("桥接守护进程");
            _cardDaemon.Dock = DockStyle.Fill;
            _cardDaemon.Margin = new Padding(3, 0, 3, 0);
            _cardPlugin = new StatusCard("Antigravity 插件");
            _cardPlugin.Dock = DockStyle.Fill;
            _cardPlugin.Margin = new Padding(3, 0, 3, 0);
            _cardDesktopCdp = new StatusCard("Muse 桌面直连");
            _cardDesktopCdp.Dock = DockStyle.Fill;
            _cardDesktopCdp.Margin = new Padding(6, 0, 0, 0);

            cardGrid.Controls.Add(_cardNode, 0, 0);
            cardGrid.Controls.Add(_cardDaemon, 1, 0);
            cardGrid.Controls.Add(_cardPlugin, 2, 0);
            cardGrid.Controls.Add(_cardDesktopCdp, 3, 0);
            body.Controls.Add(cardGrid);

            // Install Dir Panel
            var lblDir = new Label();
            lblDir.Text = "安装目录：";
            lblDir.ForeColor = TextMuted;
            lblDir.Location = new Point(20, 114);
            lblDir.AutoSize = true;
            body.Controls.Add(lblDir);

            _txtInstallDir = new TextBox();
            _txtInstallDir.Text = InstallerCore.NormalizeDir(_initialOpts.InstallDir);
            _txtInstallDir.Location = new Point(92, 110);
            _txtInstallDir.Size = new Size(572, 26);
            _txtInstallDir.BackColor = SurfaceColor;
            _txtInstallDir.ForeColor = TextPrimary;
            _txtInstallDir.BorderStyle = BorderStyle.FixedSingle;
            _txtInstallDir.Font = new Font("Consolas", 9.5f, FontStyle.Regular);
            _txtInstallDir.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            body.Controls.Add(_txtInstallDir);

            var btnBrowse = CreateStyledButton("浏览...", SurfaceColor, TextPrimary, 86, 27);
            btnBrowse.Location = new Point(674, 109);
            btnBrowse.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnBrowse.Click += OnBrowseClick;
            body.Controls.Add(btnBrowse);

            // Checkboxes
            _chkAutostart = new CheckBox();
            _chkAutostart.Text = "开机自动启动后台守护进程";
            _chkAutostart.Checked = !_initialOpts.SkipAutostart;
            _chkAutostart.ForeColor = TextPrimary;
            _chkAutostart.Location = new Point(20, 148);
            _chkAutostart.AutoSize = true;
            body.Controls.Add(_chkAutostart);

            _chkOpenEdge = new CheckBox();
            _chkOpenEdge.Text = "安装后自动打开 Edge 引导页";
            _chkOpenEdge.Checked = !_initialOpts.NoBrowser;
            _chkOpenEdge.ForeColor = TextPrimary;
            _chkOpenEdge.Location = new Point(242, 148);
            _chkOpenEdge.AutoSize = true;
            body.Controls.Add(_chkOpenEdge);

            _chkPurgeData = new CheckBox();
            _chkPurgeData.Text = "卸载时同时清除配置与 Token";
            _chkPurgeData.Checked = _initialOpts.PurgeData;
            _chkPurgeData.ForeColor = Amber;
            _chkPurgeData.Location = new Point(468, 148);
            _chkPurgeData.AutoSize = true;
            body.Controls.Add(_chkPurgeData);

            // Action Buttons (Row 1 primary + quick actions)
            var btnRow = new FlowLayoutPanel();
            btnRow.Location = new Point(20, 182);
            btnRow.Size = new Size(740, 42);
            btnRow.FlowDirection = FlowDirection.LeftToRight;
            btnRow.WrapContents = false;
            btnRow.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            _btnInstall = CreateStyledButton("🚀 一键安装 / 升级修复", Indigo, Color.White, 170, 36);
            _btnInstall.Font = new Font("Microsoft YaHei UI", 9.0f, FontStyle.Bold);
            _btnInstall.Margin = new Padding(0, 0, 8, 0);
            _btnInstall.Click += OnInstallClick;

            _btnEnableDesktop = CreateStyledButton("🖥️ 启用 Muse 桌面直连", Color.FromArgb(16, 85, 65), Color.White, 152, 36);
            _btnEnableDesktop.FlatAppearance.BorderColor = Emerald;
            _btnEnableDesktop.Margin = new Padding(0, 0, 8, 0);
            _btnEnableDesktop.Click += OnEnableDesktopCdpClick;

            _btnOpenEdge = CreateStyledButton("🌐 备选：Edge 扩展", SurfaceColor, TextPrimary, 134, 36);
            _btnOpenEdge.Margin = new Padding(0, 0, 8, 0);
            _btnOpenEdge.Click += OnOpenEdgeClick;

            _btnAddWorkspace = CreateStyledButton("📂 添加工作区白名单", SurfaceColor, TextPrimary, 138, 36);
            _btnAddWorkspace.Margin = new Padding(0, 0, 8, 0);
            _btnAddWorkspace.Click += OnAddWorkspaceClick;

            _btnUninstall = CreateStyledButton("🗑️ 一键彻底卸载", Color.FromArgb(69, 20, 24), Color.FromArgb(254, 202, 202), 114, 36);
            _btnUninstall.FlatAppearance.BorderColor = Rose;
            _btnUninstall.Margin = new Padding(0);
            _btnUninstall.Click += OnUninstallClick;

            btnRow.Controls.Add(_btnInstall);
            btnRow.Controls.Add(_btnEnableDesktop);
            btnRow.Controls.Add(_btnOpenEdge);
            btnRow.Controls.Add(_btnAddWorkspace);
            btnRow.Controls.Add(_btnUninstall);
            body.Controls.Add(btnRow);

            // Progress bar + label
            _lblProgress = new Label();
            _lblProgress.Text = "就绪 · 提示：请自行双击运行本安装器，避免让 Antigravity 对话中重启自身宿主。";
            _lblProgress.ForeColor = TextMuted;
            _lblProgress.Location = new Point(20, 232);
            _lblProgress.Size = new Size(740, 18);
            _lblProgress.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            body.Controls.Add(_lblProgress);

            _progress = new ProgressBar();
            _progress.Location = new Point(20, 254);
            _progress.Size = new Size(740, 8);
            _progress.Minimum = 0;
            _progress.Maximum = 100;
            _progress.Value = 0;
            _progress.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            body.Controls.Add(_progress);

            // Log output
            _txtLog = new TextBox();
            _txtLog.Location = new Point(20, 272);
            _txtLog.Size = new Size(740, 224);
            _txtLog.Multiline = true;
            _txtLog.ReadOnly = true;
            _txtLog.ScrollBars = ScrollBars.Vertical;
            _txtLog.BackColor = Color.FromArgb(10, 12, 16);
            _txtLog.ForeColor = Color.FromArgb(209, 213, 219);
            _txtLog.BorderStyle = BorderStyle.FixedSingle;
            _txtLog.Font = new Font("Consolas", 8.8f, FontStyle.Regular);
            _txtLog.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            body.Controls.Add(_txtLog);

            // Footer
            var footer = new Panel();
            footer.Dock = DockStyle.Bottom;
            footer.Height = 32;
            footer.BackColor = SurfaceColor;
            footer.Paint += delegate(object s, PaintEventArgs e)
            {
                using (var pen = new Pen(BorderColor, 1f))
                {
                    e.Graphics.DrawLine(pen, 0, 0, footer.Width, 0);
                }
            };
            Controls.Add(footer);

            var lblFooter = new Label();
            lblFooter.Text = string.Format("v{0} · MIT License · 无商业代码签名开源构建", InstallerInfo.Version);
            lblFooter.ForeColor = TextMuted;
            lblFooter.Font = new Font("Microsoft YaHei UI", 8.2f, FontStyle.Regular);
            lblFooter.Location = new Point(20, 8);
            lblFooter.AutoSize = true;
            footer.Controls.Add(lblFooter);

            var linkRepo = new LinkLabel();
            linkRepo.Text = "GitHub: kaite0481/antigravity-muse-bridge";
            linkRepo.LinkColor = Color.FromArgb(129, 140, 248);
            linkRepo.ActiveLinkColor = Color.White;
            linkRepo.Font = new Font("Microsoft YaHei UI", 8.2f, FontStyle.Regular);
            linkRepo.Location = new Point(512, 8);
            linkRepo.AutoSize = true;
            linkRepo.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            linkRepo.LinkClicked += delegate
            {
                try { Process.Start(new ProcessStartInfo(InstallerInfo.RepoUrl) { UseShellExecute = true }); }
                catch { }
            };
            footer.Controls.Add(linkRepo);

            Shown += delegate
            {
                AppendLog("[INFO] 欢迎使用 Antigravity ↔ Muse Bridge 安装器 v" + InstallerInfo.Version);
                RefreshStatusAsync();
            };
        }

        private static Image LoadEmbeddedLogo()
        {
            try
            {
                var asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream(InstallerInfo.LogoResourceName))
                {
                    if (s != null)
                    {
                        using (var img = Image.FromStream(s))
                        {
                            return new Bitmap(img);
                        }
                    }
                }
            }
            catch
            {
            }
            return null;
        }

        private static Button CreateStyledButton(string text, Color back, Color fore, int width, int height)
        {
            var btn = new Button();
            btn.Text = text;
            btn.Size = new Size(width, height);
            btn.BackColor = back;
            btn.ForeColor = fore;
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderSize = 1;
            btn.FlatAppearance.BorderColor = BorderColor;
            btn.Cursor = Cursors.Hand;
            return btn;
        }

        public void RefreshStatusSync()
        {
            BridgeStatus st = InstallerCore.CollectStatus(_txtInstallDir.Text);
            ApplyStatus(st);
        }

        private void RefreshStatusAsync()
        {
            string dir = _txtInstallDir.Text;
            ThreadPool.QueueUserWorkItem(delegate
            {
                BridgeStatus st = InstallerCore.CollectStatus(dir);
                if (!IsDisposed && IsHandleCreated)
                {
                    try { BeginInvoke((Action)delegate { ApplyStatus(st); }); }
                    catch { }
                }
            });
        }

        private void ApplyStatus(BridgeStatus st)
        {
            if (IsDisposed) return;

            bool nodeOk = !string.IsNullOrEmpty(st.nodeVersion) && Regex.IsMatch(st.nodeVersion, @"v?(2[2-9]|[3-9]\d)\.");
            if (nodeOk) _cardNode.SetState("就绪 " + st.nodeVersion, st.nodePath, Emerald);
            else if (!string.IsNullOrEmpty(st.nodeVersion)) _cardNode.SetState("版本过低 " + st.nodeVersion, "安装时将尝试自动升级", Amber);
            else _cardNode.SetState("未安装", "安装时将自动通过 winget", Rose);

            if (st.daemonHealthy) _cardDaemon.SetState("在线运行", "127.0.0.1:" + st.port, Emerald);
            else _cardDaemon.SetState("未运行", "端口 " + st.port, Amber);

            if (st.pluginInstalled) _cardPlugin.SetState("已安装 " + (st.pluginVersion ?? ""), "muse-bridge", Emerald);
            else _cardPlugin.SetState("未安装", "点击一键安装部署", Rose);

            if (st.museDesktopCdpOnline) _cardDesktopCdp.SetState("已直连 :" + st.museDesktopCdpPort, "零 Edge 桌面模式就绪", Emerald);
            else if (st.museDesktopPolicyEnabled) _cardDesktopCdp.SetState("已配策略·待启动", "打开 Muse 桌面版即可", Amber);
            else if (st.museDesktopInstalled) _cardDesktopCdp.SetState("未启用直连", "点下方按钮启用(或走Edge)", TextMuted);
            else _cardDesktopCdp.SetState("未检测到桌面版", "请安装桌面版或走 Edge", TextMuted);

            IsStatusRendered = true;
        }

        private void SetBusy(bool busy)
        {
            _busy = busy;
            _btnInstall.Enabled = !busy;
            _btnUninstall.Enabled = !busy;
            _txtInstallDir.Enabled = !busy;
        }

        private void UpdateProgress(int percent, string message)
        {
            if (IsDisposed || !IsHandleCreated) return;
            try
            {
                BeginInvoke((Action)delegate
                {
                    if (percent >= 0 && percent <= 100) _progress.Value = percent;
                    if (message != null) _lblProgress.Text = message;
                });
            }
            catch
            {
            }
        }

        private void AppendLog(string line)
        {
            if (IsDisposed) return;
            Action append = delegate
            {
                if (_txtLog.IsDisposed) return;
                _txtLog.AppendText(line + Environment.NewLine);
                _txtLog.SelectionStart = _txtLog.TextLength;
                _txtLog.ScrollToCaret();
            };
            if (InvokeRequired)
            {
                if (IsHandleCreated)
                {
                    try { BeginInvoke(append); } catch { }
                }
            }
            else
            {
                append();
            }
        }

        private void OnBrowseClick(object sender, EventArgs e)
        {
            using (var dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 Antigravity <-> Muse Bridge 安装目录";
                dlg.SelectedPath = InstallerCore.NormalizeDir(_txtInstallDir.Text);
                if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                {
                    _txtInstallDir.Text = dlg.SelectedPath;
                    RefreshStatusAsync();
                }
            }
        }

        private void OnInstallClick(object sender, EventArgs e)
        {
            if (_busy) return;
            var opts = new CliOptions();
            opts.InstallDir = _txtInstallDir.Text;
            opts.SkipAutostart = !_chkAutostart.Checked;
            opts.NoBrowser = !_chkOpenEdge.Checked;
            opts.LogFile = _initialOpts.LogFile;

            SetBusy(true);
            _progress.Value = 0;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    InstallerCore.RunInstall(opts, _logger, UpdateProgress);
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke((Action)delegate
                        {
                            SetBusy(false);
                            RefreshStatusAsync();
                            bool agyRunning = InstallerCore.IsAntigravityDesktopRunning();
                            if (agyRunning)
                            {
                                DialogResult restartDr = MessageBox.Show(this,
                                    "安装已完成！\n\n" +
                                    "• 打开 Muse 桌面端后，桥接会自动创建并重命名「AGY-Bridge」旁聊，并将 v" + InstallerInfo.Version + " 协议写入 Muse 永久记忆（不改人设）。\n" +
                                    "• 检测到 Antigravity 桌面端当前正在运行：为确保新插件与侧边栏会话完整生效，是否立即为你自动重启 Antigravity 桌面端？（建议选择「是」）",
                                    "安装成功 — 建议重启 Antigravity",
                                    MessageBoxButtons.YesNo,
                                    MessageBoxIcon.Question);
                                if (restartDr == DialogResult.Yes)
                                {
                                    SetBusy(true);
                                    UpdateProgress(98, "正在重启 Antigravity 桌面端...");
                                    ThreadPool.QueueUserWorkItem(delegate
                                    {
                                        bool ok = InstallerCore.RestartAntigravityDesktop(_logger);
                                        if (!IsDisposed && IsHandleCreated)
                                        {
                                            BeginInvoke((Action)delegate
                                            {
                                                SetBusy(false);
                                                UpdateProgress(100, ok ? "已完成并已重启 Antigravity 桌面端！" : "安装完成（请手动重启 Antigravity）");
                                                RefreshStatusAsync();
                                            });
                                        }
                                    });
                                }
                            }
                            else
                            {
                                MessageBox.Show(this,
                                    "安装已完成！\n\n" +
                                    "• 打开 Muse 桌面端后，桥接会自动创建并重命名「AGY-Bridge」旁聊，并将 v" + InstallerInfo.Version + " 协议写入 Muse 永久记忆（不改人设）。\n" +
                                    "• 如使用 Edge 网页版，extension 扩展目录路径已复制到剪贴板，可在 edge://extensions 中加载。",
                                    "安装成功", MessageBoxButtons.OK, MessageBoxIcon.Information);
                            }
                        });
                    }
                }
                catch (Exception ex)
                {
                    _logger.Log("[ERROR] " + ex.Message);
                    UpdateProgress(0, "安装失败：" + ex.Message);
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke((Action)delegate
                        {
                            SetBusy(false);
                            RefreshStatusAsync();
                            MessageBox.Show(this, "安装失败：\n" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        });
                    }
                }
            });
        }

        private void OnUninstallClick(object sender, EventArgs e)
        {
            if (_busy) return;
            string extra = _chkPurgeData.Checked
                ? "\n\n注意：已勾选“同时清除配置与 Token”，将会一并删除 %USERPROFILE%\\.antigravity-muse-bridge。"
                : "\n\n（个人配置与 Token 目录将会保留）";
            DialogResult dr = MessageBox.Show(this,
                "确定要彻底卸载 Antigravity ↔ Muse Bridge 吗？" + extra,
                "确认卸载", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
            if (dr != DialogResult.Yes) return;

            var opts = new CliOptions();
            opts.InstallDir = _txtInstallDir.Text;
            opts.PurgeData = _chkPurgeData.Checked;
            opts.LogFile = _initialOpts.LogFile;

            SetBusy(true);
            _progress.Value = 0;
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    InstallerCore.RunUninstall(opts, _logger, UpdateProgress);
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke((Action)delegate
                        {
                            SetBusy(false);
                            RefreshStatusAsync();
                            MessageBox.Show(this, "卸载完成！如需重新使用，随时再次运行本安装器即可。", "卸载成功", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        });
                    }
                }
                catch (Exception ex)
                {
                    _logger.Log("[ERROR] " + ex.Message);
                    UpdateProgress(0, "卸载失败：" + ex.Message);
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke((Action)delegate
                        {
                            SetBusy(false);
                            RefreshStatusAsync();
                            MessageBox.Show(this, "卸载失败：\n" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        });
                    }
                }
            });
        }

        private void OnOpenEdgeClick(object sender, EventArgs e)
        {
            string extDir = Path.Combine(InstallerCore.NormalizeDir(_txtInstallDir.Text), "extension");
            InstallerCore.SetClipboardTextSafe(extDir, _logger);
            InstallerCore.OpenEdgeGuidance(InstallerCore.GetConfiguredPort(), _logger);
        }

        private void OnAddWorkspaceClick(object sender, EventArgs e)
        {
            using (var dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择要加入反向任务白名单的工作区目录";
                if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                {
                    string msg;
                    bool ok = InstallerCore.AddAllowedWorkspace(dlg.SelectedPath, out msg);
                    _logger.Log((ok ? "[OK] " : "[ERROR] ") + msg);
                    MessageBox.Show(this, msg, ok ? "已更新工作区白名单" : "更新失败",
                        MessageBoxButtons.OK, ok ? MessageBoxIcon.Information : MessageBoxIcon.Error);
                }
            }
        }

        private void OnEnableDesktopCdpClick(object sender, EventArgs e)
        {
            if (_busy) return;
            int cdpPort = InstallerCore.GetConfiguredCdpPort();
            DialogResult dr = MessageBox.Show(this,
                "即将为 Muse.Root.exe 单独写入 WebView2 本地调试策略（127.0.0.1:" + cdpPort + "），并重启 Muse 桌面版以启用零 Edge 桌面直连。\n\n此操作会弹出一次 Windows 管理员 (UAC) 授权确认，不影响系统其他应用。是否继续？",
                "启用 Muse 桌面直连", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (dr != DialogResult.Yes) return;

            SetBusy(true);
            UpdateProgress(40, "正在请求管理员权限写入 Muse.Root.exe CDP 策略...");
            ThreadPool.QueueUserWorkItem(delegate
            {
                bool ok = InstallerCore.RunElevatedPolicyHelper(true, cdpPort, _logger);
                if (!IsDisposed && IsHandleCreated)
                {
                    BeginInvoke((Action)delegate
                    {
                        SetBusy(false);
                        UpdateProgress(ok ? 100 : 0, ok ? "Muse 桌面直连已启用，等待守护进程连接..." : "启用失败或已取消 UAC 授权");
                        RefreshStatusAsync();
                    });
                }
            });
        }

        private void OnOpenConsoleClick(object sender, EventArgs e)
        {
            try
            {
                InstallerCore.OpenConsoleUrl(InstallerCore.GetConfiguredPort());
            }
            catch (Exception ex)
            {
                _logger.Log("[ERROR] Failed to open console: " + ex.Message);
            }
        }
    }

    internal static class Program
    {
        private static CliOptions ParseArgs(string[] args)
        {
            var opts = new CliOptions();
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] ?? string.Empty;
                if (string.Equals(a, "--version", StringComparison.OrdinalIgnoreCase)) opts.Mode = "version";
                else if (string.Equals(a, "--status", StringComparison.OrdinalIgnoreCase)) opts.Mode = "status";
                else if (string.Equals(a, "--self-test-gui", StringComparison.OrdinalIgnoreCase)) opts.Mode = "self-test-gui";
                else if (string.Equals(a, "--install", StringComparison.OrdinalIgnoreCase)) opts.Mode = "install";
                else if (string.Equals(a, "--uninstall", StringComparison.OrdinalIgnoreCase)) opts.Mode = "uninstall";
                else if (string.Equals(a, "--skip-autostart", StringComparison.OrdinalIgnoreCase)) opts.SkipAutostart = true;
                else if (string.Equals(a, "--no-browser", StringComparison.OrdinalIgnoreCase)) opts.NoBrowser = true;
                else if (string.Equals(a, "--no-auto-node", StringComparison.OrdinalIgnoreCase)) opts.NoAutoNode = true;
                else if (string.Equals(a, "--purge-data", StringComparison.OrdinalIgnoreCase)) opts.PurgeData = true;
                else if (string.Equals(a, "--quiet", StringComparison.OrdinalIgnoreCase)) opts.Quiet = true;
                else if (string.Equals(a, "--enable-desktop-cdp", StringComparison.OrdinalIgnoreCase)) opts.EnableDesktopCdp = true;
                else if (string.Equals(a, "--disable-desktop-cdp", StringComparison.OrdinalIgnoreCase)) opts.DisableDesktopCdp = true;
                else if (string.Equals(a, "--restart-antigravity", StringComparison.OrdinalIgnoreCase)) opts.RestartAntigravity = true;
                else if (string.Equals(a, "--apply-desktop-cdp-policy", StringComparison.OrdinalIgnoreCase)) opts.Mode = "apply-desktop-cdp-policy";
                else if (string.Equals(a, "--remove-desktop-cdp-policy", StringComparison.OrdinalIgnoreCase)) opts.Mode = "remove-desktop-cdp-policy";
                else if (a.StartsWith("--cdp-port=", StringComparison.OrdinalIgnoreCase))
                {
                    int cp;
                    if (!int.TryParse(a.Substring("--cdp-port=".Length), out cp) || cp < 1024 || cp > 65535)
                    {
                        opts.ParseError = "Invalid value for --cdp-port";
                        return opts;
                    }
                    opts.CdpPort = cp;
                }
                else if (string.Equals(a, "--cdp-port", StringComparison.OrdinalIgnoreCase))
                {
                    if (i + 1 >= args.Length) { opts.ParseError = "Missing value for --cdp-port"; return opts; }
                    int cp;
                    if (!int.TryParse(args[++i], out cp) || cp < 1024 || cp > 65535)
                    {
                        opts.ParseError = "Invalid value for --cdp-port";
                        return opts;
                    }
                    opts.CdpPort = cp;
                }
                else if (a.StartsWith("--install-dir=", StringComparison.OrdinalIgnoreCase)) opts.InstallDir = a.Substring("--install-dir=".Length);
                else if (string.Equals(a, "--install-dir", StringComparison.OrdinalIgnoreCase))
                {
                    if (i + 1 >= args.Length) { opts.ParseError = "Missing value for --install-dir"; return opts; }
                    opts.InstallDir = args[++i];
                }
                else if (a.StartsWith("--log-file=", StringComparison.OrdinalIgnoreCase)) opts.LogFile = a.Substring("--log-file=".Length);
                else if (string.Equals(a, "--log-file", StringComparison.OrdinalIgnoreCase))
                {
                    if (i + 1 >= args.Length) { opts.ParseError = "Missing value for --log-file"; return opts; }
                    opts.LogFile = args[++i];
                }
                else
                {
                    opts.ParseError = "Unknown argument: " + a;
                    return opts;
                }
            }
            return opts;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            CliOptions opts = ParseArgs(args ?? new string[0]);
            var logger = new Logger(opts.LogFile, delegate(string s)
            {
                if (!opts.Quiet || s.StartsWith("[ERROR]") || s.StartsWith("[DONE]"))
                {
                    try { Console.WriteLine(s); Console.Out.Flush(); } catch { }
                }
            });

            if (opts.ParseError != null)
            {
                try { Console.Error.WriteLine("[ERROR] " + opts.ParseError); } catch { }
                logger.Raw("[ERROR] " + opts.ParseError);
                return 2;
            }

            var fileLogger = new Logger(opts.LogFile, null);

            if (opts.Mode == "version")
            {
                fileLogger.Raw(InstallerInfo.Version);
                try { Console.WriteLine(InstallerInfo.Version); Console.Out.Flush(); } catch { }
                return 0;
            }

            if (opts.Mode == "status")
            {
                BridgeStatus st = InstallerCore.CollectStatus(opts.InstallDir);
                string json = InstallerCore.SerializeJson(st);
                if (!string.IsNullOrWhiteSpace(opts.LogFile))
                {
                    File.WriteAllText(opts.LogFile, json + Environment.NewLine, new UTF8Encoding(false));
                }
                try { Console.WriteLine(json); Console.Out.Flush(); } catch { }
                return 0;
            }

            if (opts.Mode == "self-test-gui")
            {
                try
                {
                    string resErr;
                    if (!InstallerCore.VerifyEmbeddedResources(out resErr))
                    {
                        throw new InvalidOperationException(resErr);
                    }
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    using (var form = new MainForm(opts))
                    {
                        IntPtr handle = form.Handle;
                        if (handle == IntPtr.Zero) throw new InvalidOperationException("MainForm handle creation failed.");
                        form.RefreshStatusSync();
                        if (!form.IsStatusRendered) throw new InvalidOperationException("MainForm status cards failed to render.");
                    }
                    string okMsg = "[OK] self-test-gui passed (resources verified, MainForm handle & status rendered).";
                    fileLogger.Raw(okMsg);
                    try { Console.WriteLine(okMsg); Console.Out.Flush(); } catch { }
                    return 0;
                }
                catch (Exception ex)
                {
                    string errMsg = "[ERROR] self-test-gui failed: " + ex.Message;
                    fileLogger.Raw(errMsg);
                    try { Console.Error.WriteLine(errMsg); } catch { }
                    return 1;
                }
            }

            if (opts.Mode == "install")
            {
                try
                {
                    InstallerCore.RunInstall(opts, logger, null);
                    return 0;
                }
                catch (Exception ex)
                {
                    logger.Log("[ERROR] " + ex.Message);
                    return 1;
                }
            }

            if (opts.Mode == "uninstall")
            {
                try
                {
                    InstallerCore.RunUninstall(opts, logger, null);
                    return 0;
                }
                catch (Exception ex)
                {
                    logger.Log("[ERROR] " + ex.Message);
                    return 1;
                }
            }

            if (opts.Mode == "apply-desktop-cdp-policy")
            {
                try
                {
                    InstallerCore.ApplyDesktopCdpPolicyDirect(opts.CdpPort, logger);
                    return 0;
                }
                catch (Exception ex)
                {
                    logger.Log("[ERROR] " + ex.Message);
                    return 1;
                }
            }

            if (opts.Mode == "remove-desktop-cdp-policy")
            {
                try
                {
                    InstallerCore.RemoveDesktopCdpPolicyDirect(logger);
                    return 0;
                }
                catch (Exception ex)
                {
                    logger.Log("[ERROR] " + ex.Message);
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm(opts));
            return 0;
        }
    }
}
