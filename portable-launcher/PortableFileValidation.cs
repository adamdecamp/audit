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


// Evidence file validation, hashing, verified copies, atomic writes, and mapped-folder probes.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    private static bool TryValidateEvidenceFile(string path, out string error)
    {
        bool cacheable;
        bool encryptedPdf;
        return TryValidateEvidenceFile(path, out error, out cacheable, out encryptedPdf);
    }

    private static bool TryValidateEvidenceFile(string path, out string error, out bool cacheable)
    {
        bool encryptedPdf;
        return TryValidateEvidenceFile(path, out error, out cacheable, out encryptedPdf);
    }

    private static bool TryValidateEvidenceFile(string path, out string error, out bool cacheable, out bool encryptedPdf)
    {
        error = "";
        cacheable = true;
        encryptedPdf = false;
        for (int attempt = 0; attempt < NetworkReadAttempts; attempt++)
        {
            try
            {
                var info = new FileInfo(path);
                if (!info.Exists) throw new FileNotFoundException("The evidence file is missing.");
                if (info.Length > EvidenceLimit) throw new InvalidDataException("The file exceeds the 100 MB evidence limit.");
                if (path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase))
                {
                    using (var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) encryptedPdf = ValidatePdfStream(stream, Path.GetFileName(path), info.Length);
                    return true;
                }
                if (path.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
                {
                    using (var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) encryptedPdf = ValidateEvidenceZip(stream, Path.GetFileName(path));
                    return true;
                }
                error = "Only PDF evidence or a ZIP containing one PDF is accepted.";
                return false;
            }
            catch (InvalidDataException ex) { error = CleanLine(ex.Message, 300); return false; }
            catch (IOException ex)
            {
                cacheable = false;error = CleanLine(ex.Message, 300);
                if (attempt + 1 >= NetworkReadAttempts) return false;
                Thread.Sleep(NetworkRetryDelay(attempt));
            }
            catch (UnauthorizedAccessException ex) { cacheable = false;error = CleanLine(ex.Message, 300);return false; }
            catch (Exception ex) { cacheable = false;error = CleanLine(ex.Message, 300);return false; }
        }
        return false;
    }

    private static bool ValidateEvidenceZip(Stream stream, string label)
    {
        using (var archive = new ZipArchive(stream, ZipArchiveMode.Read, true))
        {
            if (archive.Entries.Count == 0 || archive.Entries.Count > 8) throw new InvalidDataException("The ZIP must contain one PDF and no more than eight entries.");
            var files = new List<ZipArchiveEntry>();
            foreach (ZipArchiveEntry entry in archive.Entries)
            {
                ValidateZipEntryName(entry.FullName);
                bool directory = entry.FullName.EndsWith("/", StringComparison.Ordinal);
                if (directory) continue;
                files.Add(entry);
                if (!entry.FullName.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The ZIP may contain PDF evidence only.");
                if (entry.Length > EvidenceLimit || entry.CompressedLength > EvidenceLimit) throw new InvalidDataException("A ZIP entry exceeds the 100 MB evidence limit.");
                if (entry.Length > 1024L * 1024 && entry.Length / Math.Max(1D, entry.CompressedLength) > 200D) throw new InvalidDataException("The ZIP expansion ratio exceeds the safety limit.");
            }
            if (files.Count != 1) throw new InvalidDataException("The ZIP must contain exactly one PDF and no other files.");
            try { using (Stream pdf = files[0].Open()) return ValidatePdfStream(pdf, files[0].FullName, files[0].Length); }
            catch (InvalidDataException) { throw; }
            catch (Exception) { throw new InvalidDataException(label + " contains an unsupported or unreadable PDF entry."); }
        }
    }

    private static void ValidateZipEntryName(string name)
    {
        if (String.IsNullOrWhiteSpace(name) || name.IndexOf('\0') >= 0 || name.IndexOf('\\') >= 0 || name.StartsWith("/", StringComparison.Ordinal) || (name.Length > 1 && Char.IsLetter(name[0]) && name[1] == ':')) throw new InvalidDataException("The ZIP contains an unsafe entry path.");
        foreach (string segment in name.Split('/')) if (segment == "." || segment == "..") throw new InvalidDataException("The ZIP contains an unsafe entry path.");
    }

    private static bool ValidatePdfStream(Stream stream, string label, long expectedLength)
    {
        byte[] buffer = new byte[8192], head = new byte[1024], tail = new byte[4096], encryptionMarker = Encoding.ASCII.GetBytes("/Encrypt");
        int headCount = 0, tailCount = 0, tailPosition = 0, encryptionMatched = 0, read;
        bool encryptedPdf = false;
        long total = 0;
        while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
        {
            total += read;
            if (total > EvidenceLimit) throw new InvalidDataException(label + " exceeds the 100 MB evidence limit.");
            if (headCount < head.Length)
            {
                int copy = Math.Min(read, head.Length - headCount);
                Buffer.BlockCopy(buffer, 0, head, headCount, copy);
                headCount += copy;
            }
            for (int index = 0; index < read; index++)
            {
                byte value = buffer[index];
                if (!encryptedPdf)
                {
                    if (value == encryptionMarker[encryptionMatched]) { encryptionMatched++;if (encryptionMatched == encryptionMarker.Length) encryptedPdf = true; }
                    else encryptionMatched = value == encryptionMarker[0] ? 1 : 0;
                }
                tail[tailPosition] = buffer[index];
                tailPosition = (tailPosition + 1) % tail.Length;
                if (tailCount < tail.Length) tailCount++;
            }
        }
        if (total < 16 || (expectedLength >= 0 && total != expectedLength)) throw new InvalidDataException(label + " is empty or truncated.");
        byte[] pdfHeader = Encoding.ASCII.GetBytes("%PDF-"), pdfEnd = Encoding.ASCII.GetBytes("%%EOF"), orderedTail = new byte[tailCount];
        int tailStart = tailCount == tail.Length ? tailPosition : 0;
        for (int index = 0; index < tailCount; index++) orderedTail[index] = tail[(tailStart + index) % tail.Length];
        if (!ContainsBytes(head, headCount, pdfHeader)) throw new InvalidDataException(label + " does not contain a valid PDF header.");
        if (!ContainsBytes(orderedTail, orderedTail.Length, pdfEnd)) throw new InvalidDataException(label + " does not contain a valid PDF end marker.");
        return encryptedPdf;
    }

    private static bool ContainsBytes(byte[] bytes, int length, byte[] sequence)
    {
        for (int offset = 0; offset <= length - sequence.Length; offset++)
        {
            bool matches = true;
            for (int index = 0; index < sequence.Length; index++) if (bytes[offset + index] != sequence[index]) { matches = false; break; }
            if (matches) return true;
        }
        return false;
    }

    private static void ValidateSystemId(string value) { if (String.IsNullOrWhiteSpace(value) || value.Length > 100 || value.IndexOfAny(new[] { '/', '\\', '\r', '\n', '\0' }) >= 0) throw new InvalidDataException("The information-system identifier is invalid."); }
    private static void ValidateSessionId(string value) { if (String.IsNullOrWhiteSpace(value) || value.Length > 100 || value.IndexOfAny(new[] { '\r', '\n', '\0' }) >= 0) throw new InvalidDataException("The session identifier is invalid."); }
    private static Dictionary<string, object> ObjectDictionary(object value) { var result = value as Dictionary<string, object>; if (result == null) throw new InvalidDataException("The JSON object is invalid."); return result; }
    private static object[] ObjectArray(object value) { var result = value as object[]; if (result == null) throw new InvalidDataException("The JSON array is invalid."); return result; }
    private static string CleanLine(string value, int max) { if (value == null) return ""; var builder = new StringBuilder(); foreach (char c in value) builder.Append(Char.IsControl(c) ? ' ' : c); string clean = builder.ToString().Trim(); return clean.Length > max ? clean.Substring(0, max) : clean; }
    private static bool TryReadFileMetadata(string path, out long size, out long modifiedUnixMilliseconds, out string error)
    {
        size = 0L;modifiedUnixMilliseconds = 0L;error = "";
        for (int attempt = 0; attempt < NetworkReadAttempts; attempt++)
        {
            try
            {
                var info = new FileInfo(path);info.Refresh();
                if (!info.Exists) throw new FileNotFoundException("The evidence file no longer exists.", path);
                size = info.Length;modifiedUnixMilliseconds = new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds();
                return true;
            }
            catch (IOException ex)
            {
                error = CleanLine(ex.Message, 300);
                if (attempt + 1 >= NetworkReadAttempts) return false;
                Thread.Sleep(NetworkRetryDelay(attempt));
            }
            catch (UnauthorizedAccessException ex) { error = CleanLine(ex.Message, 300);return false; }
        }
        return false;
    }
    private static string ReadText(string path, long limit)
    {
        for (int attempt = 0; ; attempt++)
        {
            try { var info = new FileInfo(path);if (!info.Exists) throw new FileNotFoundException("The requested file is missing.");if (info.Length > limit) throw new InvalidDataException("The requested file exceeds its size limit.");return File.ReadAllText(path, Encoding.UTF8); }
            catch (IOException) { if (attempt + 1 >= NetworkReadAttempts) throw;Thread.Sleep(NetworkRetryDelay(attempt)); }
        }
    }
    private static string EvidencePdfSha256(string path)
    {
        for (int attempt = 0; attempt < NetworkReadAttempts; attempt++)
        {
            try
            {
                if (path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) using (Stream input = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) return Sha256Stream(input);
                if (path.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
                {
                    using (Stream input = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                    using (var archive = new ZipArchive(input, ZipArchiveMode.Read, false))
                    {
                        ZipArchiveEntry entry = archive.Entries.Single(item => !item.FullName.EndsWith("/", StringComparison.Ordinal) && item.FullName.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase));
                        using (Stream pdf = entry.Open()) return Sha256Stream(pdf);
                    }
                }
                throw new InvalidDataException("Evidence content hashing accepts only PDF or ZIP evidence.");
            }
            catch (IOException) { if (attempt + 1 >= NetworkReadAttempts) throw;Thread.Sleep(NetworkRetryDelay(attempt)); }
        }
        throw new IOException("Evidence content hashing did not complete within the network retry budget.");
    }

    private static string Sha256Stream(Stream value) { using (var sha = SHA256.Create()) { return BitConverter.ToString(sha.ComputeHash(value)).Replace("-", "").ToLowerInvariant(); } }
    private static string Sha256(string value) { using (var sha = SHA256.Create()) { return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(value))).Replace("-", "").ToLowerInvariant(); } }
    private static bool TryValidateEvidenceBytes(byte[] bytes, string path, out string error) { error = "";try { using (var stream = new MemoryStream(bytes, false)) { if (path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) ValidatePdfStream(stream, Path.GetFileName(path), bytes.LongLength);else if (path.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) ValidateEvidenceZip(stream, Path.GetFileName(path));else { error = "Only PDF evidence or a ZIP containing one PDF is accepted.";return false; } }return true; } catch (Exception ex) { error = CleanLine(ex.Message, 300);return false; } }
    // A rename in one directory, or a move within one local volume that passes no junction, is a metadata change that cannot rewrite file contents, so its post-move SHA-256 reread is skipped. Network and cross-volume moves are still reread.
    private static bool MoveKeepsContents(string root, string source, string destination) { try { string from = Path.GetDirectoryName(Path.GetFullPath(source)), to = Path.GetDirectoryName(Path.GetFullPath(destination));if (String.Equals(from, to, StringComparison.OrdinalIgnoreCase)) return true;return !IsNetworkRoot(root) && String.Equals(Path.GetPathRoot(from), Path.GetPathRoot(to), StringComparison.OrdinalIgnoreCase) && !ThroughReparsePoint(from) && !ThroughReparsePoint(to); } catch { return false; } }
    private static bool ThroughReparsePoint(string directory) { for (var current = new DirectoryInfo(directory); current != null && current.Parent != null; current = current.Parent) if ((current.Attributes & FileAttributes.ReparsePoint) != 0) return true;return false; }
    private static string Sha256Bytes(byte[] value) { using (var sha = SHA256.Create()) { return BitConverter.ToString(sha.ComputeHash(value)).Replace("-", "").ToLowerInvariant(); } }
    private static byte[] ReadAllBytesWithRetry(string path, long limit)
    {
        for (int attempt = 0; attempt < NetworkReadAttempts; attempt++)
        {
            try { var info = new FileInfo(path);info.Refresh();if (!info.Exists) throw new FileNotFoundException("The requested file is missing.", path);if (info.Length > limit) throw new InvalidDataException("The requested file exceeds its size limit.");return File.ReadAllBytes(path); }
            catch (IOException) { if (attempt + 1 >= NetworkReadAttempts) throw;Thread.Sleep(NetworkRetryDelay(attempt)); }
        }
        throw new IOException("The requested file could not be read within the network retry budget.");
    }
    private static string FileHashWithRetry(string path, long limit)
    {
        for (int attempt = 0; attempt < NetworkReadAttempts; attempt++)
        {
            try
            {
                var info = new FileInfo(path);info.Refresh();if (!info.Exists) throw new FileNotFoundException("The requested file is missing.", path);if (info.Length > limit) throw new InvalidDataException("The requested file exceeds its size limit.");
                using (Stream input = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) return Sha256Stream(input);
            }
            catch (IOException) { if (attempt + 1 >= NetworkReadAttempts) throw;Thread.Sleep(NetworkRetryDelay(attempt)); }
        }
        throw new IOException("The requested file could not be hashed within the network retry budget.");
    }
    private static string TryFileHash(string path) { try { return FileHashWithRetry(path, Math.Max(ManifestLimit, EvidenceLimit)); } catch { return ""; } }
    // True only when the folder can be listed and does not hold the file. A folder that cannot be read right now is
    // not proof that the file is gone, so that case is left to the retrying readers.
    private static bool FileIsAbsent(string path)
    {
        try { return !Directory.EnumerateFiles(Path.GetDirectoryName(path), Path.GetFileName(path), SearchOption.TopDirectoryOnly).Any(); }
        catch { return false; }
    }

    private static string StreamVerifiedEvidenceCopy(string source, string destination, out long copiedBytes)
    {
        copiedBytes = 0L;
        for (int attempt = 0; attempt < 3; attempt++)
        {
            TryDelete(destination);
            try
            {
                var info = new FileInfo(source);info.Refresh();if (!info.Exists) throw new FileNotFoundException("The staged evidence file no longer exists.", source);if (info.Length > EvidenceLimit) throw new InvalidDataException("A staged evidence file exceeds the publication size limit.");
                long total = 0L;byte[] buffer = new byte[1024 * 1024];
                using (var sha = SHA256.Create())
                using (Stream input = File.Open(source, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (var output = OpenCompatibleFileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None, buffer.Length))
                {
                    int read;while ((read = input.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        total += read;if (total > EvidenceLimit) throw new InvalidDataException("A staged evidence file exceeds the publication size limit.");
                        sha.TransformBlock(buffer, 0, read, buffer, 0);output.Write(buffer, 0, read);
                    }
                    sha.TransformFinalBlock(new byte[0], 0, 0);FlushCompatible(output);copiedBytes = total;
                    return BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
                }
            }
            catch (IOException) { TryDelete(destination);if (attempt + 1 >= 3) throw;Thread.Sleep(NetworkRetryDelay(attempt)); }
            catch { TryDelete(destination);throw; }
        }
        throw new IOException("The staged evidence file could not be copied within the network retry budget.");
    }
    private static FileStream OpenCompatibleFileStream(string path, FileMode mode, FileAccess access, FileShare share, int bufferSize)
    {
        return new FileStream(path, mode, access, share, bufferSize, FileOptions.None);
    }
    private static void FlushCompatible(FileStream stream)
    {
        stream.Flush();
    }
    private static void AtomicWrite(string path, byte[] bytes)
    {
        string expectedHash = Sha256Bytes(bytes);
        for (int attempt = 0; ; attempt++)
        {
            string directory = Path.GetDirectoryName(path);
            Directory.CreateDirectory(directory);
            string operationId = Guid.NewGuid().ToString("N"), temporary = Path.Combine(directory, ".isut-" + operationId + ".tmp"), previous = Path.Combine(directory, ".isut-" + operationId + ".previous");
            try
            {
                using (var stream = OpenCompatibleFileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920))
                {
                    stream.Write(bytes, 0, bytes.Length);
                    FlushCompatible(stream);
                }
                if (File.Exists(path))
                {
                    TryDelete(previous);
                    try { File.Replace(temporary, path, previous, true); }
                    catch (PlatformNotSupportedException) { VerifiedCopyReplace(temporary, path, previous, bytes); }
                    catch (IOException) { VerifiedCopyReplace(temporary, path, previous, bytes); }
                }
                else File.Move(temporary, path);
                if (!String.Equals(Sha256Bytes(ReadAllBytesWithRetry(path, Math.Max(ManifestLimit, bytes.LongLength))), expectedHash, StringComparison.OrdinalIgnoreCase)) throw new IOException("The network-share write completed but failed its SHA-256 verification.");
                TryDelete(previous);
                return;
            }
            catch (IOException error)
            {
                if (attempt + 1 >= NetworkWriteAttempts) throw new IOException("Compatible write failed for " + Path.GetFileName(path) + " during create, replace, or verification after network-aware retries. " + CleanLine(error.Message, 300), error);
                Thread.Sleep(NetworkRetryDelay(attempt));
            }
            finally { TryDelete(temporary); }
        }
    }
    private static void VerifiedCopyReplace(string temporary, string path, string previous, byte[] expected)
    {
        File.Copy(path, previous, true);
        try
        {
            File.Copy(temporary, path, true);
            if (!String.Equals(Sha256Bytes(ReadAllBytesWithRetry(path, Math.Max(ManifestLimit, expected.LongLength))), Sha256Bytes(expected), StringComparison.OrdinalIgnoreCase)) throw new IOException("The network-share fallback write failed its SHA-256 verification.");
            TryDelete(temporary);
        }
        catch
        {
            try { if (File.Exists(previous)) File.Copy(previous, path, true); } catch { }
            throw;
        }
    }
    private static void ProbeMappedFolder(string root)
    {
        byte[] expected = Encoding.ASCII.GetBytes("ISUT-MAPPED-FOLDER-PROBE");
        for (int attempt = 0; ; attempt++)
        {
            string path = Path.Combine(root, ".isut-map-probe-" + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                using (var stream = OpenCompatibleFileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096))
                {
                    stream.Write(expected, 0, expected.Length);
                    FlushCompatible(stream);
                }
                byte[] actual = ReadAllBytesWithRetry(path, 4096);
                if (!String.Equals(Sha256Bytes(actual), Sha256Bytes(expected), StringComparison.OrdinalIgnoreCase)) throw new IOException("The mapped-folder probe could not verify the bytes it wrote.");
                File.Delete(path);
                return;
            }
            catch (IOException error)
            {
                TryDelete(path);
                if (attempt + 1 >= NetworkReadAttempts) throw new IOException("Mapped-folder compatibility probe failed after network-aware retries while creating, writing, reading, or deleting a temporary file. " + CleanLine(error.Message, 300), error);
                Thread.Sleep(NetworkRetryDelay(attempt));
            }
            catch (Exception error)
            {
                TryDelete(path);
                throw new IOException("Mapped-folder compatibility probe failed while creating, writing, reading, or deleting a temporary file. " + CleanLine(error.Message, 300), error);
            }
        }
    }
    private static void TryDelete(string path) { try { if (File.Exists(path)) File.Delete(path); } catch { } }
}
