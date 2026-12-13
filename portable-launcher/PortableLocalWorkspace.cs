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


// The protected local workspace: its database, ACLs, publication staging, evidence map, and support-directory migration.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    private Dictionary<string, object> ReadLocalWorkspaceDatabase(string workspaceRoot)
    {
        string path = LocalWorkspaceManifestPath(workspaceRoot), checksumPath = path + ".sha256";
        if (!File.Exists(path) || !File.Exists(checksumPath)) throw new FileNotFoundException("The local working database is missing or incomplete.");
        byte[] bytes = File.ReadAllBytes(path);if (bytes.LongLength <= 0 || bytes.LongLength > ManifestLimit * 2) throw new InvalidDataException("The protected local working database is empty or exceeds the safety limit.");
        string expected = ReadText(checksumPath, 1024).Trim(), actual = Sha256Bytes(bytes);
        if (!IsSha256(expected) || !String.Equals(expected, actual, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The local working database failed its SHA-256 integrity check.");
        // The bytes decrypted are the bytes just hashed, so the file is read only once.
        string text = ReadProtectedLocalJsonBytes(bytes, "workspace-database", ManifestLimit);
        return ValidateDatabase(text);
    }

    private string WriteLocalWorkspaceDatabase(string workspaceRoot, Dictionary<string, object> database, string baseSharedSha256, bool dirty)
    {
        ValidateDatabaseObject(database);string now = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);database["updated"] = now;
        string clear = json.Serialize(database);if (Encoding.UTF8.GetByteCount(clear) > ManifestLimit) throw new InvalidDataException("The local working database exceeds the 50 MB safety limit.");
        LocalWorkspaceState previous = ReadLocalWorkspaceState(workspaceRoot);
        LocalWorkspaceState writing = previous ?? new LocalWorkspaceState { BaseSharedSha256 = baseSharedSha256.ToLowerInvariant(), PendingEvidenceCount = -1, PulledAtUtc = now, SavedAtUtc = "" };
        writing.DatabaseStateHash = "";writing.Dirty = true;WriteLocalWorkspaceState(workspaceRoot, writing);
        string path = LocalWorkspaceManifestPath(workspaceRoot);string hash = Sha256Bytes(WriteProtectedLocalJson(path, "workspace-database", clear));AtomicWrite(path + ".sha256", Encoding.ASCII.GetBytes(hash + Environment.NewLine));FailAfter("local-workspace-database-before-state");
        WriteLocalWorkspaceState(workspaceRoot, new LocalWorkspaceState { BaseSharedSha256 = baseSharedSha256.ToLowerInvariant(), DatabaseStateHash = StateHash(database), PendingEvidenceCount = previous == null ? -1 : previous.PendingEvidenceCount, Dirty = dirty, PulledAtUtc = previous == null || String.IsNullOrWhiteSpace(previous.PulledAtUtc) ? now : previous.PulledAtUtc, SavedAtUtc = now });
        EnsureLocalWorkspaceOrganizationFolders(workspaceRoot, database);
        return now;
    }

    private static byte[] LocalWorkspaceEntropy(string purpose) { return Encoding.UTF8.GetBytes("AUDIT protected local workspace v1\n" + purpose); }

    // Returns the envelope bytes written; AtomicWrite has already read them back and checked their hash.
    private byte[] WriteProtectedLocalJson(string path, string purpose, string clearJson)
    {
        byte[] clear = Encoding.UTF8.GetBytes(clearJson), protectedBytes = ProtectedData.Protect(clear, LocalWorkspaceEntropy(purpose), DataProtectionScope.CurrentUser);
        var envelope = new Dictionary<string, object> { { "version", LocalWorkspaceProtectionVersion }, { "protection", "DPAPI-CurrentUser" }, { "purpose", purpose }, { "payload", Convert.ToBase64String(protectedBytes) } };
        byte[] envelopeBytes = Encoding.UTF8.GetBytes(json.Serialize(envelope));
        AtomicWrite(path, envelopeBytes);
        return envelopeBytes;
    }

    private static long ProtectedLocalEnvelopeLimit(long clearLimit) { return Math.Min(Int32.MaxValue, checked((int)Math.Min(clearLimit * 2L, 100L * 1024 * 1024))); }

    private string ReadProtectedLocalJson(string path, string purpose, long clearLimit)
    {
        return DecodeProtectedLocalJson(ReadText(path, ProtectedLocalEnvelopeLimit(clearLimit)), purpose, clearLimit);
    }

    // Decodes envelope bytes the caller already read and hashed, so the bytes checked are the bytes decrypted.
    private string ReadProtectedLocalJsonBytes(byte[] envelopeBytes, string purpose, long clearLimit)
    {
        if (envelopeBytes.LongLength > ProtectedLocalEnvelopeLimit(clearLimit)) throw new InvalidDataException("The requested file exceeds its size limit.");
        using (var reader = new StreamReader(new MemoryStream(envelopeBytes, false), Encoding.UTF8, true)) return DecodeProtectedLocalJson(reader.ReadToEnd(), purpose, clearLimit);
    }

    private string DecodeProtectedLocalJson(string envelopeText, string purpose, long clearLimit)
    {
        Dictionary<string, object> envelope;
        try { envelope = ObjectDictionary(json.DeserializeObject(envelopeText)); }
        catch (Exception) { throw new InvalidDataException("A protected local workspace record has an invalid envelope."); }
        if (!envelope.ContainsKey("version") || Convert.ToInt32(envelope["version"], CultureInfo.InvariantCulture) != LocalWorkspaceProtectionVersion || !String.Equals(Convert.ToString(envelope["protection"], CultureInfo.InvariantCulture), "DPAPI-CurrentUser", StringComparison.Ordinal) || !String.Equals(Convert.ToString(envelope["purpose"], CultureInfo.InvariantCulture), purpose, StringComparison.Ordinal)) throw new InvalidDataException("A protected local workspace record uses an invalid protection context.");
        byte[] protectedBytes, clear;
        try { protectedBytes = Convert.FromBase64String(Convert.ToString(envelope["payload"], CultureInfo.InvariantCulture));clear = ProtectedData.Unprotect(protectedBytes, LocalWorkspaceEntropy(purpose), DataProtectionScope.CurrentUser); }
        catch (Exception error) { throw new InvalidDataException("The protected local workspace record could not be decrypted for the current Windows user. " + CleanLine(error.Message, 200)); }
        if (clear.LongLength <= 0 || clear.LongLength > clearLimit) throw new InvalidDataException("The protected local workspace record is empty or exceeds its safety limit.");
        try { return new UTF8Encoding(false, true).GetString(clear).TrimStart('\uFEFF'); }
        catch (DecoderFallbackException) { throw new InvalidDataException("The protected local workspace record is not valid UTF-8 JSON."); }
    }

    private static void HardenLocalWorkspaceAcl(string workspace)
    {
        SecurityIdentifier current = WindowsIdentity.GetCurrent().User;if (current == null) throw new UnauthorizedAccessException("The active Windows identity has no security identifier for local workspace protection.");
        var security = new DirectorySecurity();security.SetAccessRuleProtection(true, false);
        const InheritanceFlags inheritance = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        security.AddAccessRule(new FileSystemAccessRule(current, FileSystemRights.FullControl, inheritance, PropagationFlags.None, AccessControlType.Allow));
        security.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl, inheritance, PropagationFlags.None, AccessControlType.Allow));
        Directory.SetAccessControl(workspace, security);
    }

    private static HashSet<string> EnsureLocalWorkspaceOrganizationFolders(string workspaceRoot, Dictionary<string, object> database)
    {
        var organizations = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (object value in ObjectArray(database["users"])) { Dictionary<string, object> user = ObjectDictionary(value);string organization = user.ContainsKey("organization") ? Convert.ToString(user["organization"], CultureInfo.InvariantCulture) : "";if (!String.IsNullOrWhiteSpace(organization)) organizations.Add(ValidOrganizationName(organization)); }
        CreateOrganizationFolders(workspaceRoot, organizations);
        return organizations;
    }

    private static void CreateOrganizationFolders(string workspaceRoot, IEnumerable<string> organizations)
    {
        string organizationsRoot = Path.Combine(workspaceRoot, "Organizations");Directory.CreateDirectory(organizationsRoot);
        foreach (string organization in organizations)
        {
            string directory = Path.Combine(organizationsRoot, organization);Directory.CreateDirectory(directory);
            Directory.CreateDirectory(Path.Combine(directory, SafePart(organization, 80) + " Complete"));
        }
    }

    private Dictionary<string, string> PrepareLocalPublicationEvidence(string systemId, Dictionary<string, object> database, PublicationHashCache hashCache, List<string> warnings, HashSet<string> isolatedEvidenceFilenames, out int compressed)
    {
        compressed = 0;var renamed = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        lock (RootLock(systemId))
        {
            string root = LocalWorkspaceRoot(systemId);var records = ReadLocalEvidenceMap(systemId);ReconcileMissingPendingLocalEvidence(systemId, database, records, root, hashCache, warnings, isolatedEvidenceFilenames);bool recordsChanged = false;
            foreach (object userValue in ObjectArray(database["users"]))
            {
                Dictionary<string, object> user = ObjectDictionary(userValue);string organization = ValidOrganizationName(Convert.ToString(user["organization"], CultureInfo.InvariantCulture));
                foreach (object artifactValue in ObjectArray(user["artifacts"]))
                {
                    Dictionary<string, object> artifact = ObjectDictionary(artifactValue);string filename = Convert.ToString(artifact["filename"], CultureInfo.InvariantCulture);bool recordedPdf = filename.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase), recordedZip = filename.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
                    if (!recordedPdf && !recordedZip) continue;
                    string previous = artifact.ContainsKey("path") ? Convert.ToString(artifact["path"], CultureInfo.InvariantCulture).Replace('\\', '/') : "", canonical = previous, expected = artifact.ContainsKey("sha256") ? Convert.ToString(artifact["sha256"], CultureInfo.InvariantCulture) : "";
                    if (String.IsNullOrWhiteSpace(canonical) || IsOrganizationIncomingEvidencePath(canonical) || IsOrganizationReworkEvidencePath(canonical) || canonical.Split('/').Any(IsCompleteStorageDirectory) || !canonical.StartsWith("Organizations/", StringComparison.OrdinalIgnoreCase)) canonical = Path.Combine("Organizations", organization, OrganizationArtifactStorageFolder(ArtifactStorageFolder(Convert.ToString(artifact["kind"], CultureInfo.InvariantCulture)), organization), filename).Replace(Path.DirectorySeparatorChar, '/');
                    string zipCanonical = canonical.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) ? canonical : canonical + ".zip", lookup = String.IsNullOrWhiteSpace(previous) ? canonical : previous, source = FindLocalPublicationSource(root, organization, filename, expected);Dictionary<string, object> mapped;
                    // Prefer a newly staged Incoming copy over an older Published Evidence
                    // receipt. This lets an idempotent Session Commit verify and drain a
                    // duplicate that was added after the original evidence was published.
                    if (String.IsNullOrWhiteSpace(source) && records.TryGetValue(zipCanonical, out mapped)) { string candidate = SafeRelativePath(root, Convert.ToString(mapped["localPath"], CultureInfo.InvariantCulture));if (Convert.ToBoolean(mapped["pending"], CultureInfo.InvariantCulture) || !IsFinalCompleteLocalEvidencePath(root, candidate)) source = candidate; }
                    else if (String.IsNullOrWhiteSpace(source) && records.TryGetValue(lookup, out mapped)) { string candidate = SafeRelativePath(root, Convert.ToString(mapped["localPath"], CultureInfo.InvariantCulture));if (Convert.ToBoolean(mapped["pending"], CultureInfo.InvariantCulture) || !IsFinalCompleteLocalEvidencePath(root, candidate)) source = candidate; }
                    else if (String.IsNullOrWhiteSpace(source)) source = SafeRelativePath(root, lookup);
                    if (String.IsNullOrWhiteSpace(source) || !File.Exists(source)) continue;
                    string sourceExpectedHash = source.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) && recordedZip ? hashCache.Container(source) : source.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) ? hashCache.Pdf(source) : hashCache.Container(source);bool expectedMatches = !IsSha256(expected) || String.Equals(expected, sourceExpectedHash, StringComparison.OrdinalIgnoreCase);
                    if (!expectedMatches && recordedZip && source.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
                    {
                        Dictionary<string, object> receipt;string incomingPdfHash = hashCache.Pdf(source);
                        expectedMatches = records.TryGetValue(zipCanonical, out receipt) && !Convert.ToBoolean(receipt["pending"], CultureInfo.InvariantCulture) && receipt.ContainsKey("pdfSha256") && String.Equals(incomingPdfHash, Convert.ToString(receipt["pdfSha256"], CultureInfo.InvariantCulture), StringComparison.OrdinalIgnoreCase);
                    }
                    if (!expectedMatches) throw new InvalidDataException("A recorded local evidence file changed before publication: " + filename);
                    string zip = source;bool compressedSource = source.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase);
                    if (compressedSource) { zip = CompressEvidenceFile(systemId, root, source, true);compressed++; }
                    string validationError;if (!TryValidateEvidenceFile(zip, out validationError)) throw new InvalidDataException("The prepared publication ZIP failed validation: " + validationError);
                    string zipFilename = Path.GetFileName(zipCanonical);hashCache.Invalidate(zip);string zipHash = hashCache.Container(zip);RegisterLocalEvidenceInMap(records, root, zip, zipCanonical, lookup, zipHash);recordsChanged = true;if (compressedSource) { WriteLocalEvidenceMap(systemId, records);recordsChanged = false; }artifact["filename"] = zipFilename;artifact["path"] = zipCanonical;artifact["sha256"] = zipHash;renamed[filename] = zipFilename;
                }
            }
            if (recordsChanged) WriteLocalEvidenceMap(systemId, records);
        }
        lock (RootLock(systemId))
        {
            string root = LocalWorkspaceRoot(systemId);var records = ReadLocalEvidenceMap(systemId);bool recordsChanged = false;
            foreach (Dictionary<string, object> item in records.Values.Where(item => Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture)).ToArray())
            {
                string destination = Convert.ToString(item["destination"], CultureInfo.InvariantCulture);
                if (!destination.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) || !ContainsManagedStorageDirectory(destination)) continue;
                string source = SafeRelativePath(root, Convert.ToString(item["localPath"], CultureInfo.InvariantCulture)), expected = Convert.ToString(item["sha256"], CultureInfo.InvariantCulture);
                string actual = File.Exists(source) ? hashCache.Container(source) : File.Exists(source + ".zip") ? hashCache.Pdf(source + ".zip") : "";
                if (!String.Equals(actual, expected, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A retained local PDF changed before publication: " + Path.GetFileName(source));
                bool alreadyCompleted;string zip = CompressEvidenceFile(systemId, root, source, true, out alreadyCompleted);hashCache.Invalidate(zip);if (!alreadyCompleted) compressed++;
                RegisterLocalEvidenceInMap(records, root, zip, destination + ".zip", destination, hashCache.Container(zip));recordsChanged = true;WriteLocalEvidenceMap(systemId, records);recordsChanged = false;renamed[Path.GetFileName(destination)] = Path.GetFileName(destination) + ".zip";
            }
            if (recordsChanged) WriteLocalEvidenceMap(systemId, records);
        }
        return renamed;
    }

    private string FindLocalPublicationSource(string workspaceRoot, string organization, string filename, string expectedHash)
    {
        string organizationRoot = Path.Combine(workspaceRoot, "Organizations", organization), incoming = Path.Combine(organizationRoot, SafePart(organization, 80) + " Incoming", filename), loose = Path.Combine(organizationRoot, filename);
        var candidates = new List<string>();
        foreach (string candidate in new[] { loose, incoming }) if (File.Exists(candidate) && !candidates.Contains(candidate, StringComparer.OrdinalIgnoreCase)) candidates.Add(candidate);
        if (Directory.Exists(organizationRoot))
        {
            foreach (string directory in Directory.EnumerateDirectories(organizationRoot, "*", SearchOption.TopDirectoryOnly))
            {
                string name = Path.GetFileName(directory);if (IsReworkStorageDirectory(name) || IsCompleteStorageDirectory(name)) continue;
                string candidate = Path.Combine(directory, filename);if (File.Exists(candidate) && !candidates.Contains(candidate, StringComparer.OrdinalIgnoreCase)) candidates.Add(candidate);
            }
        }
        if (candidates.Count == 1) return candidates[0];
        if (IsSha256(expectedHash))
        {
            string[] verified = candidates.Where(candidate => String.Equals(expectedHash, candidate.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) ? EvidencePdfSha256(candidate) : TryFileHash(candidate), StringComparison.OrdinalIgnoreCase)).ToArray();
            if (verified.Length == 1) return verified[0];
        }
        return null;
    }

    private static string PublicationCsvFilenames(string csv, Dictionary<string, string> renamed, HashSet<string> isolatedEvidenceFilenames = null)
    {
        if (renamed.Count == 0 && (isolatedEvidenceFilenames == null || isolatedEvidenceFilenames.Count == 0)) return csv;
        var output = new StringBuilder(csv.Length);var cells = new List<string>();int start = 0;bool quoted = false;
        for (int index = 0; index <= csv.Length; index++)
        {
            if (index < csv.Length && csv[index] == '"') { if (quoted && index + 1 < csv.Length && csv[index + 1] == '"') { index++;continue; }quoted = !quoted; }
            if (index < csv.Length && (quoted || csv[index] != ',' && csv[index] != '\r' && csv[index] != '\n')) continue;
            cells.Add(csv.Substring(start, index - start));
            if (index < csv.Length && csv[index] == ',') { start = index + 1;continue; }
            if (cells.Count > 12)
            {
                string organization = CsvCellValue(cells[3]), filename = CsvCellValue(cells[12]), replacement;
                if (isolatedEvidenceFilenames != null && isolatedEvidenceFilenames.Contains(organization + "\0" + filename)) { cells[11] = CsvCell("Missing");cells[12] = CsvCell(""); }
                else if (renamed.TryGetValue(filename, out replacement)) cells[12] = CsvCell(replacement);
            }
            output.Append(String.Join(",", cells));cells.Clear();
            if (index < csv.Length)
            {
                if (csv[index] == '\r' && index + 1 < csv.Length && csv[index + 1] == '\n') { output.Append("\r\n");index++; }
                else output.Append(csv[index]);
            }
            start = index + 1;
        }
        return output.ToString();
    }

    private static string CsvCellValue(string cell)
    {
        return cell.Length >= 2 && cell[0] == '"' && cell[cell.Length - 1] == '"' ? cell.Substring(1, cell.Length - 2).Replace("\"\"", "\"") : cell;
    }

    private static string CsvCell(string value) { return "\"" + (value ?? "").Replace("\"", "\"\"") + "\""; }

    private Dictionary<string, Dictionary<string, object>> ReadLocalEvidenceMap(string systemId)
    {
        string root = LocalWorkspaceRoot(systemId), path = SystemFile(root, LocalWorkspaceEvidenceFilename);
        var records = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        if (!File.Exists(path)) return records;
        Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(ReadProtectedLocalJson(path, "workspace-evidence", ManifestLimit)));
        if (Convert.ToInt32(envelope["version"], CultureInfo.InvariantCulture) != 1) throw new InvalidDataException("The local evidence map version is unsupported.");
        foreach (object value in ObjectArray(envelope["items"]))
        {
            if (records.Count >= 100000) throw new InvalidDataException("The local evidence map exceeds its safety limit.");
            Dictionary<string, object> item = ObjectDictionary(value);
            string destination = Convert.ToString(item["destination"], CultureInfo.InvariantCulture).Replace('\\', '/'), localPath = Convert.ToString(item["localPath"], CultureInfo.InvariantCulture).Replace('\\', '/');
            if (!destination.StartsWith("Organizations/", StringComparison.OrdinalIgnoreCase) || !localPath.StartsWith("Organizations/", StringComparison.OrdinalIgnoreCase) || !IsSha256(Convert.ToString(item["sha256"], CultureInfo.InvariantCulture))) throw new InvalidDataException("A local evidence-map entry is invalid.");
            SafeRelativePath(root, destination);SafeRelativePath(root, localPath);
            if (item.ContainsKey("publishedSha256"))
            {
                if (!IsSha256(Convert.ToString(item["publishedSha256"], CultureInfo.InvariantCulture)) || !item.ContainsKey("pdfSha256") || !IsSha256(Convert.ToString(item["pdfSha256"], CultureInfo.InvariantCulture)) || !item.ContainsKey("publicationSourceDestination")) throw new InvalidDataException("A local publication receipt is invalid.");
                string previous = Convert.ToString(item["publicationSourceDestination"], CultureInfo.InvariantCulture).Replace('\\', '/');if (!previous.StartsWith("Organizations/", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A local publication receipt has an invalid source path.");SafeRelativePath(root, previous);item["publicationSourceDestination"] = previous;
            }
            if (item.ContainsKey("aliases"))
            {
                var aliases = new List<string>();
                foreach (object aliasValue in ObjectArray(item["aliases"]))
                {
                    string alias = Convert.ToString(aliasValue, CultureInfo.InvariantCulture).Replace('\\', '/');
                    if (!alias.StartsWith("Organizations/", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A local evidence-map alias is invalid.");
                    SafeRelativePath(root, alias);if (!aliases.Contains(alias, StringComparer.OrdinalIgnoreCase)) aliases.Add(alias);
                }
                item["aliases"] = aliases.ToArray();
            }
            item["destination"] = destination;item["localPath"] = localPath;item["pending"] = Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture);records.Add(destination, item);
        }
        return records;
    }

    private void WriteLocalEvidenceMap(string systemId, Dictionary<string, Dictionary<string, object>> records)
    {
        string text = json.Serialize(new Dictionary<string, object> { { "version", 1 }, { "items", records.Values.OrderBy(item => Convert.ToString(item["destination"], CultureInfo.InvariantCulture), StringComparer.OrdinalIgnoreCase).Cast<object>().ToArray() } });
        if (Encoding.UTF8.GetByteCount(text) > ManifestLimit || records.Count > 100000) throw new InvalidDataException("The local evidence map exceeds its safety limit.");
        string workspaceRoot = LocalWorkspaceRoot(systemId);LocalWorkspaceState state = ReadLocalWorkspaceState(workspaceRoot);int pending = records.Values.Count(item => Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture));
        // The evidence map and its constant-time pending count are separate DPAPI
        // records. Invalidate the count before replacing the map so a crash between
        // writes can only force conservative recovery; it can never report a false
        // clean Session Commit from stale metadata.
        if (state != null && state.PendingEvidenceCount != -1) { state.PendingEvidenceCount = -1;WriteLocalWorkspaceState(workspaceRoot, state); }
        WriteProtectedLocalJson(SystemFile(workspaceRoot, LocalWorkspaceEvidenceFilename), "workspace-evidence", text);FailAfter("local-evidence-map-before-count");
        if (state != null) { state.PendingEvidenceCount = pending;WriteLocalWorkspaceState(workspaceRoot, state); }
    }

    private Dictionary<string, Dictionary<string, object>> LocalEvidenceAliases(string systemId)
    {
        return ReadLocalEvidenceMap(systemId).Values.ToDictionary(item => Convert.ToString(item["localPath"], CultureInfo.InvariantCulture), item => item, StringComparer.OrdinalIgnoreCase);
    }

    private string LocalPublicEvidencePath(string systemId, string physicalPath)
    {
        string relative = Relative(LocalWorkspaceRoot(systemId), physicalPath).Replace(Path.DirectorySeparatorChar, '/');
        Dictionary<string, object> item;return LocalEvidenceAliases(systemId).TryGetValue(relative, out item) ? Convert.ToString(item["destination"], CultureInfo.InvariantCulture) : relative;
    }

    private void RegisterLocalEvidence(string systemId, string physicalPath, string destination, string previousDestination = null)
    {
        string root = LocalWorkspaceRoot(systemId), relative = Relative(root, physicalPath).Replace(Path.DirectorySeparatorChar, '/'), hash = TryFileHash(physicalPath);
        if (!IsSha256(hash)) throw new IOException("The locally prepared evidence failed SHA-256 verification.");
        var records = ReadLocalEvidenceMap(systemId);RegisterLocalEvidenceInMap(records, root, physicalPath, destination, previousDestination, hash);WriteLocalEvidenceMap(systemId, records);
    }

    private static void RegisterLocalEvidenceInMap(Dictionary<string, Dictionary<string, object>> records, string root, string physicalPath, string destination, string previousDestination, string hash)
    {
        string relative = Relative(root, physicalPath).Replace(Path.DirectorySeparatorChar, '/');destination = destination.Replace('\\', '/');SafeRelativePath(root, destination);
        if (!IsSha256(hash)) throw new IOException("The locally prepared evidence failed SHA-256 verification.");
        var aliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (!String.IsNullOrWhiteSpace(previousDestination))
        {
            previousDestination = previousDestination.Replace('\\', '/');Dictionary<string, object> previous;
            aliases.Add(previousDestination);
            if (records.TryGetValue(previousDestination, out previous) && previous.ContainsKey("aliases")) foreach (object value in ObjectArray(previous["aliases"])) aliases.Add(Convert.ToString(value, CultureInfo.InvariantCulture).Replace('\\', '/'));
        }
        foreach (string key in records.Where(pair => String.Equals(Convert.ToString(pair.Value["localPath"], CultureInfo.InvariantCulture), relative, StringComparison.OrdinalIgnoreCase)).Select(pair => pair.Key).ToArray()) records.Remove(key);
        if (!String.IsNullOrWhiteSpace(previousDestination)) records.Remove(previousDestination);
        var record = new Dictionary<string, object> { { "destination", destination }, { "localPath", relative }, { "sha256", hash }, { "pending", true } };
        if (aliases.Count > 0) record["aliases"] = aliases.Where(alias => !String.Equals(alias, destination, StringComparison.OrdinalIgnoreCase)).OrderBy(alias => alias, StringComparer.OrdinalIgnoreCase).Cast<object>().ToArray();
        records[destination] = record;
    }

    private void ForgetLocalEvidence(string systemId, string physicalPath)
    {
        string relative = Relative(LocalWorkspaceRoot(systemId), physicalPath).Replace(Path.DirectorySeparatorChar, '/');var records = ReadLocalEvidenceMap(systemId);
        foreach (string key in records.Where(pair => String.Equals(Convert.ToString(pair.Value["localPath"], CultureInfo.InvariantCulture), relative, StringComparison.OrdinalIgnoreCase)).Select(pair => pair.Key).ToArray()) records.Remove(key);
        WriteLocalEvidenceMap(systemId, records);
    }

    private string LocalIntakeDirectory(string systemId, string organization)
    {
        string clean = ValidOrganizationName(organization), organizationRoot = Path.Combine(LocalEvidenceRoot(systemId), "Organizations", clean);Directory.CreateDirectory(organizationRoot);foreach (string suffix in new[] { " Complete" }) Directory.CreateDirectory(Path.Combine(organizationRoot, SafePart(clean, 80) + suffix));return organizationRoot;
    }

    private string StageLocalArchive(string systemId, string source, string requestedFilename)
    {
        string root = LocalWorkspaceRoot(systemId), previous = LocalPublicEvidencePath(systemId, source);Tuple<string, string> organization = OrganizationStorageLocation(root, source);
        string filename = String.IsNullOrWhiteSpace(requestedFilename) ? Path.GetFileName(source) : SafePart(requestedFilename, 180);
        string sourceExtension = source.EndsWith(".pdf.zip", StringComparison.OrdinalIgnoreCase) ? ".pdf.zip" : Path.GetExtension(source);
        if (!filename.EndsWith(sourceExtension, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The archive filename must preserve the PDF or ZIP evidence extension.");
        string directory = Path.Combine(organization.Item1, SafePart(organization.Item2, 80) + " Complete", PendingUploadDirectoryName);Directory.CreateDirectory(directory);
        filename = FitFilenameForDirectory(directory, filename, sourceExtension);string destination = UniqueDestination(directory, filename), hash = TryFileHash(source);
        string archiveFolder = IsSaarFilename(filename) ? SafePart(organization.Item2, 60) + " SAAR Archive" : Path.Combine(SafePart(organization.Item2, 60) + " Archive", EvidenceOlderThanYears(filename, RetentionYearsFor(systemId)) ? "Superseded" : DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture));
        string sharedRelative = Path.Combine("Organizations", organization.Item2, archiveFolder, Path.GetFileName(destination)).Replace(Path.DirectorySeparatorChar, '/');
        string transaction = BeginTransaction(root, "archive", source, destination, hash, "");File.Move(source, destination);FailAfter("archive-move");
        if (!String.Equals(TryFileHash(destination), hash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The retained local evidence failed SHA-256 verification.");
        RegisterLocalEvidence(systemId, destination, sharedRelative, previous);CompleteTransaction(transaction);return sharedRelative;
    }

    private void MigrateLegacyRetainedEvidence(string systemId, string workspaceRoot)
    {
        string organizationsRoot = Path.Combine(workspaceRoot, "Organizations");if (!Directory.Exists(organizationsRoot)) return;
        Dictionary<string, Dictionary<string, object>> records = ReadLocalEvidenceMap(systemId);bool changed = false;
        foreach (string organizationRoot in Directory.EnumerateDirectories(organizationsRoot, "*", SearchOption.TopDirectoryOnly)) {
            string organization = Path.GetFileName(organizationRoot), prefix = SafePart(organization, 80), completeRoot = Path.Combine(organizationRoot, prefix + " Complete"), incoming = Path.Combine(organizationRoot, prefix + " Incoming"), published = Path.Combine(completeRoot, LegacyPublishedEvidenceDirectoryName), retained = Path.Combine(completeRoot, LegacyRetainedEvidenceDirectoryName);
            changed |= MigrateLegacyLocalDirectory(systemId, workspaceRoot, records, incoming, organizationRoot, false);
            changed |= MigrateLegacyLocalDirectory(systemId, workspaceRoot, records, published, completeRoot, false);
            changed |= MigrateLegacyLocalDirectory(systemId, workspaceRoot, records, retained, completeRoot, null);
            Directory.CreateDirectory(completeRoot);
        }if (changed) WriteLocalEvidenceMap(systemId, records);
    }

    private bool MigrateLegacyLocalDirectory(string systemId, string workspaceRoot, Dictionary<string, Dictionary<string, object>> records, string legacyDirectory, string defaultTargetDirectory, bool? pendingOverride)
    {
        if (!Directory.Exists(legacyDirectory)) return false;bool changed = false;
        foreach (string source in Directory.EnumerateFiles(legacyDirectory, "*", SearchOption.AllDirectories).ToArray()) {
            string sourceRelative = Relative(workspaceRoot, source).Replace(Path.DirectorySeparatorChar, '/');Dictionary<string, object>[] matches = records.Values.Where(item => String.Equals(Convert.ToString(item["localPath"], CultureInfo.InvariantCulture).Replace('\\', '/'), sourceRelative, StringComparison.OrdinalIgnoreCase)).ToArray();
            bool pending = pendingOverride ?? matches.Any(item => Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture));string targetDirectory = pending ? Path.Combine(defaultTargetDirectory, PendingUploadDirectoryName) : defaultTargetDirectory;Directory.CreateDirectory(targetDirectory);
            string destination = UniqueDestination(targetDirectory, Path.GetFileName(source)), destinationRelative = Relative(workspaceRoot, destination).Replace(Path.DirectorySeparatorChar, '/');File.Move(source, destination);foreach (Dictionary<string, object> item in matches) item["localPath"] = destinationRelative;
            try { if (matches.Length > 0) WriteLocalEvidenceMap(systemId, records);changed = true; }
            catch { foreach (Dictionary<string, object> item in matches) item["localPath"] = sourceRelative;if (File.Exists(destination) && !File.Exists(source)) File.Move(destination, source);throw; }
        }try { if (!Directory.EnumerateFiles(legacyDirectory, "*", SearchOption.AllDirectories).Any()) Directory.Delete(legacyDirectory, true); } catch { }return changed;
    }

    private string LocalEvidenceRoot(string systemId) { string workspace = LocalWorkspaceRoot(systemId);Directory.CreateDirectory(Path.Combine(workspace, "Organizations"));return workspace; }

    private string SyncOperationRoot(string systemId, bool fullRescan, bool legacyImport) { if (fullRescan) return Root(systemId);string local = LocalEvidenceRoot(systemId);MigrateLegacyRetainedEvidence(systemId, local);return local; }

    private static string SupportDirectory(string root, string name)
    {
        string system = Path.Combine(root, SystemDirectoryName), directory = Path.Combine(system, name);
        Directory.CreateDirectory(directory);
        return directory;
    }

    private static string SystemFile(string root, string name)
    {
        string system = Path.Combine(root, SystemDirectoryName);Directory.CreateDirectory(system);
        return Path.Combine(system, name);
    }

    private static void MigrateSupportDirectories(string root)
    {
        string system = Path.Combine(root, SystemDirectoryName);Directory.CreateDirectory(system);
        foreach (string name in SupportDirectoryNames)
        {
            string legacy = Path.Combine(root, name);if (!Directory.Exists(legacy)) continue;
            string destination = Path.Combine(system, name);Directory.CreateDirectory(destination);
            MergeSupportDirectory(legacy, destination);
            try { if (!Directory.EnumerateFileSystemEntries(legacy).Any()) Directory.Delete(legacy); } catch { }
        }
        foreach (string name in OperationalRootFiles) MigrateOperationalRootFile(root, system, name);
    }

    private static void MigrateOperationalRootFile(string root, string system, string name)
    {
        string source = Path.Combine(root, name);if (!File.Exists(source)) return;
        string destination = Path.Combine(system, name);
        if (File.Exists(destination))
        {
            if (String.Equals(Sha256Bytes(File.ReadAllBytes(source)), Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) { File.Delete(source);return; }
            string stem = Path.GetFileNameWithoutExtension(name), extension = Path.GetExtension(name);
            destination = Path.Combine(system, stem + "_Legacy_" + Guid.NewGuid().ToString("N").Substring(0, 8) + extension);
        }
        File.Copy(source, destination, false);
        if (!String.Equals(Sha256Bytes(File.ReadAllBytes(source)), Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) { TryDelete(destination);throw new IOException("An operational-file migration copy failed its SHA-256 verification."); }
        File.Delete(source);
    }

    private static void MergeSupportDirectory(string source, string destination)
    {
        foreach (string directory in Directory.EnumerateDirectories(source))
        {
            string target = Path.Combine(destination, Path.GetFileName(directory));Directory.CreateDirectory(target);MergeSupportDirectory(directory, target);
            try { if (!Directory.EnumerateFileSystemEntries(directory).Any()) Directory.Delete(directory); } catch { }
        }
        foreach (string file in Directory.EnumerateFiles(source))
        {
            string target = Path.Combine(destination, Path.GetFileName(file));
            if (File.Exists(target))
            {
                if (String.Equals(Sha256Bytes(File.ReadAllBytes(file)), Sha256Bytes(File.ReadAllBytes(target)), StringComparison.OrdinalIgnoreCase)) { File.Delete(file);continue; }
                string stem = Path.GetFileNameWithoutExtension(file), extension = Path.GetExtension(file);target = Path.Combine(destination, stem + "_Legacy_" + Guid.NewGuid().ToString("N").Substring(0, 8) + extension);
            }
            File.Copy(file, target, false);
            if (!String.Equals(Sha256Bytes(File.ReadAllBytes(file)), Sha256Bytes(File.ReadAllBytes(target)), StringComparison.OrdinalIgnoreCase)) { TryDelete(target);throw new IOException("A support-folder migration copy failed its SHA-256 verification."); }
            File.Delete(file);
        }
    }
}
