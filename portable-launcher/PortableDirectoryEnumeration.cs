using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;


// Directory and scan enumeration through managed, native, and Shell APIs, with reparse-point and network retry handling.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    private static DirectoryScanEntry[] EnumerateDirectoryEntries(string root, string directory)
    {
        if (DirectoryEnumerationForTests != null) DirectoryEnumerationForTests(directory);
        string key = null;
        if (threadEnumerationSnapshotEnabled)
        {
            key = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToUpperInvariant();DirectoryScanEntry[] cached;
            if (threadEnumerationSnapshot != null && threadEnumerationSnapshot.TryGetValue(key, out cached)) { threadEnumerationSnapshotHits++;return cached; }
        }
        for (int attempt = 0; ; attempt++)
        {
            try { DirectoryScanEntry[] entries = EnumerateDirectoryEntriesOnce(root, directory);if (threadEnumerationSnapshotEnabled) { if (threadEnumerationSnapshot == null) threadEnumerationSnapshot = new Dictionary<string, DirectoryScanEntry[]>(StringComparer.OrdinalIgnoreCase);threadEnumerationSnapshot[key] = entries;threadEnumerationSnapshotMisses++; }return entries; }
            catch (IOException) { if (attempt + 1 >= NetworkReadAttempts) throw;Thread.Sleep(NetworkRetryDelay(attempt)); }
        }
    }

    private static void BeginEnumerationSnapshot()
    {
        threadEnumerationSnapshot = new Dictionary<string, DirectoryScanEntry[]>(StringComparer.OrdinalIgnoreCase);threadEnumerationSnapshotHits = 0;threadEnumerationSnapshotMisses = 0;threadEnumerationSnapshotEnabled = true;
    }

    private static void ResetEnumerationSnapshot()
    {
        if (threadEnumerationSnapshot != null) threadEnumerationSnapshot.Clear();threadEnumerationSnapshotHits = 0;threadEnumerationSnapshotMisses = 0;
    }

    private static void EndEnumerationSnapshot()
    {
        threadEnumerationSnapshotEnabled = false;threadEnumerationSnapshot = null;
    }

    private static DirectoryScanEntry[] EnumerateDirectoryEntriesOnce(string root, string directory)
    {
        if (ForceShellEnumerationForTests) return EnumerateShellDirectoryEntries(root, directory);
        if (ForceNativeEnumerationForTests) return EnumerateNativeDirectoryEntries(root, directory);
        try { return EnumerateManagedDirectoryEntries(root, directory, "*"); }
        catch (IOException error)
        {
            if ((error.HResult & 0xffff) != 87) throw ScanFailure(root, directory, "enumerating directory entries", error);
            try { return EnumerateManagedDirectoryEntries(root, directory, "*.*"); }
            catch (IOException fallback)
            {
                if ((fallback.HResult & 0xffff) == 87) return EnumerateNativeDirectoryEntries(root, directory);
                throw ScanFailure(root, directory, "enumerating directory entries with the compatible managed search pattern", fallback);
            }
            catch (UnauthorizedAccessException fallback) { throw ScanFailure(root, directory, "enumerating directory entries with the compatible managed search pattern", fallback); }
        }
        catch (UnauthorizedAccessException error) { throw ScanFailure(root, directory, "enumerating directory entries", error); }
    }

    private static DirectoryScanEntry[] EnumerateManagedDirectoryEntries(string root, string directory, string pattern)
    {
        FileSystemInfo[] items = new DirectoryInfo(directory).GetFileSystemInfos(pattern, SearchOption.TopDirectoryOnly);
        var result = new List<DirectoryScanEntry>(items.Length);
        foreach (FileSystemInfo item in items)
        {
            try
            {
                bool isDirectory = (item.Attributes & FileAttributes.Directory) != 0;
                result.Add(new DirectoryScanEntry { Path = item.FullName, IsDirectory = isDirectory, IsReparsePoint = (item.Attributes & FileAttributes.ReparsePoint) != 0, HasAttributes = true, HasMetadata = !isDirectory, Size = isDirectory ? 0L : ((FileInfo)item).Length, LastModifiedUnixMs = isDirectory ? 0L : new DateTimeOffset(item.LastWriteTimeUtc).ToUnixTimeMilliseconds() });
            }
            catch { result.Add(new DirectoryScanEntry { Path = item.FullName, IsDirectory = item is DirectoryInfo, IsReparsePoint = false, HasAttributes = false, HasMetadata = false }); }
        }
        return result.ToArray();
    }

    private static DirectoryScanEntry[] EnumerateNativeDirectoryEntries(string root, string directory)
    {
        int lastError = 87;
        foreach (string pattern in new[] { "*", "*.*" })
        {
            NativeFindData data;IntPtr handle = FindFirstFileW(Path.Combine(directory, pattern), out data);
            if (handle == InvalidFindHandle)
            {
                lastError = Marshal.GetLastWin32Error();
                if (lastError == 2 || lastError == 18) return new DirectoryScanEntry[0];
                if (lastError == 87) continue;
                throw ScanFailure(root, directory, "enumerating directory entries through the native Windows path", new IOException("Windows error " + lastError.ToString(CultureInfo.InvariantCulture) + "."));
            }
            var result = new List<DirectoryScanEntry>();
            try
            {
                while (true)
                {
                    string name = data.FileName;
                    if (!String.IsNullOrEmpty(name) && name != "." && name != "..")
                    {
                        bool isDirectory = (data.Attributes & FileAttributes.Directory) != 0;long modified = 0L;
                        if (!isDirectory)
                        {
                            try { long fileTime = ((long)data.LastWriteTime.dwHighDateTime << 32) | (uint)data.LastWriteTime.dwLowDateTime;modified = new DateTimeOffset(DateTime.FromFileTimeUtc(fileTime)).ToUnixTimeMilliseconds(); }
                            catch { modified = 0L; }
                        }
                        result.Add(new DirectoryScanEntry { Path = Path.Combine(directory, name), IsDirectory = isDirectory, IsReparsePoint = (data.Attributes & FileAttributes.ReparsePoint) != 0, HasAttributes = true, HasMetadata = !isDirectory && modified > 0L, Size = isDirectory ? 0L : (((long)data.FileSizeHigh << 32) | data.FileSizeLow), LastModifiedUnixMs = modified });
                    }
                    if (FindNextFileW(handle, out data)) continue;
                    lastError = Marshal.GetLastWin32Error();
                    if (lastError == 87) return EnumerateShellDirectoryEntries(root, directory);
                    if (lastError != 18) throw ScanFailure(root, directory, "enumerating directory entries through the native Windows path", new IOException("Windows error " + lastError.ToString(CultureInfo.InvariantCulture) + "."));
                    return result.ToArray();
                }
            }
            finally { FindClose(handle); }
        }
        return EnumerateShellDirectoryEntries(root, directory);
    }

    private static DirectoryScanEntry[] EnumerateShellDirectoryEntries(string root, string directory)
    {
        var result = new List<DirectoryScanEntry>();
        foreach (string path in EnumerateShellScanEntries(root, directory, false)) result.Add(new DirectoryScanEntry { Path = path, IsDirectory = false, HasMetadata = false });
        foreach (string path in EnumerateShellScanEntries(root, directory, true)) result.Add(new DirectoryScanEntry { Path = path, IsDirectory = true, IsReparsePoint = IsScanReparsePoint(root, path), HasMetadata = false });
        return result.ToArray();
    }

    private static string[] EnumerateScanFiles(string root, string directory)
    {
        for (int attempt = 0; ; attempt++)
        {
            try { return EnumerateScanFilesOnce(root, directory); }
            catch (IOException) { if (attempt + 1 >= NetworkReadAttempts) throw;Thread.Sleep(NetworkRetryDelay(attempt)); }
        }
    }

    private static string[] EnumerateScanFilesOnce(string root, string directory)
    {
        if (ForceShellEnumerationForTests) return EnumerateShellScanEntries(root, directory, false);
        if (ForceNativeEnumerationForTests) return EnumerateNativeScanEntries(root, directory, false);
        try { return Directory.GetFiles(directory, "*", SearchOption.TopDirectoryOnly); }
        catch (IOException error)
        {
            if ((error.HResult & 0xffff) != 87) throw ScanFailure(root, directory, "enumerating files", error);
            try { return Directory.GetFiles(directory, "*.*", SearchOption.TopDirectoryOnly); }
            catch (IOException fallback)
            {
                if ((fallback.HResult & 0xffff) == 87) return EnumerateNativeScanEntries(root, directory, false);
                throw ScanFailure(root, directory, "enumerating files with the compatible managed search pattern", fallback);
            }
            catch (UnauthorizedAccessException fallback) { throw ScanFailure(root, directory, "enumerating files with the compatible managed search pattern", fallback); }
        }
        catch (UnauthorizedAccessException error) { throw ScanFailure(root, directory, "enumerating files", error); }
    }

    private static string[] EnumerateScanDirectories(string root, string directory)
    {
        for (int attempt = 0; ; attempt++)
        {
            try { return EnumerateScanDirectoriesOnce(root, directory); }
            catch (IOException) { if (attempt + 1 >= NetworkReadAttempts) throw;Thread.Sleep(NetworkRetryDelay(attempt)); }
        }
    }

    private static string[] EnumerateScanDirectoriesOnce(string root, string directory)
    {
        if (ForceShellEnumerationForTests) return EnumerateShellScanEntries(root, directory, true);
        if (ForceNativeEnumerationForTests) return EnumerateNativeScanEntries(root, directory, true);
        try { return Directory.GetDirectories(directory, "*", SearchOption.TopDirectoryOnly); }
        catch (IOException error)
        {
            if ((error.HResult & 0xffff) != 87) throw ScanFailure(root, directory, "enumerating subfolders", error);
            try { return Directory.GetDirectories(directory, "*.*", SearchOption.TopDirectoryOnly); }
            catch (IOException fallback)
            {
                if ((fallback.HResult & 0xffff) == 87) return EnumerateNativeScanEntries(root, directory, true);
                throw ScanFailure(root, directory, "enumerating subfolders with the compatible managed search pattern", fallback);
            }
            catch (UnauthorizedAccessException fallback) { throw ScanFailure(root, directory, "enumerating subfolders with the compatible managed search pattern", fallback); }
        }
        catch (UnauthorizedAccessException error) { throw ScanFailure(root, directory, "enumerating subfolders", error); }
    }

    private static string[] EnumerateNativeScanEntries(string root, string directory, bool directories)
    {
        string kind = directories ? "subfolders" : "files";
        int lastError = 87;
        foreach (string pattern in new[] { "*", "*.*" })
        {
            NativeFindData data;
            IntPtr handle = FindFirstFileW(Path.Combine(directory, pattern), out data);
            if (handle == InvalidFindHandle)
            {
                lastError = Marshal.GetLastWin32Error();
                if (lastError == 2 || lastError == 18) return new string[0];
                if (lastError == 87) continue;
                throw ScanFailure(root, directory, "enumerating " + kind + " through the native Windows fallback", new IOException("Windows error " + lastError.ToString(CultureInfo.InvariantCulture) + "."));
            }

            var result = new List<string>();
            try
            {
                while (true)
                {
                    string name = data.FileName;
                    bool isDirectory = (data.Attributes & FileAttributes.Directory) != 0;
                    if (!String.IsNullOrEmpty(name) && name != "." && name != ".." && isDirectory == directories) result.Add(Path.Combine(directory, name));
                    if (FindNextFileW(handle, out data)) continue;
                    lastError = Marshal.GetLastWin32Error();
                    if (lastError == 87) return EnumerateShellScanEntries(root, directory, directories);
                    if (lastError != 18) throw ScanFailure(root, directory, "enumerating " + kind + " through the native Windows fallback", new IOException("Windows error " + lastError.ToString(CultureInfo.InvariantCulture) + "."));
                    return result.ToArray();
                }
            }
            finally { FindClose(handle); }
        }
        return EnumerateShellScanEntries(root, directory, directories);
    }

    private static string[] EnumerateShellScanEntries(string root, string directory, bool directories)
    {
        string kind = directories ? "subfolders" : "files";
        object shell = null, folder = null, items = null;
        try
        {
            Type shellType = Type.GetTypeFromProgID("Shell.Application");
            if (shellType == null) throw new NotSupportedException("The Windows Shell namespace is unavailable.");
            shell = Activator.CreateInstance(shellType);
            folder = shellType.InvokeMember("NameSpace", BindingFlags.InvokeMethod, null, shell, new object[] { directory });
            if (folder == null) throw new DirectoryNotFoundException("Windows Explorer could not open the folder.");
            Type folderType = folder.GetType();
            items = folderType.InvokeMember("Items", BindingFlags.InvokeMethod, null, folder, null);
            if (items == null) throw new IOException("Windows Explorer did not return the folder contents.");
            Type itemsType = items.GetType();
            int count = Convert.ToInt32(itemsType.InvokeMember("Count", BindingFlags.GetProperty, null, items, null), CultureInfo.InvariantCulture);
            if (count < 0 || count > 100000) throw new InvalidDataException("The Windows Explorer folder item count exceeds the scan limit.");
            string fullDirectory = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            var result = new List<string>(Math.Min(count, 4096));
            for (int index = 0; index < count; index++)
            {
                object item = null;
                try
                {
                    item = itemsType.InvokeMember("Item", BindingFlags.InvokeMethod, null, items, new object[] { index });
                    if (item == null) continue;
                    Type itemType = item.GetType();
                    bool isFolder = Convert.ToBoolean(itemType.InvokeMember("IsFolder", BindingFlags.GetProperty, null, item, null), CultureInfo.InvariantCulture);
                    bool isLink = Convert.ToBoolean(itemType.InvokeMember("IsLink", BindingFlags.GetProperty, null, item, null), CultureInfo.InvariantCulture);
                    string path = Convert.ToString(itemType.InvokeMember("Path", BindingFlags.GetProperty, null, item, null), CultureInfo.InvariantCulture);
                    if (String.IsNullOrWhiteSpace(path) || isLink) continue;
                    // Explorer exposes ZIP archives as namespace folders. They remain evidence files for Sync.
                    if (path.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) isFolder = false;
                    if (isFolder != directories) continue;
                    string full = Path.GetFullPath(path);
                    if (!full.StartsWith(fullDirectory, StringComparison.OrdinalIgnoreCase) || !String.Equals(Path.GetDirectoryName(full), fullDirectory.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) continue;
                    result.Add(full);
                }
                finally { ReleaseComObject(item); }
            }
            return result.ToArray();
        }
        catch (Exception error)
        {
            Exception detail = error is TargetInvocationException && error.InnerException != null ? error.InnerException : error;
            throw ScanFailure(root, directory, "enumerating " + kind + " through the Windows Explorer namespace fallback", detail);
        }
        finally
        {
            ReleaseComObject(items);
            ReleaseComObject(folder);
            ReleaseComObject(shell);
        }
    }

    private static void ReleaseComObject(object value)
    {
        if (value == null || !Marshal.IsComObject(value)) return;
        try { Marshal.ReleaseComObject(value); }
        catch { }
    }

    private static bool IsScanReparsePoint(string root, string directory)
    {
        try
        {
            if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) == 0) return false;
            NativeFindData data;IntPtr handle = FindFirstFileW(directory, out data);
            if (handle == InvalidFindHandle) return true;
            try { return ReparseTagMayEscapeMappedTree(data.Reserved0); }
            finally { FindClose(handle); }
        }
        catch (IOException error)
        {
            if ((error.HResult & 0xffff) != 87) throw ScanFailure(root, directory, "checking folder attributes", error);
            uint attributes = GetFileAttributesW(directory);
            if (attributes == InvalidFileAttributes)
            {
                int code = Marshal.GetLastWin32Error();
                throw ScanFailure(root, directory, "checking folder attributes through the native Windows fallback", new IOException("Windows error " + code.ToString(CultureInfo.InvariantCulture) + "."));
            }
            return (((FileAttributes)attributes) & FileAttributes.ReparsePoint) != 0;
        }
        catch (UnauthorizedAccessException error) { throw ScanFailure(root, directory, "checking folder attributes", error); }
    }

    internal static bool ReparseTagMayEscapeMappedTree(uint tag)
    {
        // Name-surrogate reparse points (junctions and symbolic links) can leave the
        // mapped tree. Cloud placeholder tags, including OneDrive, do not redirect
        // the namespace and must remain traversable during a full-system scan.
        return tag == 0 || (tag & ReparseTagNameSurrogate) != 0;
    }

    private static IOException ScanFailure(string root, string path, string stage, Exception error)
    {
        string location;
        try { location = String.Equals(Path.GetFullPath(root), Path.GetFullPath(path), StringComparison.OrdinalIgnoreCase) ? "." : Relative(root, path).Replace(Path.DirectorySeparatorChar, '/'); }
        catch { location = CleanLine(path, 300); }
        return new IOException("Scan failed while " + stage + " at " + location + ". " + CleanLine(error.Message, 300), error);
    }

    private static int NetworkRetryDelay(int attempt)
    {
        int delay = Math.Min(8000, 500 * (1 << Math.Min(attempt, 4)));Func<int, int> forTests = NetworkRetryDelayForTests;
        return forTests == null ? delay : forTests(delay);
    }

    private static bool DirectoryExistsWithRetry(string path)
    {
        for (int attempt = 0; attempt < NetworkReadAttempts; attempt++)
        {
            if (Directory.Exists(path)) return true;
            if (attempt + 1 < NetworkReadAttempts) Thread.Sleep(NetworkRetryDelay(attempt));
        }
        return false;
    }

    private static string NormalizeRootPath(string path)
    {
        if (String.IsNullOrWhiteSpace(path) || path.StartsWith(@"\\?\", StringComparison.Ordinal) || path.StartsWith(@"\\.\", StringComparison.Ordinal)) throw new InvalidDataException("The selected system folder path is invalid.");
        string full = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (Directory.Exists(full)) EnsureReparseSafePath(full, full);
        return full;
    }

    private static string SafePart(string value, int max)
    {
        string clean = CleanLine(value, max);
        foreach (char c in Path.GetInvalidFileNameChars()) clean = clean.Replace(c, '_');
        clean = clean.TrimEnd('.', ' ');
        return String.IsNullOrWhiteSpace(clean) ? "Unknown" : clean;
    }
}
