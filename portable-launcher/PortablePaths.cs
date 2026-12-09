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


// Path safety, managed storage directory rules, organization storage locations, and active evidence recovery.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    private static string SafeBackupPath(string directory, string filename)
    {
        if (String.IsNullOrEmpty(filename) || filename != Path.GetFileName(filename) || !filename.StartsWith("user-tracker-", StringComparison.Ordinal) || !(filename.EndsWith(".json", StringComparison.OrdinalIgnoreCase) || filename.EndsWith(".json.gz", StringComparison.OrdinalIgnoreCase))) throw new InvalidDataException("The backup filename is invalid.");
        return SafeRelativePath(directory, filename);
    }

    private static string SafeRelativePath(string root, string relative)
    {
        if (String.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative)) throw new InvalidDataException("The requested file path is invalid.");
        string fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        string full = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
        if (!full.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase)) throw new UnauthorizedAccessException("The requested file is outside the mapped system folder.");
        EnsureReparseSafePath(fullRoot.TrimEnd(Path.DirectorySeparatorChar), full);
        return full;
    }

    internal static void EnsureReparseSafePath(string root, string candidate)
    {
        string fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), fullCandidate = Path.GetFullPath(candidate);
        if (!String.Equals(fullCandidate.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), fullRoot, StringComparison.OrdinalIgnoreCase) && !fullCandidate.StartsWith(fullRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new UnauthorizedAccessException("The requested file is outside the mapped system folder.");
        string relative = String.Equals(fullCandidate.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), fullRoot, StringComparison.OrdinalIgnoreCase) ? "" : fullCandidate.Substring(fullRoot.Length + 1);
        string current = fullRoot;
        CheckEscapingReparsePoint(current);
        foreach (string segment in relative.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, segment);
            if (!File.Exists(current) && !Directory.Exists(current)) break;
            CheckEscapingReparsePoint(current);
        }
    }

    private static void CheckEscapingReparsePoint(string path)
    {
        uint? overridden = ReparseTagOverrideForTests == null ? (uint?)null : ReparseTagOverrideForTests(path);
        if (overridden.HasValue)
        {
            if (ReparseTagMayEscapeMappedTree(overridden.Value)) throw new UnauthorizedAccessException("The requested path crosses a symbolic link or junction and is not allowed.");
            return;
        }
        FileAttributes attributes;
        try { attributes = File.GetAttributes(path); }
        catch (FileNotFoundException) { return; }
        catch (DirectoryNotFoundException) { return; }
        if ((attributes & FileAttributes.ReparsePoint) == 0) return;
        NativeFindData data;IntPtr handle = FindFirstFileW(path, out data);
        if (handle == InvalidFindHandle) throw new UnauthorizedAccessException("The requested reparse point could not be verified safely.");
        try { if (ReparseTagMayEscapeMappedTree(data.Reserved0)) throw new UnauthorizedAccessException("The requested path crosses a symbolic link or junction and is not allowed."); }
        finally { FindClose(handle); }
    }

    private string ResolveEvidencePath(string systemId, string relative, out string evidenceRoot)
    {
        string localRoot = LocalEvidenceRoot(systemId), localPath = null, normalizedRelative = relative.Replace('\\', '/');Dictionary<string, object> staged;var records = ReadLocalEvidenceMap(systemId);
        if (records.TryGetValue(normalizedRelative, out staged) && Convert.ToBoolean(staged["pending"], CultureInfo.InvariantCulture))
        {
            localPath = SafeRelativePath(localRoot, Convert.ToString(staged["localPath"], CultureInfo.InvariantCulture));
            if (File.Exists(localPath)) { evidenceRoot = localRoot;return localPath; }
            if (Convert.ToBoolean(staged["pending"], CultureInfo.InvariantCulture)) throw new FileNotFoundException("The pending local evidence file no longer exists.");
        }
        try { localPath = SafeRelativePath(localRoot, relative); }
        catch (PathTooLongException) { }
        if (!String.IsNullOrEmpty(localPath) && (File.Exists(localPath) || Directory.Exists(localPath))) { evidenceRoot = localRoot;return localPath; }
        foreach (Dictionary<string, object> record in records.Values)
        {
            if (!record.ContainsKey("aliases") || !ObjectArray(record["aliases"]).Any(value => String.Equals(Convert.ToString(value, CultureInfo.InvariantCulture), normalizedRelative, StringComparison.OrdinalIgnoreCase))) continue;
            localPath = SafeRelativePath(localRoot, Convert.ToString(record["localPath"], CultureInfo.InvariantCulture));
            if (File.Exists(localPath)) { evidenceRoot = localRoot;return localPath; }
        }
        string sharedRoot = Root(systemId);evidenceRoot = sharedRoot;return SafeRelativePath(sharedRoot, relative);
    }

    private static bool IsArchiveEvidencePath(string relative)
    {
        string[] parts = (relative ?? "").Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
        for (int index = 0; index < parts.Length - 1; index++) if (IsPermanentSaarArchiveDirectory(parts[index]) || String.Equals(parts[index], "Archive", StringComparison.OrdinalIgnoreCase) || parts[index].EndsWith(" Archive", StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    private static string SafeSelectedPath(string root, string selected)
    {
        if (String.IsNullOrWhiteSpace(selected) || selected.StartsWith(@"\\?\", StringComparison.Ordinal) || selected.StartsWith(@"\\.\", StringComparison.Ordinal)) throw new InvalidDataException("The selected Unarchive path is invalid.");
        string full = Path.GetFullPath(selected), fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (String.Equals(full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), fullRoot, StringComparison.OrdinalIgnoreCase)) { EnsureReparseSafePath(fullRoot, fullRoot);return fullRoot; }
        Relative(root, full);
        EnsureReparseSafePath(fullRoot, full);
        return full;
    }

    private static string Relative(string root, string path)
    {
        string prefix = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, full = Path.GetFullPath(path);
        if (!full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new UnauthorizedAccessException("A scanned file is outside the mapped folder.");
        return full.Substring(prefix.Length);
    }

    private static bool IsManagedStorageDirectory(string name)
    {
        string value = (name ?? "").Trim();
        return String.Equals(value, SystemDirectoryName, StringComparison.OrdinalIgnoreCase) || String.Equals(value, TemplateDirectoryName, StringComparison.OrdinalIgnoreCase) || String.Equals(value, ErrorReportsDirectoryName, StringComparison.OrdinalIgnoreCase) || String.Equals(value, "Audit Logs", StringComparison.OrdinalIgnoreCase) || String.Equals(value, "backup", StringComparison.OrdinalIgnoreCase) || String.Equals(value, "Archive Review", StringComparison.OrdinalIgnoreCase) || String.Equals(value, "Rework", StringComparison.OrdinalIgnoreCase) || String.Equals(value, "Reports", StringComparison.OrdinalIgnoreCase) || String.Equals(value, "Sync Journals", StringComparison.OrdinalIgnoreCase) || String.Equals(value, "Storage Transactions", StringComparison.OrdinalIgnoreCase) || value.EndsWith(" Rework", StringComparison.OrdinalIgnoreCase) || value.EndsWith(" Archive", StringComparison.OrdinalIgnoreCase);
    }

    // A built-in type folder is recognized by its distinctive ending, as before. A custom type's name can be short, so its
    // folder counts only as the exact "<ORG> <type>" inside that organization (or the bare type name): otherwise a custom
    // type named Team would make an organization folder named Red Team look like a type folder, and scans would skip it.
    internal static bool IsArtifactStorageDirectory(string name, string parentName)
    {
        string value = (name ?? "").Trim(), parent = SafePart((parentName ?? "").Trim(), 80);
        return ArtifactDirectoryNames.Any(item => String.Equals(value, item, StringComparison.OrdinalIgnoreCase) || value.EndsWith(" " + item, StringComparison.OrdinalIgnoreCase))
            || AllArtifactDirectoryNames().Except(ArtifactDirectoryNames).Any(item => String.Equals(value, item, StringComparison.OrdinalIgnoreCase) || parent.Length > 0 && String.Equals(value, parent + " " + item, StringComparison.OrdinalIgnoreCase));
    }
    private static bool IsArtifactStorageDirectory(string directory) { return IsArtifactStorageDirectory(Path.GetFileName(directory), Path.GetFileName(Path.GetDirectoryName(directory) ?? "")); }

    private static bool IsIncomingStorageDirectory(string name)
    {
        string value = (name ?? "").Trim();
        return String.Equals(value, "Incoming", StringComparison.OrdinalIgnoreCase) || value.EndsWith(" Incoming", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsPermanentSaarArchiveDirectory(string name)
    {
        string value = (name ?? "").Trim();
        return String.Equals(value, "SAAR Archive", StringComparison.OrdinalIgnoreCase) || value.EndsWith(" SAAR Archive", StringComparison.OrdinalIgnoreCase);
    }

    private static bool LooksLikeSaarFilename(string filename)
    {
        string value = Path.GetFileName(filename ?? "");
        return value.IndexOf("SAAR", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static bool ContainsManagedStorageDirectory(string relative)
    {
        string[] parts = relative.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
        for (int index = 0; index < parts.Length - 1; index++) if (IsManagedStorageDirectory(parts[index])) return true;
        return false;
    }

    // Rework is now a REWORK_ filename marker inside the organization folder; see PortableReworkMarker.cs.
    private static bool IsOrganizationReworkEvidencePath(string relative) { return IsReworkMarkedEvidencePath(relative); }

    private static bool IsOrganizationIncomingEvidencePath(string relative)
    {
        string[] parts = relative.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
        bool foundIncoming = false;
        for (int index = 0; index < parts.Length - 1; index++)
        {
            if (IsIncomingStorageDirectory(parts[index])) { foundIncoming = true;continue; }
            if (IsManagedStorageDirectory(parts[index])) return false;
        }
        return foundIncoming;
    }

    private static bool IsOrganizationIntakeEvidencePath(string relative) { string[] parts = relative.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);return parts.Length == 3 && String.Equals(parts[0], "Organizations", StringComparison.OrdinalIgnoreCase) && !ReservedOrganizationName(parts[1]); }

    private static string ComparableStorageName(string value)
    {
        var result = new StringBuilder();
        foreach (char character in value ?? "") if (Char.IsLetterOrDigit(character)) result.Append(Char.ToUpperInvariant(character));
        return result.ToString();
    }

    private static bool ReservedOrganizationName(string value)
    {
        string comparable = ComparableStorageName(value), upper = (value ?? "").Trim().ToUpperInvariant();
        string[] reserved = { "ORGANIZATIONS", "USEREVIDENCE", "ACTIVE", "ACTIVEEVIDENCE", "EVIDENCE", "GENERAL", "GENERALUSERS", "PRIVILEGED", "PRIVILEGEDUSERS", "USERS", "USERRECORDS", "USERACCOUNTS", "SAAR", "DODCYBERCERT", "USERAGREEMENT", "8140CERTIFICATIONMEMO", "PRIVILEGEDUSERTRAINING", "DTATRAINING", "INCOMING", "SYSTEM", "ERRORREPORTS", "AUDITLOGS", "BACKUP", "ARCHIVEREVIEW", "REPORTS", "SYNCJOURNALS", "STORAGETRANSACTIONS" };
        return reserved.Contains(comparable, StringComparer.OrdinalIgnoreCase) || Regex.IsMatch(value ?? "", @"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant) || upper.EndsWith(" REWORK", StringComparison.OrdinalIgnoreCase) || upper.EndsWith(" ARCHIVE", StringComparison.OrdinalIgnoreCase) || upper.EndsWith(" INCOMING", StringComparison.OrdinalIgnoreCase);
    }

    private static string ValidOrganizationName(string value)
    {
        string raw = (value ?? "").Trim(), safe = SafePart(raw, 80);
        if (String.IsNullOrWhiteSpace(raw) || raw.Length > 80 || !String.Equals(raw, safe, StringComparison.Ordinal) || ReservedOrganizationName(raw)) throw new InvalidDataException("The organization name is invalid or reserved for application storage.");
        return raw;
    }

    public string RestoreActiveEvidence(string systemId, byte[] requestBytes)
    {
        lock (RootLock(systemId))
        {
            string root = Root(systemId);RecoverTransactions(root);
            if (requestBytes == null || requestBytes.LongLength == 0 || requestBytes.LongLength > 20L * 1024 * 1024) throw new InvalidDataException("The active-evidence recovery request is empty or too large.");
            Dictionary<string, object> request = ObjectDictionary(json.DeserializeObject(new UTF8Encoding(false, true).GetString(requestBytes)));
            object rawItems;if (!request.TryGetValue("items", out rawItems)) throw new InvalidDataException("The active-evidence recovery request is missing its item list.");
            object[] items = ObjectArray(rawItems);if (items.Length > 100000) throw new InvalidDataException("The active-evidence recovery request exceeds the item limit.");
            var restored = new List<Dictionary<string, object>>();var errors = new List<Dictionary<string, object>>();
            var archivesByOrganization = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
            foreach (object raw in items)
            {
                string userId = "", filename = "";
                try
                {
                    Dictionary<string, object> item = ObjectDictionary(raw);userId = CleanLine(Convert.ToString(item["userId"], CultureInfo.InvariantCulture), 200);string organization = ValidOrganizationName(Convert.ToString(item["organization"], CultureInfo.InvariantCulture)), kind = CleanLine(Convert.ToString(item["kind"], CultureInfo.InvariantCulture), 100), folder = ArtifactStorageFolder(kind);filename = CleanLine(Convert.ToString(item["filename"], CultureInfo.InvariantCulture), 180);string expectedHash = item.ContainsKey("sha256") ? CleanLine(Convert.ToString(item["sha256"], CultureInfo.InvariantCulture), 64).ToLowerInvariant() : "", recordedPath = item.ContainsKey("path") ? CleanLine(Convert.ToString(item["path"], CultureInfo.InvariantCulture), 32767) : "";
                    if (String.IsNullOrWhiteSpace(userId) || String.IsNullOrWhiteSpace(filename) || !String.Equals(filename, SafePart(Path.GetFileName(filename), 180), StringComparison.Ordinal) || (!filename.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) && !filename.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))) throw new InvalidDataException("The associated evidence identity, filename, or extension is invalid.");
                    if (!String.IsNullOrWhiteSpace(expectedHash) && !IsSha256(expectedHash)) throw new InvalidDataException("The associated evidence SHA-256 value is invalid.");
                    if (!String.IsNullOrWhiteSpace(recordedPath))
                    {
                        string recorded = SafeRelativePath(root, recordedPath), normalizedRecorded = Relative(root, recorded);
                        if (File.Exists(recorded) && !ContainsManagedStorageDirectory(normalizedRecorded)) continue;
                    }
                    List<string> archivedFiles;
                    if (!archivesByOrganization.TryGetValue(organization, out archivedFiles)) { archivedFiles = EnumerateOrganizationArchiveFiles(root, organization);archivesByOrganization[organization] = archivedFiles; }
                    List<string> nameMatches = archivedFiles.Where(path => ArchivedNameMatches(filename, Path.GetFileName(path), !String.IsNullOrWhiteSpace(expectedHash))).ToList(), verified = new List<string>();
                    foreach (string path in nameMatches)
                    {
                        if (String.IsNullOrWhiteSpace(expectedHash)) verified.Add(path);
                        else { try { if (String.Equals(expectedHash, Sha256Bytes(File.ReadAllBytes(path)), StringComparison.OrdinalIgnoreCase)) verified.Add(path); } catch (Exception hashError) { errors.Add(ActiveRecoveryError(userId, filename, "An Archive candidate could not be hashed: " + CleanLine(hashError.Message, 220))); } }
                    }
                    if (verified.Count == 0) continue;
                    if (verified.Count > 1) throw new InvalidDataException("More than one archived file matches this active evidence association. Resolve the duplicate in Clean Up before recovery.");
                    string source = verified[0], organizationRoot = OrganizationScopeRoot(root, organization), destinationDirectory = Path.Combine(organizationRoot, OrganizationArtifactStorageFolder(folder, organization)), destination = Path.Combine(destinationDirectory, filename);Directory.CreateDirectory(destinationDirectory);
                    string sourceHash = Sha256Bytes(File.ReadAllBytes(source));
                    if (File.Exists(destination))
                    {
                        if (!String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The active document-type folder already contains a different file with this associated filename.");
                        restored.Add(ActiveRecoveryResult(userId, kind, filename, Relative(root, source), Relative(root, destination), true));continue;
                    }
                    string transaction = BeginTransaction(root, "restore-active", source, destination, sourceHash, "");File.Move(source, destination);FailAfter("restore-active-move");
                    try { if (!String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The restored active evidence failed its SHA-256 integrity check."); }
                    catch { if (!File.Exists(source) && File.Exists(destination)) File.Move(destination, source);throw; }
                    CompleteTransaction(transaction);string sourceRelative = Relative(root, source).Replace(Path.DirectorySeparatorChar, '/'), destinationRelative = Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/');restored.Add(ActiveRecoveryResult(userId, kind, filename, sourceRelative, destinationRelative, false));
                }
                catch (Exception error) { errors.Add(ActiveRecoveryError(userId, filename, CleanLine(error.Message, 300))); }
            }
            return json.Serialize(new Dictionary<string, object> { { "restored", restored.ToArray() }, { "errors", errors.ToArray() }, { "checked", items.Length } });
        }
    }

    private static Dictionary<string, object> ActiveRecoveryResult(string userId, string kind, string filename, string source, string path, bool alreadyActive) { return new Dictionary<string, object> { { "userId", userId }, { "kind", kind }, { "filename", filename }, { "source", (source ?? "").Replace(Path.DirectorySeparatorChar, '/') }, { "path", (path ?? "").Replace(Path.DirectorySeparatorChar, '/') }, { "alreadyActive", alreadyActive } }; }
    private static Dictionary<string, object> ActiveRecoveryError(string userId, string filename, string message) { return new Dictionary<string, object> { { "userId", userId ?? "" }, { "filename", filename ?? "" }, { "message", message ?? "Active evidence recovery failed." } }; }
    private static string ArtifactStorageFolder(string kind)
    {
        string normalized = (kind ?? "").Trim().ToUpperInvariant();
        if (normalized == "SAAR") return "SAAR";if (normalized == "DOD CYBER CERT") return "DoD Cyber Cert";if (normalized == "USER AGREEMENT" || normalized == "GEN USER AGREEMENT" || normalized == "GEN AND PRIV AGREEMENT") return "User Agreement";if (normalized == "8140 CERT MEMO" || normalized == "8140 CERTIFICATION MEMO") return "8140 Certification Memo";if (normalized == "PRIVILEGED USER TRAINING CERT" || normalized == "PRIVILEGED USER TRAINING") return "Privileged User Training";if (normalized == "DTA TRAINING" || normalized == "DTA TRAINING CERT") return "DTA Training";
        string custom = KnownCustomTypeName(kind);if (custom != null) return custom;
        throw new InvalidDataException("The associated evidence document type is invalid.");
    }
    private static string OrganizationArtifactStorageFolder(string folder, string organization)
    {
        string canonical = AllArtifactDirectoryNames().FirstOrDefault(item => String.Equals(item, folder, StringComparison.OrdinalIgnoreCase));
        if (canonical == null) throw new InvalidDataException("The evidence document-type folder is invalid.");
        return SafePart(ValidOrganizationName(organization), 80) + " " + canonical;
    }
    private static void EnsureOrganizationDocumentFolders(string root, bool includeIncoming = false)
    {
        string organizations = Path.Combine(root, "Organizations");if (!Directory.Exists(organizations)) return;
        foreach (string directory in EnumerateScanDirectories(root, organizations))
        {
            string organization = Path.GetFileName(directory);if (ReservedOrganizationName(organization)) continue;
            EnsureOrganizationDocumentFolders(directory, organization, includeIncoming);
        }
    }
    private static void EnsureOrganizationDocumentFolders(string directory, string organization, bool includeIncoming = false)
    {
        if (includeIncoming) Directory.CreateDirectory(Path.Combine(directory, SafePart(ValidOrganizationName(organization), 80) + " Incoming"));
        foreach (string folder in ArtifactDirectoryNames) Directory.CreateDirectory(Path.Combine(directory, OrganizationArtifactStorageFolder(folder, organization)));
    }
    private static List<string> EnumerateOrganizationArchiveFiles(string root, string organization)
    {
        string organizationRoot = OrganizationScopeRoot(root, organization);var result = new List<string>();var pending = new Stack<Tuple<string, int>>();
        foreach (string directory in EnumerateScanDirectories(root, organizationRoot)) if (Path.GetFileName(directory).EndsWith(" Archive", StringComparison.OrdinalIgnoreCase)) pending.Push(Tuple.Create(directory, 0));
        while (pending.Count > 0)
        {
            Tuple<string, int> current = pending.Pop();if (current.Item2 > 25) throw new InvalidDataException("An organization Archive exceeds the folder nesting limit.");
            foreach (string file in EnumerateScanFiles(root, current.Item1)) { if (result.Count >= 100000) throw new InvalidDataException("An organization Archive exceeds the file recovery limit.");if (file.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) || file.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) result.Add(file); }
            foreach (string directory in EnumerateScanDirectories(root, current.Item1)) if (!IsScanReparsePoint(root, directory)) pending.Push(Tuple.Create(directory, current.Item2 + 1));
        }
        return result;
    }
    private static bool ArchivedNameMatches(string expected, string actual, bool allowCollisionSuffix)
    {
        if (String.Equals(expected, actual, StringComparison.OrdinalIgnoreCase)) return true;if (!allowCollisionSuffix) return false;
        string extension = expected.EndsWith(".pdf.zip", StringComparison.OrdinalIgnoreCase) ? expected.Substring(expected.Length - 8) : Path.GetExtension(expected), stem = expected.Substring(0, expected.Length - extension.Length);if (!actual.EndsWith(extension, StringComparison.OrdinalIgnoreCase)) return false;
        string actualStem = actual.Substring(0, actual.Length - extension.Length);if (!actualStem.StartsWith(stem + "_", StringComparison.OrdinalIgnoreCase)) return false;int suffix;return Int32.TryParse(actualStem.Substring(stem.Length + 1), NumberStyles.None, CultureInfo.InvariantCulture, out suffix) && suffix > 0;
    }

    private static string OrganizationScopeRoot(string root, string organization)
    {
        if (String.IsNullOrWhiteSpace(organization)) return root;
        string organizations = Path.Combine(root, "Organizations"), scoped = Path.Combine(organizations, ValidOrganizationName(organization));
        if (!Directory.Exists(scoped)) throw new DirectoryNotFoundException("The selected organization folder no longer exists beneath Organizations.");
        if (IsScanReparsePoint(root, organizations) || IsScanReparsePoint(root, scoped)) throw new UnauthorizedAccessException("The selected organization scope redirects outside the mapped folder.");
        return scoped;
    }

    private static bool PathInOrganizationScope(string relative, string organization)
    {
        if (String.IsNullOrWhiteSpace(organization)) return true;
        string normalized = (relative ?? "").Replace(Path.DirectorySeparatorChar, '/').Replace(Path.AltDirectorySeparatorChar, '/'), prefix = "Organizations/" + organization.Trim() + "/";
        return normalized.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static Tuple<string, string> OrganizationStorageLocation(string root, string source)
    {
        string relative = Relative(root, source);
        string[] parts = relative.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
        string rootOrganization = new DirectoryInfo(root).Name;
        if (parts.Length <= 1) return Tuple.Create(root, rootOrganization);
        int directoryCount = parts.Length - 1;
        for (int index = 0; index < directoryCount - 1; index++)
        {
            if (!String.Equals(parts[index], "User Evidence", StringComparison.OrdinalIgnoreCase) && !String.Equals(parts[index], "Organizations", StringComparison.OrdinalIgnoreCase)) continue;
            string organization = parts[index + 1], directory = root;
            if (ReservedOrganizationName(organization)) continue;
            for (int part = 0; part <= index + 1; part++) directory = Path.Combine(directory, parts[part]);
            return Tuple.Create(directory, organization);
        }
        string filenameIdentity = ComparableStorageName(Path.GetFileNameWithoutExtension(parts[parts.Length - 1])), topLevel = ComparableStorageName(parts[0]);
        if (ReservedOrganizationName(parts[0])) return Tuple.Create(root, rootOrganization);
        if (!String.IsNullOrEmpty(topLevel) && filenameIdentity.StartsWith(topLevel, StringComparison.OrdinalIgnoreCase)) return Tuple.Create(root, rootOrganization);
        return Tuple.Create(Path.Combine(root, parts[0]), parts[0]);
    }
}
