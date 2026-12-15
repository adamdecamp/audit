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

internal sealed partial class PortableStorage : IDisposable
{
    private const int SnapshotLimit = 30;
    private const long ManifestLimit = 50L * 1024 * 1024;
    private const long SyncIndexLimit = 50L * 1024 * 1024;
    private const long EvidenceLimit = 110L * 1024 * 1024;
    private const long AuditFileLimit = 100L * 1024 * 1024;
    private const long RenamerQueueLimit = 20L * 1024 * 1024;
    private const long JournalLimit = 100L * 1024 * 1024;
    private const long ErrorReportFileLimit = 100L * 1024 * 1024;
    private const int AuditVersion = 1;
    private const int SyncIndexVersion = 2;
    private const int SyncJournalVersion = 1;
    private const int ManifestCacheVersion = 3;
    private const int ManifestCacheFreshMinutes = 10;
    private const int AuditCheckpointVersion = 3;
    private const int AuditAnchorVersion = 1;
    private const int BackupCoalesceSeconds = 30;
    private const int SyncJournalBatchEntryLimit = 64;
    private const int SyncJournalBatchByteLimit = 64 * 1024;
    private const int StorageTransactionVersion = 1;
    private const int MappingCacheVersion = 2;
    private const int NetworkReadAttempts = 6;
    private const int NetworkWriteAttempts = 7;
    private const string SystemDirectoryName = "System";
    private const string TemplateDirectoryName = "Template";
    private const string ErrorReportsDirectoryName = "Error Reports";
    internal const string UserAgreementTemplateFilename = "Last_First_(ORG)_User_Agreement_DDMMMYYYY.pdf";
    internal const string QualificationMemoTemplatePattern = "Last_First_(Org)_8140_Qualification_Memo_DDMMMYYYY.pdf";
    private const string ManifestFilename = "information-system-user-tracker.json";
    private const string ManifestChecksumFilename = ManifestFilename + ".sha256";
    private const string ManifestStorageFormat = "organization-sharded-v1";
    private const int ManifestShardVersion = 1;
    // The shared catalog is written as version 8 (manifest v11). Older catalogs (2-7) are read and upgraded on the next save.
    internal const int CurrentCatalogVersion = 8;
    private const string ManifestShardDirectoryName = "Database Shards";
    private const string LocalManifestCacheFilename = "verified-manifest.cache";
    private const string LocalWorkspaceManifestFilename = "information-system-user-tracker.local.json";
    private const string LocalWorkspaceBaseFilename = "information-system-user-tracker.base.json";
    private const string LocalWorkspaceStateFilename = "workspace-state.json";
    private const string LocalWorkspaceEvidenceFilename = "workspace-evidence.json";
    private const string LocalWorkspaceEvidenceRecoveryMarkerFilename = "workspace-evidence-map.v2";
    private const string PendingUploadDirectoryName = "Pending Upload";
    private const string LegacyPublishedEvidenceDirectoryName = "Published Evidence";
    private const string LegacyRetainedEvidenceDirectoryName = "Retained Evidence";
    private const int LocalWorkspaceVersion = 1;
    private const int LocalWorkspaceProtectionVersion = 1;
    private const string LocalWorkspacePublicationFilename = "workspace-publication.json";
    private const string LocalWorkspacePublicationProgressFilename = "workspace-publication-progress.jsonl";
    private const string LocalWorkspacePublicationLiveFilename = "workspace-publication-live.json";
    private const int LocalWorkspacePublicationVersion = 1;
    private static readonly string AbsentSharedManifestHash = Sha256("AUDIT absent shared manifest v1");
    private const string LocalAuditCheckpointFilename = "verified-audit-head.cache";
    private const string LocalAuditSigningKeyFilename = "audit-signing-key.dpapi";
    private const string AuditAnchorFilename = "head-anchors.jsonl";
    private const string PublicationDirectoryName = "Publication Receipts";
    private const string PublicationIndexFilename = "published-evidence.json";
    private const int PublicationIndexVersion = 1;
    private const string PublicationIndexStorageFormat = "organization-sharded-v1";
    private const string PublicationIndexShardDirectoryName = "Organization Shards";
    private const int PublicationIndexShardVersion = 1;
    private const string SyncIndexDirectoryName = "Sync Index";
    private static readonly string[] SupportDirectoryNames = new[] { "Audit Logs", "backup", "Archive Review", "Reports", "Sync Journals", "Storage Transactions", PublicationDirectoryName, ErrorReportsDirectoryName };
    private static readonly string[] ArtifactDirectoryNames = new[] { "SAAR", "User Agreement", "DoD Cyber Cert", "8140 Certification Memo", "Privileged User Training", "DTA Training" };
    private const string SyncIndexFilename = "tracker-sync-index.json";
    private const string SyncIndexChecksumFilename = "tracker-sync-index.json.sha256";
    private const string RetentionMarkerFilename = "retention-preflight-date.txt";
    private const string RenamerQueueFilename = "tracker-document-renamer-queue.json";
    private static readonly string[] OperationalRootFiles = new[] { ManifestFilename, ManifestChecksumFilename, SyncIndexFilename, SyncIndexChecksumFilename, RenamerQueueFilename, "tracker-active-session.json" };
    private static readonly string AuditGenesisHash = new string('0', 64);
    private readonly Dictionary<string, string> roots = new Dictionary<string, string>(StringComparer.Ordinal);
    private readonly Dictionary<string, string> cachedRoots = new Dictionary<string, string>(StringComparer.Ordinal);
    private readonly Dictionary<string, object> rootLocks = new Dictionary<string, object>(StringComparer.Ordinal);
    private readonly Dictionary<string, object> leaseLocks = new Dictionary<string, object>(StringComparer.Ordinal);
    private readonly Dictionary<string, HeldLease> heldLeases = new Dictionary<string, HeldLease>(StringComparer.Ordinal);
    private readonly Dictionary<string, PendingBackupState> pendingBackups = new Dictionary<string, PendingBackupState>(StringComparer.Ordinal);
    private readonly Dictionary<string, FileSystemWatcher> changeWatchers = new Dictionary<string, FileSystemWatcher>(StringComparer.Ordinal);
    private readonly Dictionary<string, ChangeHintState> changeHints = new Dictionary<string, ChangeHintState>(StringComparer.Ordinal);
    private readonly object mapGate = new object();
    private readonly object errorReportGate = new object();
    private readonly object backupGate = new object();
    private readonly object changeHintGate = new object();
    private readonly object localWorkspaceAclGate = new object();
    private readonly HashSet<string> hardenedLocalWorkspaces = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private readonly Timer backupTimer;
    [ThreadStatic] private static JavaScriptSerializer threadJson;
    [ThreadStatic] private static Dictionary<string, DirectoryScanEntry[]> threadEnumerationSnapshot;
    [ThreadStatic] private static bool threadEnumerationSnapshotEnabled;
    [ThreadStatic] private static int threadEnumerationSnapshotHits;
    [ThreadStatic] private static int threadEnumerationSnapshotMisses;
    [ThreadStatic] private static string threadPriorityOrganization;
    private JavaScriptSerializer json { get { if (threadJson == null) threadJson = new JavaScriptSerializer { MaxJsonLength = 100 * 1024 * 1024, RecursionLimit = 256 };return threadJson; } }
    private volatile string actor;
    private readonly string mappingCachePath;
    private string lastSystemId;
    internal static bool ForceNativeEnumerationForTests { get; set; }
    internal static bool ForceShellEnumerationForTests { get; set; }
    internal static string FailAfterStageForTests { get; set; }
    internal static Func<string, uint?> ReparseTagOverrideForTests { get; set; }
    internal static byte[] AuditSigningKeyOverrideForTests { get; set; }
    internal static Action<string> DirectoryEnumerationForTests { get; set; }
    internal static Func<int, int> NetworkRetryDelayForTests { get; set; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NativeFindData
    {
        public FileAttributes Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint Reserved0;
        public uint Reserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string FileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string AlternateFileName;
    }

    private static readonly IntPtr InvalidFindHandle = new IntPtr(-1);
    private const uint InvalidFileAttributes = 0xffffffff;
    private const uint ReparseTagNameSurrogate = 0x20000000;
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr FindFirstFileW(string fileName, out NativeFindData findData);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool FindNextFileW(IntPtr findHandle, out NativeFindData findData);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool FindClose(IntPtr findHandle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern uint GetFileAttributesW(string fileName);

    static PortableStorage()
    {
        AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
        AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
    }

    private sealed class HeldLease
    {
        public string SessionId;
        public FileStream Stream;
        public DateTime LastRenewedUtc;
        public long Generation;
    }

    private sealed class AuditState
    {
        public long Entries;
        public int Files;
        public int LegacyFiles;
        public string HeadHash = AuditGenesisHash;
        public string FirstTimestamp;
        public string LastTimestamp;
        public DateTimeOffset? LastInstant;
        public readonly List<Dictionary<string, object>> Recent = new List<Dictionary<string, object>>();
        public readonly Dictionary<string, Dictionary<string, object>> Operators = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        public bool Incremental;public string FullVerifiedAtUtc;
        public string AnchorHash = AuditGenesisHash;
        public long AnchoredEntries;
        public string LastLogonActor;
        public string LastLogonTimestamp;
        public string LastLogonAccessMode;
        public int LastLogonActionCount;
        public int LastLogonSyncActions;
        public int LastLogonUserChanges;
        public int LastLogonEvidenceActions;
        public int LastLogonReportActions;
        public int LastLogonAdministrativeActions;
        public string LastSyncTimestamp;
    }

    private sealed class AuditAnchorState
    {
        public string Hash = AuditGenesisHash;
        public long Entries;
        public string HeadHash = AuditGenesisHash;
        public int Count;
        public readonly HashSet<string> Hashes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        public AuditAnchorState Clone() { var copy = new AuditAnchorState { Hash = Hash, Entries = Entries, HeadHash = HeadHash, Count = Count };copy.Hashes.UnionWith(Hashes);return copy; }
    }

    private sealed class PendingBackupState
    {
        public string SystemId;
        public Dictionary<string, object> Database;
        public byte[] CsvBytes;
        public DateTime QueuedUtc;
        public bool FailureReported;
    }

    private sealed class ChangeHintState
    {
        public bool Baselined;
        public bool Overflowed;
        public readonly HashSet<string> Organizations = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        public DateTime LastEventUtc;
    }

    private sealed class SyncJournalState
    {
        public string Path;
        public string RunId;
        public string RuleSetVersion;
        public int ResumedFiles;
        public readonly Dictionary<string, Dictionary<string, object>> Completed = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
    }

    private sealed class DirectoryScanEntry
    {
        public string Path;
        public bool IsDirectory;
        public bool IsReparsePoint;
        public bool HasAttributes;
        public bool HasMetadata;
        public long Size;
        public long LastModifiedUnixMs;
    }

    private sealed class PendingEvidenceValidation
    {
        public string File;
        public string Filename;
        public string Relative;
        public long Size;
        public long LastModifiedUnixMs;
        public bool HistoricalSaar;
        public bool ExternalSharedAddition;
    }

    private sealed class EvidenceValidationResult
    {
        public bool Accepted;
        public bool Cacheable = true;
        public bool EncryptedPdf;
        public string Error = "";
        public long StagedBytes;
        public long DurationMilliseconds;
    }

    private readonly Dictionary<string, ManifestCacheRecord> manifestCacheMemo = new Dictionary<string, ManifestCacheRecord>(StringComparer.Ordinal);

    private sealed class ManifestCacheRecord
    {
        public string Manifest;
        public string CachedAtUtc;
        public string VerifiedAtUtc;
        public string SharedSha256;
        public string ContentSha256;
        public long SharedLength;
        public long SharedModifiedUnixMs;
    }

    private sealed class PublicationEvidence
    {
        public string Source;
        public string Destination;
        public string OriginalRelative;
        public string Relative;
        public string SourceSha256;
        public string Sha256;
        public string PdfSha256;
        public string OperationKey;
        public bool Reused;
    }

    private sealed class PublicationHashCache
    {
        private sealed class Entry
        {
            public long Length;
            public long ModifiedUtcTicks;
            public string ContainerHash;
            public string PdfHash;
        }

        private readonly Dictionary<string, Entry> entries = new Dictionary<string, Entry>(StringComparer.OrdinalIgnoreCase);

        private Entry Current(string path)
        {
            var info = new FileInfo(path);info.Refresh();
            if (!info.Exists) throw new FileNotFoundException("The evidence file no longer exists.", path);
            Entry entry;
            if (!entries.TryGetValue(path, out entry) || entry.Length != info.Length || entry.ModifiedUtcTicks != info.LastWriteTimeUtc.Ticks)
            {
                entry = new Entry { Length = info.Length, ModifiedUtcTicks = info.LastWriteTimeUtc.Ticks };
                entries[path] = entry;
            }
            return entry;
        }

        public string Container(string path)
        {
            Entry entry = Current(path);
            if (String.IsNullOrWhiteSpace(entry.ContainerHash)) entry.ContainerHash = TryFileHash(path);
            return entry.ContainerHash;
        }

        public string Pdf(string path)
        {
            Entry entry = Current(path);
            if (String.IsNullOrWhiteSpace(entry.PdfHash)) entry.PdfHash = EvidencePdfSha256(path);
            return entry.PdfHash;
        }

        public void Invalidate(string path) { entries.Remove(path); }
    }

    private sealed class SyncJournalWriter : IDisposable
    {
        private readonly PortableStorage owner;
        private readonly string path;
        private readonly List<string> lines = new List<string>();
        private int byteCount;

        public SyncJournalWriter(PortableStorage value, string journalPath) { owner = value; path = journalPath; }

        public void Append(Dictionary<string, object> item)
        {
            string line = owner.json.Serialize(item) + Environment.NewLine;
            lines.Add(line);byteCount += Encoding.UTF8.GetByteCount(line);
            if (lines.Count >= SyncJournalBatchEntryLimit || byteCount >= SyncJournalBatchByteLimit) Flush();
        }

        public void Flush()
        {
            if (lines.Count == 0) return;
            owner.AppendSyncJournalLines(path, lines, byteCount);
            lines.Clear();byteCount = 0;
        }

        public void Dispose() { Flush(); }
    }

    public PortableStorage(string currentActor, string cachePath = null)
    {
        actor = CleanLine(currentActor, 500);
        // A.U.D.I.T. keeps its folder mappings in its own local folder.
        mappingCachePath = String.IsNullOrWhiteSpace(cachePath) ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AUDIT", "Tracker", "folder-mappings.json") : Path.GetFullPath(cachePath);
        LoadMappingCache();
        backupTimer = new Timer(delegate { try { FlushDueBackups(false); } catch { } }, null, TimeSpan.FromSeconds(BackupCoalesceSeconds), TimeSpan.FromSeconds(BackupCoalesceSeconds));
    }

    public void Map(string systemId, string path)
    {
        ValidateSystemId(systemId);
        string full = NormalizeRootPath(path);
        if (!DirectoryExistsWithRetry(full)) throw new DirectoryNotFoundException("The selected system folder is unavailable after network-aware retries.");
        ProbeMappedFolder(full);
        MigrateSupportDirectories(full);
        Directory.CreateDirectory(Path.Combine(full, "Organizations"));
        Directory.CreateDirectory(Path.Combine(full, TemplateDirectoryName));
        EnsureOrganizationDocumentFolders(full, false);
        object gate, leaseGate;bool localWorkspaceRemapped = false;
        lock (mapGate)
        {
            if (!rootLocks.ContainsKey(systemId)) rootLocks[systemId] = new object();
            if (!leaseLocks.ContainsKey(systemId)) leaseLocks[systemId] = new object();
            gate = rootLocks[systemId];
            leaseGate = leaseLocks[systemId];
        }
        lock (leaseGate)
        lock (gate)
        {
            RecoverTransactions(full);
            HeldLease held = null;
            lock (mapGate)
            {
                string current;
                if (roots.TryGetValue(systemId, out current) && !String.Equals(current, full, StringComparison.OrdinalIgnoreCase))
                {
                    localWorkspaceRemapped = true;if (heldLeases.TryGetValue(systemId, out held)) heldLeases.Remove(systemId);
                }
                roots[systemId] = full;
                foreach (string duplicate in cachedRoots.Where(item => !String.Equals(item.Key, systemId, StringComparison.Ordinal) && String.Equals(item.Value, full, StringComparison.OrdinalIgnoreCase)).Select(item => item.Key).ToArray()) cachedRoots.Remove(duplicate);
                cachedRoots[systemId] = full;
                lastSystemId = systemId;
            }
            if (held != null) DisposeLease(held, true);
        }
        if (localWorkspaceRemapped) ResetLocalWorkspaceWatcher(systemId);
        SaveMappingCache();
        PruneEvidenceValidationCache(full, false);
        StartChangeWatcher(systemId, full);
    }

    public bool MapForFullSession(string systemId, string path, string sessionId)
    {
        ValidateSystemId(systemId);ValidateSessionId(sessionId);
        string full = NormalizeRootPath(path);
        if (!DirectoryExistsWithRetry(full)) throw new DirectoryNotFoundException("The selected system folder is unavailable after network-aware retries.");
        string previousRoot = null;bool hadPreviousRoot;
        lock (mapGate)
        {
            hadPreviousRoot = roots.TryGetValue(systemId, out previousRoot);
            HeldLease existing;
            if (heldLeases.TryGetValue(systemId, out existing) && (!String.Equals(existing.SessionId, sessionId, StringComparison.Ordinal) || hadPreviousRoot && !String.Equals(previousRoot, full, StringComparison.OrdinalIgnoreCase))) return false;
            if (!rootLocks.ContainsKey(systemId)) rootLocks[systemId] = new object();
            if (!leaseLocks.ContainsKey(systemId)) leaseLocks[systemId] = new object();
            roots[systemId] = full;
        }
        if (!AcquireLease(systemId, sessionId))
        {
            lock (mapGate) { if (hadPreviousRoot) roots[systemId] = previousRoot;else roots.Remove(systemId); }
            return false;
        }
        bool localWorkspaceRemapped = hadPreviousRoot && !String.Equals(previousRoot, full, StringComparison.OrdinalIgnoreCase);
        try { if (localWorkspaceRemapped) ResetLocalWorkspaceWatcher(systemId);Map(systemId, full);RemoveRetiredPerformanceLogs();return true; }
        catch
        {
            ReleaseLease(systemId, sessionId);
            lock (mapGate) { if (hadPreviousRoot) roots[systemId] = previousRoot;else roots.Remove(systemId); }
            throw;
        }
    }

    public void MapReadOnly(string systemId, string path)
    {
        ValidateSystemId(systemId);
        string full = NormalizeRootPath(path);
        if (!DirectoryExistsWithRetry(full)) throw new DirectoryNotFoundException("The selected system folder is unavailable after network-aware retries.");
        string manifestPath = Path.Combine(full, SystemDirectoryName, ManifestFilename);
        if (!File.Exists(manifestPath)) throw new FileNotFoundException("The selected folder does not contain an initialized A.U.D.I.T. system database.");
        bool manifestCacheHit;string manifestText = ReadManifestOptimized(full, manifestPath, out manifestCacheHit);
        bool localWorkspaceRemapped = false;
        lock (mapGate)
        {
            string previousRoot;localWorkspaceRemapped = roots.TryGetValue(systemId, out previousRoot) && !String.Equals(previousRoot, full, StringComparison.OrdinalIgnoreCase);
            roots[systemId] = full;
            if (!rootLocks.ContainsKey(systemId)) rootLocks[systemId] = new object();
            if (!leaseLocks.ContainsKey(systemId)) leaseLocks[systemId] = new object();
            foreach (string duplicate in cachedRoots.Where(item => !String.Equals(item.Key, systemId, StringComparison.Ordinal) && String.Equals(item.Value, full, StringComparison.OrdinalIgnoreCase)).Select(item => item.Key).ToArray()) cachedRoots.Remove(duplicate);
            cachedRoots[systemId] = full;
            lastSystemId = systemId;
        }
        if (localWorkspaceRemapped) ResetLocalWorkspaceWatcher(systemId);
        RemoveRetiredPerformanceLogs();
        // The mapping cache is local to this Windows profile. Read-Only mapping never creates,
        // migrates, repairs, or reorganizes anything inside the selected shared folder.
        SaveMappingCache();
        StartChangeWatcher(systemId, full);
    }

    public string CachedMappings(bool initializeSharedFolder = true, bool localOnly = false)
    {
        KeyValuePair<string, string>[] mappings;
        string selected;
        lock (mapGate) { mappings = cachedRoots.ToArray(); selected = lastSystemId; }
        var available = new List<Dictionary<string, object>>();
        foreach (KeyValuePair<string, string> mapping in mappings)
        {
            try
            {
                if (!localOnly && !Directory.Exists(mapping.Value)) continue;
                if (!localOnly && initializeSharedFolder)
                {
                    MigrateSupportDirectories(mapping.Value);
                    Directory.CreateDirectory(Path.Combine(mapping.Value, "Organizations"));
                    Directory.CreateDirectory(Path.Combine(mapping.Value, TemplateDirectoryName));
                }
                string cachedAtUtc = "", source = localOnly ? "local-cache" : "shared", manifest;
                if (localOnly) { manifest = ReadLocalManifestCache(mapping.Value, out cachedAtUtc);if (String.IsNullOrWhiteSpace(manifest)) continue; }
                else
                {
                    string manifestPath = Path.Combine(mapping.Value, SystemDirectoryName, ManifestFilename);
                    if (!File.Exists(manifestPath)) continue;
                    bool cacheHit;manifest = ReadManifestOptimized(mapping.Value, manifestPath, out cacheHit);if (cacheHit) source = "shared-cache";
                    cachedAtUtc = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                }
                Dictionary<string, object> database = ValidateDatabase(manifest);
                object[] systems = ObjectArray(database["systems"]);
                if (systems.Length != 1) continue;
                string logicalSystemId = Convert.ToString(ObjectDictionary(systems[0])["id"], CultureInfo.InvariantCulture);
                ValidateSystemId(logicalSystemId);
                lock (mapGate)
                {
                    roots[mapping.Key] = mapping.Value;
                    if (!rootLocks.ContainsKey(mapping.Key)) rootLocks[mapping.Key] = new object();
                }
                available.Add(new Dictionary<string, object> { { "storageId", mapping.Key }, { "systemId", logicalSystemId }, { "folderName", new DirectoryInfo(mapping.Value).Name }, { "manifest", database }, { "stateHash", StateHash(database) }, { "source", source }, { "cachedAtUtc", cachedAtUtc } });
            }
            catch { }
        }
        available = available.GroupBy(item => Convert.ToString(item["systemId"]), StringComparer.Ordinal).Select(group => group.FirstOrDefault(item => String.Equals(Convert.ToString(item["storageId"]), selected, StringComparison.Ordinal)) ?? group.Last()).ToList();
        Dictionary<string, object> selectedMapping = available.FirstOrDefault(item => String.Equals(Convert.ToString(item["storageId"]), selected, StringComparison.Ordinal));
        selected = selectedMapping != null ? Convert.ToString(selectedMapping["systemId"]) : available.Count > 0 ? Convert.ToString(available[0]["systemId"]) : "";
        return json.Serialize(new Dictionary<string, object> { { "lastSystemId", selected ?? "" }, { "mappings", available } });
    }

    public string FolderName(string systemId) { return new DirectoryInfo(Root(systemId)).Name; }
    public string FolderPath(string systemId) { return Root(systemId); }

    public void ForgetMapping(string systemId)
    {
        ValidateSystemId(systemId);
        HeldLease held = null;
        lock (mapGate)
        {
            roots.Remove(systemId);
            cachedRoots.Remove(systemId);
            rootLocks.Remove(systemId);
            leaseLocks.Remove(systemId);
            if (heldLeases.TryGetValue(systemId, out held)) heldLeases.Remove(systemId);
            if (String.Equals(lastSystemId, systemId, StringComparison.Ordinal)) lastSystemId = cachedRoots.Keys.FirstOrDefault() ?? "";
        }
        if (held != null) DisposeLease(held, true);
        SaveMappingCache();
    }

    public string ResolveUserAgreementTemplate(string systemId)
    {
        string directory = Path.Combine(Root(systemId), TemplateDirectoryName);
        Directory.CreateDirectory(directory);
        string path = Path.Combine(directory, UserAgreementTemplateFilename);
        string validationError;
        if (!TryValidateEvidenceFile(path, out validationError) || !path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase))
        {
            if (validationError.IndexOf("missing", StringComparison.OrdinalIgnoreCase) >= 0) throw new FileNotFoundException("Place the User Agreement template at Template\\" + UserAgreementTemplateFilename + ". Other Template-folder files are ignored.");
            throw new InvalidDataException("The User Agreement template is not a readable PDF. Replace Template\\" + UserAgreementTemplateFilename + " before preparing the notification. " + validationError);
        }
        return path;
    }

    public string Resolve8140QualificationMemoTemplate(string systemId)
    {
        string directory = Path.Combine(Root(systemId), TemplateDirectoryName);
        Directory.CreateDirectory(directory);
        var matches = new List<KeyValuePair<DateTime, string>>();
        string placeholder = null;
        foreach (string path in EnumerateScanFiles(Root(systemId), directory).Where(path => path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)))
        {
            string filename = Path.GetFileName(path);
            Match match = Regex.Match(filename, @"^Last[_ ]First[_ ]\(Org\)[_ ]8140[_ ]Qualification[_ ]Memo[ _-]+(\d{2}[A-Za-z]{3}\d{4})\.pdf$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            DateTime date;
            if (match.Success && DateTime.TryParseExact(match.Groups[1].Value, "ddMMMyyyy", CultureInfo.InvariantCulture, DateTimeStyles.None, out date)) matches.Add(new KeyValuePair<DateTime, string>(date, path));
            else if (Regex.IsMatch(filename, @"^Last[_ ]First[_ ]\(Org\)[_ ]8140[_ ]Qualification[_ ]Memo[ _-]+DDMMMYYYY\.pdf$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) placeholder = path;
        }
        string selected = matches.Count > 0 ? matches.OrderByDescending(item => item.Key).ThenByDescending(item => item.Value, StringComparer.OrdinalIgnoreCase).First().Value : placeholder;
        if (String.IsNullOrWhiteSpace(selected)) throw new FileNotFoundException("Place the 8140 Qualification Memo template in Template using " + QualificationMemoTemplatePattern + " (for example, Last_First_(Org)_8140_Qualification_Memo_06OCT2026.pdf). Spaces or underscores between words, and a space, underscore, or hyphen before the date, are accepted. Other Template-folder files are ignored.");
        string validationError;
        if (!TryValidateEvidenceFile(selected, out validationError)) throw new InvalidDataException("The 8140 Qualification Memo template is not a readable PDF. Replace Template\\" + Path.GetFileName(selected) + " before preparing the notification. " + validationError);
        return selected;
    }

    public string StageOutlookTemplateAttachment(string systemId, string templateType)
    {
        string source;
        if (String.Equals(templateType, "8140-qualification-memo", StringComparison.Ordinal)) source = Resolve8140QualificationMemoTemplate(systemId);
        else if (String.Equals(templateType, "user-agreement", StringComparison.Ordinal)) source = ResolveUserAgreementTemplate(systemId);
        else throw new InvalidDataException("The requested Outlook template type is invalid.");
        byte[] bytes = ReadAllBytesWithRetry(source, EvidenceLimit);
        string directory = Path.Combine(Path.GetTempPath(), "AUDIT", "Outlook Attachments", Guid.NewGuid().ToString("N")), destination = Path.Combine(directory, Path.GetFileName(source));
        try
        {
            Directory.CreateDirectory(directory);
            File.WriteAllBytes(destination, bytes);
            string validationError;
            if (!TryValidateEvidenceFile(destination, out validationError)) throw new InvalidDataException("The locally staged Outlook attachment did not pass PDF validation. " + validationError);
            if (!String.Equals(Sha256Bytes(bytes), Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The locally staged Outlook attachment failed its SHA-256 integrity check.");
            return destination;
        }
        catch
        {
            try { if (File.Exists(destination)) File.Delete(destination); } catch { }
            try { if (Directory.Exists(directory)) Directory.Delete(directory, false); } catch { }
            throw;
        }
    }

    /// <summary>
    /// Reads the system database in a chosen folder without mapping it, so the app can decide whether to use that folder before
    /// anything changes: no mapping, lease, or saved mapping is touched. Returns null for a folder with no database yet.
    /// </summary>
    public string InspectFolderManifest(string path)
    {
        string full = NormalizeRootPath(path);
        if (!DirectoryExistsWithRetry(full)) throw new DirectoryNotFoundException("The selected system folder is unavailable after network-aware retries.");
        string manifestPath = Path.Combine(full, SystemDirectoryName, ManifestFilename);
        if (File.Exists(manifestPath)) { bool cacheHit;return ReadManifestOptimized(full, manifestPath, out cacheHit); }
        string legacyManifest = Path.Combine(full, ManifestFilename);
        return File.Exists(legacyManifest) ? json.Serialize(ValidateDatabase(ReadText(legacyManifest, ManifestLimit))) : null;
    }

    public string ReadManifest(string systemId)
    {
        string root = Root(systemId), path = Path.Combine(root, SystemDirectoryName, ManifestFilename);
        if (!File.Exists(path)) return null;
        bool cacheHit;return ReadManifestOptimized(root, path, out cacheHit);
    }

    public string ReadWorkingManifest(string systemId)
    {
        lock (RootLock(systemId))
        {
            string workspace = LocalWorkspaceRoot(systemId);
            if (File.Exists(LocalWorkspaceManifestPath(workspace))) return json.Serialize(ReadLocalWorkspaceDatabase(workspace));
            string cachedAtUtc;
            return ReadLocalManifestCache(Root(systemId), out cachedAtUtc);
        }
    }

    // The working database as an already-validated dictionary, so internal callers skip a serialize and re-parse.
    private Dictionary<string, object> ReadWorkingDatabase(string systemId)
    {
        string cached;
        lock (RootLock(systemId))
        {
            string workspace = LocalWorkspaceRoot(systemId);
            if (File.Exists(LocalWorkspaceManifestPath(workspace))) return ReadLocalWorkspaceDatabase(workspace);
            string cachedAtUtc;
            cached = ReadLocalManifestCache(Root(systemId), out cachedAtUtc);
        }
        return String.IsNullOrWhiteSpace(cached) ? null : ValidateDatabase(cached);
    }

    private string ReadManifestOptimized(string root, string path, out bool cacheHit)
    {
        cacheHit = false;
        string expectedHash = ReadManifestChecksumHash(path, true);
        ManifestCacheRecord cached = ReadLocalManifestCacheRecord(root);
        if (cached != null && IsSha256(expectedHash) && String.Equals(cached.SharedSha256, expectedHash, StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                var info = new FileInfo(path);info.Refresh();DateTime verifiedUtc;
                if (info.Exists && info.Length == cached.SharedLength && new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds() == cached.SharedModifiedUnixMs && DateTime.TryParse(cached.VerifiedAtUtc, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out verifiedUtc) && DateTime.UtcNow - verifiedUtc.ToUniversalTime() <= TimeSpan.FromMinutes(ManifestCacheFreshMinutes)) { RememberCustomTypesFromCatalog(path);cacheHit = true;return cached.Manifest; }
            }
            catch { }
        }
        byte[] bytes = ReadAllBytesWithRetry(path, ManifestLimit);string actualHash = Sha256Bytes(bytes);
        if (IsSha256(expectedHash) && !String.Equals(expectedHash, actualHash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The live database failed its SHA-256 integrity check. Full Access is blocked until an operator restores a verified backup.");
        string text;
        try { text = new UTF8Encoding(false, true).GetString(bytes).TrimStart('\uFEFF'); }
        catch (DecoderFallbackException) { throw new InvalidDataException("The live database is not valid UTF-8 text."); }
        Dictionary<string, object> logicalDatabase = ReadDatabaseManifest(root, text);
        string logical = json.Serialize(logicalDatabase);
        SaveLocalManifestCache(root, logical, actualHash);return logical;
    }

    private Dictionary<string, object> ReadDatabaseManifest(string root, string text)
    {
        Dictionary<string, object> stored;
        try { stored = ObjectDictionary(json.DeserializeObject(text)); }
        catch (Exception) { throw new InvalidDataException("The database manifest is invalid JSON."); }
        string storageFormat = stored.ContainsKey("storageFormat") ? Convert.ToString(stored["storageFormat"], CultureInfo.InvariantCulture) : "";
        if (!String.Equals(storageFormat, ManifestStorageFormat, StringComparison.Ordinal)) return MigrateDatabaseObject(stored);
        if (!stored.ContainsKey("version") || !stored.ContainsKey("systems") || !stored.ContainsKey("userShards") || !stored.ContainsKey("stateHash") || !stored.ContainsKey("userCount")) throw new InvalidDataException("The sharded database catalog is invalid.");
        int catalogVersion = Convert.ToInt32(stored["version"], CultureInfo.InvariantCulture);if (catalogVersion < 2 || catalogVersion > CurrentCatalogVersion) throw new InvalidDataException("The sharded database catalog uses an unsupported version.");
        int expectedTotal = Convert.ToInt32(stored["userCount"], CultureInfo.InvariantCulture);if (expectedTotal < 0 || expectedTotal > 100000) throw new InvalidDataException("The sharded database catalog user count is invalid.");
        object[] shardReferences = ObjectArray(stored["userShards"]);if (shardReferences.Length > 1000) throw new InvalidDataException("The sharded database catalog exceeds its organization limit.");
        string systemDirectory = Path.Combine(root, SystemDirectoryName), shardRoot = Path.Combine(systemDirectory, ManifestShardDirectoryName), shardRootPrefix = Path.GetFullPath(shardRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var positionedUsers = new List<Tuple<int, object>>();var seenPositions = new HashSet<int>();
        foreach (object value in shardReferences)
        {
            Dictionary<string, object> reference = ObjectDictionary(value);
            if (!reference.ContainsKey("organization") || !reference.ContainsKey("file") || !reference.ContainsKey("sha256") || !reference.ContainsKey("records")) throw new InvalidDataException("A database organization-shard reference is invalid.");
            string organization = Convert.ToString(reference["organization"], CultureInfo.InvariantCulture), relative = Convert.ToString(reference["file"], CultureInfo.InvariantCulture), expectedHash = Convert.ToString(reference["sha256"], CultureInfo.InvariantCulture);
            int expectedRecords = Convert.ToInt32(reference["records"], CultureInfo.InvariantCulture);
            if (String.IsNullOrWhiteSpace(organization) || organization.Length > 200 || String.IsNullOrWhiteSpace(relative) || relative.Length > 500 || !IsSha256(expectedHash) || expectedRecords < 0 || expectedRecords > 100000) throw new InvalidDataException("A database organization-shard reference is invalid.");
            string path = Path.GetFullPath(Path.Combine(systemDirectory, relative.Replace('/', Path.DirectorySeparatorChar)));
            if (!path.StartsWith(shardRootPrefix, StringComparison.OrdinalIgnoreCase) || !File.Exists(path)) throw new InvalidDataException("A required database organization shard is missing or outside managed storage.");
            byte[] bytes = ReadAllBytesWithRetry(path, ManifestLimit);if (!String.Equals(Sha256Bytes(bytes), expectedHash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A database organization shard failed its SHA-256 integrity check.");
            Dictionary<string, object> shard;
            try { shard = ObjectDictionary(json.DeserializeObject(new UTF8Encoding(false, true).GetString(bytes))); }
            catch (Exception) { throw new InvalidDataException("A database organization shard contains invalid JSON."); }
            if (!shard.ContainsKey("version") || !shard.ContainsKey("organization") || !shard.ContainsKey("users") || !shard.ContainsKey("positions") || Convert.ToInt32(shard["version"], CultureInfo.InvariantCulture) != ManifestShardVersion || !String.Equals(Convert.ToString(shard["organization"], CultureInfo.InvariantCulture), organization, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A database organization shard has an invalid envelope.");
            object[] shardUsers = ObjectArray(shard["users"]), positions = ObjectArray(shard["positions"]);if (shardUsers.Length != expectedRecords || positions.Length != expectedRecords) throw new InvalidDataException("A database organization shard record count does not match its catalog.");
            for (int index = 0; index < shardUsers.Length; index++)
            {
                int position = Convert.ToInt32(positions[index], CultureInfo.InvariantCulture);if (position < 0 || position >= expectedTotal || !seenPositions.Add(position)) throw new InvalidDataException("A database organization shard contains an invalid or duplicate record position.");
                Dictionary<string, object> user = ObjectDictionary(shardUsers[index]);string userOrganization = user.ContainsKey("organization") ? Convert.ToString(user["organization"], CultureInfo.InvariantCulture) : "";
                if (!String.Equals(ManifestOrganization(userOrganization), organization, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A user record is stored in the wrong organization shard.");
                positionedUsers.Add(Tuple.Create(position, (object)user));if (positionedUsers.Count > 100000) throw new InvalidDataException("The database manifest exceeds its user-record limit.");
            }
        }
        if (positionedUsers.Count != expectedTotal) throw new InvalidDataException("The sharded database catalog user count does not match its organization shards.");
        object[] users = positionedUsers.OrderBy(value => value.Item1).Select(value => value.Item2).ToArray();
        var storedLogical = new Dictionary<string, object> { { "version", catalogVersion == CurrentCatalogVersion ? 11 : catalogVersion + 2 } /* catalog v8 holds manifest v11; v7 holds v9, v6 holds v8, and so on */, { "updated", stored.ContainsKey("updated") ? stored["updated"] : "" }, { "systems", stored["systems"] }, { "users", users.ToArray() } };
        if (catalogVersion >= 3) { storedLogical["minimumApplicationVersion"] = stored["minimumApplicationVersion"];storedLogical["lastWriterVersion"] = stored["lastWriterVersion"]; }
        if (catalogVersion >= 4) storedLogical["recognitionAliases"] = stored.ContainsKey("recognitionAliases") ? stored["recognitionAliases"] : new object[0];
        // Verify the exact persisted representation before applying backward-compatible
        // defaults. Otherwise a legitimate migration (for example adding an empty
        // historical change.files array) would incorrectly look like tampering.
        if (!String.Equals(Convert.ToString(stored["stateHash"], CultureInfo.InvariantCulture), StateHash(storedLogical), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The sharded database catalog content hash does not match its records.");
        return MigrateDatabaseObject(storedLogical);
    }

    private byte[] BuildShardedManifest(string root, Dictionary<string, object> database, string updated, out HashSet<string> activeShardFiles)
    {
        string systemDirectory = Path.Combine(root, SystemDirectoryName), shardDirectory = Path.Combine(systemDirectory, ManifestShardDirectoryName);activeShardFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        Directory.CreateDirectory(shardDirectory);
        var references = new List<object>();
        object[] users = ObjectArray(database["users"]);IEnumerable<Tuple<int, object>> positionedUsers = users.Select((value, index) => Tuple.Create(index, value));
        foreach (IGrouping<string, Tuple<int, object>> group in positionedUsers.GroupBy(value => ManifestOrganization(Convert.ToString(ObjectDictionary(value.Item2).ContainsKey("organization") ? ObjectDictionary(value.Item2)["organization"] : "", CultureInfo.InvariantCulture)), StringComparer.OrdinalIgnoreCase).OrderBy(value => value.Key, StringComparer.OrdinalIgnoreCase))
        {
            object[] records = group.Select(value => value.Item2).ToArray(), positions = group.Select(value => (object)value.Item1).ToArray();
            var envelope = new Dictionary<string, object> { { "version", ManifestShardVersion }, { "organization", group.Key }, { "positions", positions }, { "users", records } };
            byte[] bytes = Encoding.UTF8.GetBytes(json.Serialize(envelope));if (bytes.LongLength > ManifestLimit) throw new InvalidDataException("A database organization shard exceeds the 50 MB safety limit.");
            string hash = Sha256Bytes(bytes), filename = "org-" + Sha256(group.Key.ToUpperInvariant()).Substring(0, 24) + "-" + hash.Substring(0, 24) + ".json", path = Path.Combine(shardDirectory, filename);activeShardFiles.Add(filename);
            if (File.Exists(path)) { if (!String.Equals(TryFileHash(path), hash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("An existing database organization shard failed its SHA-256 integrity check."); }
            else { AtomicWrite(path, bytes);if (!String.Equals(TryFileHash(path), hash, StringComparison.OrdinalIgnoreCase)) throw new IOException("A database organization shard failed post-write SHA-256 verification."); }
            references.Add(new Dictionary<string, object> { { "organization", group.Key }, { "file", ManifestShardDirectoryName + "/" + filename }, { "sha256", hash }, { "records", records.Length } });
        }
        var catalog = new Dictionary<string, object> { { "version", CurrentCatalogVersion },{ "minimumApplicationVersion", database["minimumApplicationVersion"] }, { "lastWriterVersion", CurrentApplicationVersion }, { "updated", updated }, { "storageFormat", ManifestStorageFormat }, { "stateHash", StateHash(database) }, { "systems", database["systems"] }, { "recognitionAliases", database["recognitionAliases"] }, { "userCount", users.Length }, { "userShards", references.ToArray() } };
        byte[] catalogBytes = Encoding.UTF8.GetBytes(json.Serialize(catalog));if (catalogBytes.LongLength > ManifestLimit) throw new InvalidDataException("The sharded database catalog exceeds the 50 MB safety limit.");
        return catalogBytes;
    }

    private static string ManifestOrganization(string value)
    {
        string clean = CleanLine(value, 200).Trim();return clean.Length == 0 ? "Unassigned" : clean;
    }

    private void PruneManifestShardFiles(string root, HashSet<string> activeShardFiles)
    {
        try
        {
            activeShardFiles.UnionWith(CatalogRecoveryShardFiles(root));
            string directory = Path.Combine(root, SystemDirectoryName, ManifestShardDirectoryName);if (!Directory.Exists(directory)) return;
            foreach (string stale in Directory.EnumerateFiles(directory, "org-*.json", SearchOption.TopDirectoryOnly).Where(path => !activeShardFiles.Contains(Path.GetFileName(path))).ToArray()) TryDelete(stale);
            foreach (string legacyDirectory in Directory.EnumerateDirectories(directory).ToArray()) try { Directory.Delete(legacyDirectory, true); } catch { }
        }
        catch { }
    }

    private static string ReadManifestChecksumHash(string manifestPath, bool allowMissing)
    {
        string checksumPath = manifestPath + ".sha256";
        if (!File.Exists(checksumPath)) { if (allowMissing) return null;throw new FileNotFoundException("The live database integrity checksum is missing."); }
        string checksum = ReadText(checksumPath, 1024).Trim();Match match = Regex.Match(checksum, "^([a-fA-F0-9]{64})\\s{2}" + Regex.Escape(ManifestFilename) + "$");
        if (!match.Success) throw new InvalidDataException("The live database integrity checksum file is invalid.");
        return match.Groups[1].Value.ToLowerInvariant();
    }

    private Dictionary<string, object> ReadManifestFullyVerified(string root, string manifestPath, bool allowMissingChecksum, out string catalogHash)
    {
        byte[] bytes = ReadAllBytesWithRetry(manifestPath, ManifestLimit);catalogHash = Sha256Bytes(bytes);string expectedHash = ReadManifestChecksumHash(manifestPath, allowMissingChecksum);
        if (IsSha256(expectedHash) && !String.Equals(expectedHash, catalogHash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The live database failed its SHA-256 integrity check. Full Access is blocked until an operator restores a verified backup.");
        string text;
        try { text = new UTF8Encoding(false, true).GetString(bytes).TrimStart('\uFEFF'); }
        catch (DecoderFallbackException) { throw new InvalidDataException("The live database is not valid UTF-8 text."); }
        return ReadDatabaseManifest(root, text);
    }

    public string SaveManifest(string systemId, string text)
    {
        Dictionary<string, object> database = ValidateDatabase(text);
        string requestedStateHash = StateHash(database), now = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
        lock (RootLock(systemId))
        {
            string root = Root(systemId), manifest = SystemFile(root, ManifestFilename);
            RecoverTransactions(root);
            bool manifestFound = File.Exists(manifest);
            if (manifestFound)
            {
                try
                {
                    bool cacheHit;string existingText = ReadManifestOptimized(root, manifest, out cacheHit);Dictionary<string, object> existing = ValidateDatabase(existingText);
                    if (String.Equals(StateHash(existing), requestedStateHash, StringComparison.OrdinalIgnoreCase))
                    {
                        EnsureCatalogRecoveryHeads(root, manifest);
                        string existingSaved = existing.ContainsKey("updated") ? Convert.ToString(existing["updated"], CultureInfo.InvariantCulture) : now;
                        return json.Serialize(new Dictionary<string, object> { { "saved", existingSaved }, { "backup", existingSaved }, { "snapshotCreated", false }, { "unchanged", true }, { "stateHash", requestedStateHash }, { "cacheHit", cacheHit } });
                    }
                }
                catch (InvalidDataException) { throw; }
                catch { }
            }
            database["updated"] = now;string canonical = json.Serialize(database);
            HashSet<string> activeShardFiles;byte[] manifestBytes = BuildShardedManifest(root, database, now, out activeShardFiles);
            // A first save has no database to hash, and hashing a file that is not there waits out the whole network retry budget.
            string destinationHash = Sha256Bytes(manifestBytes), transaction = BeginTransaction(root, "manifest-write", manifest, manifest, !manifestFound && FileIsAbsent(manifest) ? "" : TryFileHash(manifest), destinationHash);CatalogRecoveryHead previousCatalog = CaptureCatalogRecoveryHead(root, manifest);
            try { AtomicWrite(manifest, manifestBytes);FailAfter("manifest-write-before-checksum");WriteManifestChecksum(manifest, destinationHash);SaveLocalManifestCache(root, canonical, destinationHash);FailAfter("manifest-write");CommitCatalogRecoveryHeads(root, manifestBytes, destinationHash, previousCatalog);CompleteTransaction(transaction);PruneManifestShardFiles(root,activeShardFiles); }
            catch { if (!String.Equals(TryFileHash(manifest), destinationHash, StringComparison.OrdinalIgnoreCase)) CompleteTransaction(transaction);throw; }
            string backupDirectory = SupportDirectory(root, "backup");
            QueueBackup(systemId, database, null);
            return json.Serialize(new Dictionary<string, object> { { "saved", now }, { "backup", LatestCreated(backupDirectory) ?? "" }, { "backupQueuedAt", now }, { "snapshotCreated", false }, { "backupPending", true }, { "unchanged", false }, { "stateHash", requestedStateHash }, { "manifestSha256", destinationHash } });
        }
    }

    public string SaveCsv(string systemId, byte[] bytes)
    {
        if (bytes.Length > ManifestLimit) throw new InvalidDataException("The CSV backup exceeds the 50 MB safety limit.");
        lock (RootLock(systemId))
        {
            string directory = SupportDirectory(Root(systemId), "backup");
            string path = Path.Combine(directory, "user-tracker-" + DateTime.UtcNow.ToString("yyyy-MM-dd") + ".csv");
            if (!File.Exists(path) || !String.Equals(TryFileHash(path), Sha256Bytes(bytes), StringComparison.OrdinalIgnoreCase)) AtomicWrite(path, bytes);
            return DateTime.UtcNow.ToString("o");
        }
    }

    public string SaveSystemState(string systemId, byte[] bytes)
    {
        if (bytes == null || bytes.LongLength <= 0 || bytes.LongLength > ManifestLimit * 2) throw new InvalidDataException("The combined database commit is empty or exceeds the 100 MB safety limit.");
        Dictionary<string, object> envelope;
        try { envelope = ObjectDictionary(json.DeserializeObject(Encoding.UTF8.GetString(bytes))); }
        catch (Exception) { throw new InvalidDataException("The combined database commit is invalid JSON."); }
        if (!envelope.ContainsKey("database") || !envelope.ContainsKey("csv")) throw new InvalidDataException("The combined database commit is missing its database or CSV backup.");
        Dictionary<string, object> database = ObjectDictionary(envelope["database"]);ValidateDatabaseObject(database);
        lock (RootLock(systemId))
        {
            string workspaceRoot = LocalWorkspaceRoot(systemId);LocalWorkspaceState state = ReadLocalWorkspaceState(workspaceRoot);
            if (state == null)
            {
                string sharedManifest = SystemFile(Root(systemId), ManifestFilename);
                if (File.Exists(sharedManifest)) throw new InvalidDataException("The local workspace has not been initialized from the verified shared master database. Reopen the mapped system before saving changes.");
                WriteLocalWorkspaceState(workspaceRoot, new LocalWorkspaceState { BaseSharedSha256 = AbsentSharedManifestHash, DatabaseStateHash = "", PendingEvidenceCount = -1, Dirty = false, PulledAtUtc = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture), SavedAtUtc = "" });
                state = ReadLocalWorkspaceState(workspaceRoot);
            }
            if (state == null || !IsSha256(state.BaseSharedSha256)) throw new InvalidDataException("The local workspace has not been initialized from a verified shared master database.");
            string stateHash = StateHash(database), existingHash = null;Dictionary<string, object> existingDatabase = null;
            try { existingDatabase = ReadLocalWorkspaceDatabase(workspaceRoot);existingHash = StateHash(existingDatabase); } catch { }
            bool unchanged = String.Equals(stateHash, existingHash, StringComparison.OrdinalIgnoreCase) || SameDatabaseContent(database, existingDatabase);string saved = unchanged ? (String.IsNullOrWhiteSpace(state.SavedAtUtc) ? DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) : state.SavedAtUtc) : WriteLocalWorkspaceDatabase(workspaceRoot, database, state.BaseSharedSha256, true);
            if (unchanged && !String.Equals(state.DatabaseStateHash, stateHash, StringComparison.OrdinalIgnoreCase)) { state.DatabaseStateHash = stateHash;WriteLocalWorkspaceState(workspaceRoot, state); }
            return json.Serialize(new Dictionary<string, object> { { "saved", saved }, { "backup", state.PulledAtUtc ?? saved }, { "snapshotCreated", false }, { "backupPending", state.Dirty || !unchanged }, { "unchanged", unchanged }, { "stateHash", stateHash }, { "localWorkspace", true }, { "workspacePath", workspaceRoot }, { "sharedCommitPending", state.Dirty || !unchanged } });
        }
    }

    private string SaveSharedSystemState(string systemId, byte[] bytes)
    {
        if (bytes == null || bytes.LongLength <= 0 || bytes.LongLength > ManifestLimit * 2) throw new InvalidDataException("The combined database commit is empty or exceeds the 100 MB safety limit.");
        Dictionary<string, object> envelope;
        try { envelope = ObjectDictionary(json.DeserializeObject(Encoding.UTF8.GetString(bytes))); }
        catch (Exception) { throw new InvalidDataException("The combined database commit is invalid JSON."); }
        if (!envelope.ContainsKey("database") || !envelope.ContainsKey("csv")) throw new InvalidDataException("The combined database commit is missing its database or CSV backup.");
        Dictionary<string, object> database = ObjectDictionary(envelope["database"]);
        string csv = Convert.ToString(envelope["csv"], CultureInfo.InvariantCulture) ?? "";
        byte[] csvBytes = Encoding.UTF8.GetBytes(csv);
        if (csvBytes.LongLength > ManifestLimit) throw new InvalidDataException("The CSV backup exceeds the 50 MB safety limit.");
        var timer = Stopwatch.StartNew();Dictionary<string, object> result = ObjectDictionary(json.DeserializeObject(SaveManifest(systemId, json.Serialize(database))));bool unchanged = result.ContainsKey("unchanged") && Convert.ToBoolean(result["unchanged"], CultureInfo.InvariantCulture);
        string csvPath = Path.Combine(SupportDirectory(Root(systemId), "backup"), "user-tracker-" + DateTime.UtcNow.ToString("yyyy-MM-dd") + ".csv");bool csvUnchanged = unchanged && File.Exists(csvPath) && new FileInfo(csvPath).Length == csvBytes.LongLength;
        if (!csvUnchanged) QueueBackup(systemId, null, csvBytes);
        string queuedAt = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);result["csvSaved"] = csvUnchanged ? File.GetLastWriteTimeUtc(csvPath).ToString("o", CultureInfo.InvariantCulture) : queuedAt;result["csvUnchanged"] = csvUnchanged;result["backupPending"] = !unchanged || !csvUnchanged;result["backupQueuedAt"] = queuedAt;result["unchanged"] = unchanged && csvUnchanged;timer.Stop();result["commitDurationMs"] = timer.ElapsedMilliseconds;
        return json.Serialize(result);
    }

    public string LocalWorkspaceInfo(string systemId)
    {
        lock (RootLock(systemId))
        {
            string workspaceRoot = LocalWorkspaceRoot(systemId);RecoverTransactions(workspaceRoot);MigrateLegacyRetainedEvidence(systemId, workspaceRoot);string manifestPath = LocalWorkspaceManifestPath(workspaceRoot);LocalWorkspaceState state = ReadLocalWorkspaceState(workspaceRoot);
            return json.Serialize(new Dictionary<string, object> { { "path", workspaceRoot }, { "initialized", state != null && File.Exists(manifestPath) }, { "dirty", state != null && state.Dirty }, { "baseSharedSha256", state == null ? "" : state.BaseSharedSha256 }, { "savedAtUtc", state == null ? "" : state.SavedAtUtc } });
        }
    }

    public string LocalWorkspacePath(string systemId)
    {
        lock (RootLock(systemId)) { string path = LocalWorkspaceRoot(systemId);Directory.CreateDirectory(Path.Combine(path, "Organizations"));ExposeLocalWorkspace(systemId, path);return path; }
    }

    public string PublishWorkspace(string systemId, byte[] bytes)
    {
        if (bytes == null || bytes.LongLength <= 0 || bytes.LongLength > ManifestLimit * 2) throw new InvalidDataException("The combined database commit is empty or exceeds the 100 MB safety limit.");
        Dictionary<string, object> requestEnvelope;
        try { requestEnvelope = ObjectDictionary(json.DeserializeObject(Encoding.UTF8.GetString(bytes))); }
        catch (Exception) { throw new InvalidDataException("The combined database commit is invalid JSON."); }
        if (!requestEnvelope.ContainsKey("database") || !requestEnvelope.ContainsKey("csv")) throw new InvalidDataException("The combined database commit is missing its database or CSV backup.");
        Dictionary<string, object> requestedDatabase = ObjectDictionary(requestEnvelope["database"]);ValidateDatabaseObject(requestedDatabase);
        string requestedStateHash = StateHash(requestedDatabase), initialWorkspaceRoot = LocalWorkspaceRoot(systemId);bool recoverUnindexedLocalEvidence = !File.Exists(SystemFile(initialWorkspaceRoot, LocalWorkspaceEvidenceRecoveryMarkerFilename));
        LocalWorkspaceState initialState = ReadLocalWorkspaceState(initialWorkspaceRoot);bool metadataCurrent = initialState != null && IsSha256(initialState.DatabaseStateHash) && initialState.PendingEvidenceCount >= 0 && !recoverUnindexedLocalEvidence;string initialDatabaseHash = metadataCurrent ? initialState.DatabaseStateHash : null;
        if (!metadataCurrent) try { initialDatabaseHash = StateHash(ReadLocalWorkspaceDatabase(initialWorkspaceRoot)); } catch { }
        bool databaseChangePending = initialState == null || initialState.Dirty || !String.Equals(initialDatabaseHash, requestedStateHash, StringComparison.OrdinalIgnoreCase);
        bool pendingEvidence = metadataCurrent ? initialState.PendingEvidenceCount > 0 : ReadLocalEvidenceMap(systemId).Values.Any(item => Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture));
        bool interruptedPublication = File.Exists(Path.Combine(initialWorkspaceRoot, SystemDirectoryName, LocalWorkspacePublicationFilename));
        bool interruptedFileOperation = File.Exists(StorageTransactionPendingPath(initialWorkspaceRoot));
        LocalWorkspaceReviewToken workspaceReview = BeginLocalWorkspaceReview(systemId, initialWorkspaceRoot);
        bool unindexedAssociatedEvidence = !recoverUnindexedLocalEvidence && workspaceReview.Required && HasUnindexedAssociatedLocalEvidence(initialWorkspaceRoot, requestedDatabase);
        bool evidenceFastPath = !recoverUnindexedLocalEvidence && !pendingEvidence && !interruptedPublication && !interruptedFileOperation && !unindexedAssociatedEvidence;
        if (!databaseChangePending && evidenceFastPath)
        {
            CompleteLocalWorkspaceReview(workspaceReview);
            string unchangedAt = initialState == null || String.IsNullOrWhiteSpace(initialState.SavedAtUtc) ? DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) : initialState.SavedAtUtc;
            return json.Serialize(new Dictionary<string, object> { { "saved", unchangedAt }, { "backup", initialState == null ? unchangedAt : initialState.PulledAtUtc ?? unchangedAt }, { "unchanged", true }, { "noChanges", true }, { "evidenceFastPath", true }, { "stateHash", requestedStateHash }, { "localWorkspace", true }, { "sharedPublished", false }, { "publishedFiles", 0 }, { "completedFiles", 0 }, { "compressedForPublication", 0 }, { "deferredLocalPdfs", 0 }, { "reusedFiles", 0 }, { "archivedConflicts", 0 }, { "completionErrors", new string[0] }, { "manifest", requestedDatabase }, { "manifestSha256", initialState == null ? AbsentSharedManifestHash : initialState.BaseSharedSha256 } });
        }
        var hashCache = new PublicationHashCache();var preparationWarnings = new List<string>();var isolatedEvidenceFilenames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        int compressedForPublication = 0;Dictionary<string, string> renamedPdfs = evidenceFastPath ? new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) : PrepareLocalPublicationEvidence(systemId, requestedDatabase, hashCache, preparationWarnings, isolatedEvidenceFilenames, out compressedForPublication);
        requestEnvelope["csv"] = PublicationCsvFilenames(Convert.ToString(requestEnvelope["csv"], CultureInfo.InvariantCulture) ?? "", renamedPdfs, isolatedEvidenceFilenames);
        bytes = Encoding.UTF8.GetBytes(json.Serialize(requestEnvelope));requestedStateHash = StateHash(requestedDatabase);
        // Save locally before touching the share. A failed publication always remains
        // resumable from the protected local database and publication journal.
        SaveSystemState(systemId, bytes);
        lock (RootLock(systemId))
        {
            string sharedRoot = Root(systemId), workspaceRoot = LocalWorkspaceRoot(systemId), sharedManifest = SystemFile(sharedRoot, ManifestFilename);RecoverTransactions(workspaceRoot);MigrateLegacyRetainedEvidence(systemId, workspaceRoot);LocalWorkspaceState state = ReadLocalWorkspaceState(workspaceRoot);
            if (state == null) throw new InvalidDataException("The local workspace state is missing.");
            string currentSharedHash = File.Exists(sharedManifest) ? ReadManifestChecksumHash(sharedManifest, false) : AbsentSharedManifestHash;
            string localOrganizations = Path.Combine(workspaceRoot, "Organizations"), sharedOrganizations = Path.Combine(sharedRoot, "Organizations");Directory.CreateDirectory(sharedOrganizations);
            var staged = new List<PublicationEvidence>();var localEvidence = evidenceFastPath && !databaseChangePending ? new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase) : ReadLocalEvidenceMap(systemId);var mappedLocalSources = new HashSet<string>(localEvidence.Values.Select(item => Path.Combine(workspaceRoot, Convert.ToString(item["localPath"], CultureInfo.InvariantCulture).Replace('/', Path.DirectorySeparatorChar))), StringComparer.OrdinalIgnoreCase);int deferredLocalPdfs = 0;
            var associatedPaths = new HashSet<string>(ObjectArray(requestedDatabase["users"]).SelectMany(value => ObjectArray(ObjectDictionary(value)["artifacts"])).Select(value => ObjectDictionary(value)).Where(item => item.ContainsKey("path")).Select(item => Convert.ToString(item["path"], CultureInfo.InvariantCulture).Replace('\\', '/')), StringComparer.OrdinalIgnoreCase);
            foreach (Dictionary<string, object> item in localEvidence.Values.Where(item => Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture)))
            {
                string relative = Convert.ToString(item["destination"], CultureInfo.InvariantCulture), originalRelative = relative, source = SafeRelativePath(workspaceRoot, Convert.ToString(item["localPath"], CultureInfo.InvariantCulture)), hash = Convert.ToString(item["sha256"], CultureInfo.InvariantCulture);
                if (IsFinalCompleteLocalEvidencePath(workspaceRoot, source)) { preparationWarnings.Add(Path.GetFileName(source) + ": the local Complete copy was excluded from publication. Move it to the organization root only when an intentional new submission is required.");continue; }
                if (!source.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) { if (associatedPaths.Contains(relative)) throw new InvalidDataException("A locally associated evidence PDF must be compressed before publication: " + Path.GetFileName(source));deferredLocalPdfs++;continue; }
                if (!String.Equals(hashCache.Container(source), hash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A locally prepared evidence file changed before publication. The local session was preserved.");
                relative = CanonicalPublicationRelative(requestedDatabase, relative, Path.GetFileName(source));
                PublicationEvidence publication = PreparePublicationDestination(sharedRoot, source, relative, hash, hashCache);publication.OriginalRelative = originalRelative;staged.Add(publication);
            }
            // The protected evidence map is authoritative during routine commits.
            // A full tree enumeration is retained only for one-time recovery of a
            // workspace created before that map existed.
            if (recoverUnindexedLocalEvidence && Directory.Exists(localOrganizations))
            {
                foreach (string localFile in Directory.EnumerateFiles(localOrganizations, "*", SearchOption.AllDirectories).ToArray())
                {
                    if (mappedLocalSources.Contains(localFile)) continue;
                    string relative = Relative(workspaceRoot, localFile).Replace(Path.DirectorySeparatorChar, '/');string[] segments = relative.Split('/');
                    if (segments.Any(segment => IsIncomingStorageDirectory(segment) || IsReworkStorageDirectory(segment) || segment.EndsWith(" Complete", StringComparison.OrdinalIgnoreCase) || String.Equals(segment, "Complete", StringComparison.OrdinalIgnoreCase))) continue;
                    if (!localFile.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) && !localFile.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) continue;
                    if (localFile.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) { if (associatedPaths.Contains(relative)) throw new InvalidDataException("A locally associated evidence PDF must be compressed before publication: " + Path.GetFileName(localFile));deferredLocalPdfs++;continue; }
                    try { relative = CanonicalPublicationRelative(requestedDatabase, relative, Path.GetFileName(localFile)); }
                    catch (InvalidDataException error) { preparationWarnings.Add(Path.GetFileName(localFile) + ": " + CleanLine(error.Message, 240));continue; }
                    string sourceHash = hashCache.Container(localFile);
                    if (!IsSha256(sourceHash)) throw new IOException("A locally staged evidence file failed SHA-256 verification before publication.");
                    staged.Add(PreparePublicationDestination(sharedRoot, localFile, relative, sourceHash, hashCache));
                }
            }

            // Reconcile stale browser requests from the protected local receipt as
            // well as this publication's plan. Local and shared ZIP hashes may
            // differ even when their validated PDF payloads are identical.
            var reconciledNames = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var references = localEvidence.Values.Where(item => !Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture) && item.ContainsKey("publishedSha256")).Select(item => new PublicationEvidence { OriginalRelative = item.ContainsKey("publicationSourceDestination") ? Convert.ToString(item["publicationSourceDestination"], CultureInfo.InvariantCulture) : Convert.ToString(item["destination"], CultureInfo.InvariantCulture), Relative = Convert.ToString(item["destination"], CultureInfo.InvariantCulture), SourceSha256 = Convert.ToString(item["sha256"], CultureInfo.InvariantCulture), Sha256 = Convert.ToString(item["publishedSha256"], CultureInfo.InvariantCulture), PdfSha256 = Convert.ToString(item["pdfSha256"], CultureInfo.InvariantCulture) }).Concat(staged).ToArray();
            ReconcilePublicationReferences(requestedDatabase, references, reconciledNames);
            requestEnvelope["csv"] = PublicationCsvFilenames(Convert.ToString(requestEnvelope["csv"], CultureInfo.InvariantCulture) ?? "", reconciledNames, isolatedEvidenceFilenames);
            bytes = Encoding.UTF8.GetBytes(json.Serialize(requestEnvelope));requestedStateHash = StateHash(requestedDatabase);SaveSystemState(systemId, bytes);
            bool manifestAlreadyCommitted = false;
            if (!String.Equals(currentSharedHash, state.BaseSharedSha256, StringComparison.OrdinalIgnoreCase))
            {
                string currentSharedText = ReadManifest(systemId);Dictionary<string, object> currentSharedDatabase = currentSharedText == null ? null : ValidateDatabase(currentSharedText);
                manifestAlreadyCommitted = currentSharedDatabase != null && String.Equals(StateHash(currentSharedDatabase), requestedStateHash, StringComparison.OrdinalIgnoreCase);
                if (!manifestAlreadyCommitted) throw new InvalidDataException("The shared master database changed during this session. No local records were published. Reopen the system and reconcile the newer shared copy before retrying.");
            }
            WritePublicationJournal(workspaceRoot, "prepared", state.BaseSharedSha256, requestedStateHash, staged, 0);
            int copied = 0;var successfulPublications = new List<PublicationEvidence>();var publicationFailures = new List<string>();
            // Transfer and verify evidence first. The shared JSON remains the commit record.
            foreach (PublicationEvidence item in staged)
            {
                try
                {
                    TransferPublicationEvidence(item, hashCache);
                    copied++;successfulPublications.Add(item);WritePublicationJournal(workspaceRoot, "evidence-copy", state.BaseSharedSha256, requestedStateHash, staged, copied);FailAfter("publication-evidence-copy");
                }
                catch (Exception error)
                {
                    string organization = PublicationOrganization(item.Relative), detail = organization + ": " + Path.GetFileName(item.Relative) + " — " + CleanLine(error.Message, 300);publicationFailures.Add(detail);QueueRecoveryFileFailure(systemId, item.OperationKey, organization, detail);
                }
            }

            preparationWarnings.AddRange(RecordPublishedEvidence(sharedRoot, successfulPublications, requestedDatabase));
            if (publicationFailures.Count > 0) throw new IOException(publicationFailures.Count.ToString(CultureInfo.InvariantCulture) + " organization-scoped evidence publication action(s) failed while independent files continued: " + String.Join("; ", publicationFailures.Take(20)));
            WritePublicationJournal(workspaceRoot, "evidence-verified", state.BaseSharedSha256, requestedStateHash, staged, copied);
            string resultText = manifestAlreadyCommitted ? json.Serialize(new Dictionary<string, object> { { "saved", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "unchanged", true }, { "stateHash", requestedStateHash } }) : SaveSharedSystemState(systemId, bytes);
            string publishedHash = ReadManifestChecksumHash(sharedManifest, false), now = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);WritePublicationJournal(workspaceRoot, "manifest-committed", state.BaseSharedSha256, requestedStateHash, staged, copied);
            FailAfter("publication-manifest-committed");
            WriteLocalWorkspaceState(workspaceRoot, new LocalWorkspaceState { BaseSharedSha256 = publishedHash, DatabaseStateHash = requestedStateHash, PendingEvidenceCount = localEvidence.Values.Count(item => Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture)), Dirty = false, PulledAtUtc = now, SavedAtUtc = now });
            WriteLocalWorkspaceBaseDatabase(workspaceRoot, ObjectDictionary(json.DeserializeObject(json.Serialize(requestedDatabase))), publishedHash);
            var completionErrors = new List<string>(preparationWarnings);int completedFiles = 0, finalizationProcessed = 0;
            foreach (PublicationEvidence item in staged)
            {
                try
                {
                    if (!File.Exists(item.Source)) throw new FileNotFoundException("The verified local publication copy was no longer available for transfer to Complete.", item.Source);
                    string relative = Relative(workspaceRoot, item.Source);string[] parts = relative.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length < 3 || !String.Equals(parts[0], "Organizations", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The verified local publication copy was outside its organization workspace and could not be transferred to Complete.");
                    string organization = parts[1], completeRoot = Path.Combine(workspaceRoot, "Organizations", organization, SafePart(organization, 80) + " Complete"), completeDirectory = completeRoot;Directory.CreateDirectory(completeDirectory);
                    string completed = String.Equals(Path.GetDirectoryName(Path.GetFullPath(item.Source)), Path.GetFullPath(completeDirectory).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar), StringComparison.OrdinalIgnoreCase) ? item.Source : UniqueDestination(completeDirectory, Path.GetFileName(item.Source));
                    bool moved = !String.Equals(item.Source, completed, StringComparison.OrdinalIgnoreCase);if (moved) File.Move(item.Source, completed);
                    Dictionary<string, object> originalEntry, resolvedEntry;bool hadOriginal = localEvidence.TryGetValue(item.OriginalRelative, out originalEntry), hadResolved = localEvidence.TryGetValue(item.Relative, out resolvedEntry);
                    try { localEvidence.Remove(item.OriginalRelative);localEvidence[item.Relative] = new Dictionary<string, object> { { "destination", item.Relative }, { "localPath", Relative(workspaceRoot, completed).Replace(Path.DirectorySeparatorChar, '/') }, { "sha256", item.SourceSha256 }, { "publishedSha256", item.Sha256 }, { "pdfSha256", item.PdfSha256 }, { "publicationSourceDestination", item.OriginalRelative }, { "pending", false } };WriteLocalEvidenceMap(systemId, localEvidence); }
                    catch { localEvidence.Remove(item.Relative);if (hadResolved) localEvidence[item.Relative] = resolvedEntry;if (hadOriginal) localEvidence[item.OriginalRelative] = originalEntry;if (moved && File.Exists(completed) && !File.Exists(item.Source)) File.Move(completed, item.Source);throw; }completedFiles++;
                    try { completedFiles += MoveEquivalentCommittedIntakeCopies(workspaceRoot, organization, Path.GetFileName(item.Source), item.PdfSha256, completeDirectory); }
                    catch (Exception duplicateError) { completionErrors.Add(Path.GetFileName(item.Source) + ": the committed file moved to Complete, but an equivalent intake copy could not be moved: " + CleanLine(duplicateError.Message, 220)); }
                    string pendingDirectory = Path.Combine(completeRoot, PendingUploadDirectoryName);try { if (Directory.Exists(pendingDirectory) && !Directory.EnumerateFileSystemEntries(pendingDirectory).Any()) Directory.Delete(pendingDirectory); } catch { }
                }
                catch (Exception error) { completionErrors.Add(Path.GetFileName(item.Source) + ": " + CleanLine(error.Message, 240)); }
                finally { finalizationProcessed++;WriteLivePublicationProgress(workspaceRoot, "local-completion", requestedStateHash, staged, finalizationProcessed, Path.GetFileName(item.Relative)); }
            }
            int remainingPendingEvidence = localEvidence.Values.Count(item => Convert.ToBoolean(item["pending"], CultureInfo.InvariantCulture));
            WriteLocalWorkspaceState(workspaceRoot, new LocalWorkspaceState { BaseSharedSha256 = publishedHash, DatabaseStateHash = requestedStateHash, PendingEvidenceCount = remainingPendingEvidence, Dirty = false, PulledAtUtc = now, SavedAtUtc = now });
            if (recoverUnindexedLocalEvidence) AtomicWrite(SystemFile(workspaceRoot, LocalWorkspaceEvidenceRecoveryMarkerFilename), Encoding.ASCII.GetBytes("2" + Environment.NewLine));
            DeletePublicationJournal(workspaceRoot);
            CompleteLocalWorkspaceReview(workspaceReview);Dictionary<string, object> result = ObjectDictionary(json.DeserializeObject(resultText));result["localWorkspace"] = true;result["sharedPublished"] = true;result["evidenceFastPath"] = evidenceFastPath;result["noChanges"] = false;result["stateHash"] = requestedStateHash;result["publishedFiles"] = staged.Count;result["reusedFiles"] = staged.Count(item => item.Reused);result["archivedConflicts"] = staged.Count(item => !String.Equals(item.Relative, item.OriginalRelative, StringComparison.OrdinalIgnoreCase));result["deferredLocalPdfs"] = deferredLocalPdfs;result["compressedForPublication"] = compressedForPublication;result["manifest"] = requestedDatabase;result["completedFiles"] = completedFiles;result["completionErrors"] = completionErrors.ToArray();result["workspacePath"] = workspaceRoot;result["manifestSha256"] = publishedHash;
            return json.Serialize(result);
        }
    }

    private PublicationEvidence PreparePublicationDestination(string sharedRoot, string source, string relative, string sourceHash, PublicationHashCache hashCache)
    {
        string[] publicationParts = (relative ?? "").Replace('\\', '/').Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
        if (publicationParts.Length == 3 && String.Equals(publicationParts[0], "Organizations", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Evidence cannot be published at an organization root. Associate it with a user and document type through Sync so it can be routed directly to its final shared folder.");
        string validationError;
        if (!TryValidateEvidenceFile(source, out validationError)) throw new InvalidDataException("A locally staged publication ZIP failed validation: " + validationError);
        var item = new PublicationEvidence { Source = source, OriginalRelative = relative, Relative = relative, Destination = SafeRelativePath(sharedRoot, relative), SourceSha256 = sourceHash, Sha256 = sourceHash, PdfSha256 = hashCache.Pdf(source) };
        item.OperationKey = Sha256("publish-file-v1\n" + item.Relative.ToUpperInvariant() + "\n" + item.SourceSha256.ToLowerInvariant() + "\n" + item.PdfSha256.ToLowerInvariant());
        if (TryReusePublicationDestination(item, hashCache)) return item;
        string filename = Path.GetFileName(relative), extension = filename.EndsWith(".pdf.zip", StringComparison.OrdinalIgnoreCase) ? ".pdf.zip" : ".zip", stem = filename.Substring(0, filename.Length - extension.Length), directory = Path.GetDirectoryName(item.Destination);
        stem = ConflictSuffix.Replace(stem, "");
        foreach (int hashLength in new[] { 8, 16, 32, 64 })
        {
            string conflict = FitFilenameForDirectory(directory, stem + "_CONFLICT_" + item.PdfSha256.Substring(0, hashLength).ToUpperInvariant() + extension, extension);
            item.Destination = SafeRelativePath(sharedRoot, Path.Combine(Path.GetDirectoryName(relative), conflict));item.Relative = Relative(sharedRoot, item.Destination).Replace(Path.DirectorySeparatorChar, '/');
            if (TryReusePublicationDestination(item, hashCache)) return item;
        }
        for (int index = 2; index <= 100; index++)
        {
            string conflict = FitFilenameForDirectory(directory, stem + "_CONFLICT_" + item.PdfSha256.ToUpperInvariant() + "_" + index.ToString(CultureInfo.InvariantCulture) + extension, extension);
            item.Destination = SafeRelativePath(sharedRoot, Path.Combine(Path.GetDirectoryName(relative), conflict));item.Relative = Relative(sharedRoot, item.Destination).Replace(Path.DirectorySeparatorChar, '/');
            if (TryReusePublicationDestination(item, hashCache)) return item;
        }
        throw new IOException("The destination folder contains too many conflicting copies of " + Path.GetFileName(relative) + ". All copies were preserved for review.");
    }

    private bool TryReusePublicationDestination(PublicationEvidence item, PublicationHashCache hashCache)
    {
        if (!File.Exists(item.Destination)) return true;
        string sharedHash = hashCache.Container(item.Destination), validationError;
        if (!IsSha256(sharedHash)) return false;
        if (!String.Equals(sharedHash, item.SourceSha256, StringComparison.OrdinalIgnoreCase))
        {
            if (!TryValidateEvidenceFile(item.Destination, out validationError)) return false;
            if (!String.Equals(hashCache.Pdf(item.Destination), item.PdfSha256, StringComparison.OrdinalIgnoreCase)) return false;
        }
        item.Sha256 = sharedHash;item.Reused = true;return true;
    }

    private static void ReconcilePublicationReferences(Dictionary<string, object> database, PublicationEvidence[] evidence, Dictionary<string, string> renamed)
    {
        var byPath = new Dictionary<string, List<PublicationEvidence>>(StringComparer.OrdinalIgnoreCase);
        foreach (PublicationEvidence item in evidence)
        {
            foreach (string key in new[] { item.OriginalRelative, item.Relative }.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                List<PublicationEvidence> items;if (!byPath.TryGetValue(key, out items)) { items = new List<PublicationEvidence>();byPath[key] = items; }items.Add(item);
            }
        }
        foreach (object userValue in ObjectArray(database["users"]))
        {
            Dictionary<string, object> user = ObjectDictionary(userValue);
            foreach (object artifactValue in ObjectArray(user["artifacts"]))
            {
                Dictionary<string, object> artifact = ObjectDictionary(artifactValue);string filename = Convert.ToString(artifact["filename"], CultureInfo.InvariantCulture), path = artifact.ContainsKey("path") ? Convert.ToString(artifact["path"], CultureInfo.InvariantCulture).Replace('\\', '/') : "";
                if (String.IsNullOrWhiteSpace(path)) path = Path.Combine("Organizations", ValidOrganizationName(Convert.ToString(user["organization"], CultureInfo.InvariantCulture)), OrganizationArtifactStorageFolder(ArtifactStorageFolder(Convert.ToString(artifact["kind"], CultureInfo.InvariantCulture)), Convert.ToString(user["organization"], CultureInfo.InvariantCulture)), filename).Replace(Path.DirectorySeparatorChar, '/');
                List<PublicationEvidence> matches;if (!byPath.TryGetValue(path, out matches) && !(filename.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) && byPath.TryGetValue(path + ".zip", out matches))) continue;
                string expected = artifact.ContainsKey("sha256") ? Convert.ToString(artifact["sha256"], CultureInfo.InvariantCulture) : "";
                PublicationEvidence match = matches.LastOrDefault(item => String.Equals(expected, item.SourceSha256, StringComparison.OrdinalIgnoreCase) || String.Equals(expected, item.Sha256, StringComparison.OrdinalIgnoreCase) || filename.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) && String.Equals(expected, item.PdfSha256, StringComparison.OrdinalIgnoreCase) || !IsSha256(expected));
                if (match == null) { if (matches.Any(item => item.Source != null)) throw new InvalidDataException("A recorded local ZIP changed before publication: " + filename);continue; }
                string resolvedName = Path.GetFileName(match.Relative);artifact["filename"] = resolvedName;artifact["path"] = match.Relative;artifact["sha256"] = match.Sha256;if (!String.Equals(filename, resolvedName, StringComparison.Ordinal)) renamed[filename] = resolvedName;
            }
        }
    }

    public string ListBackups(string systemId, string logicalSystemId)
    {
        ValidateSystemId(logicalSystemId);
        string directory = SupportDirectory(Root(systemId), "backup");
        var output = new List<Dictionary<string, object>>();
        if (!Directory.Exists(directory)) return "[]";
        foreach (string path in SnapshotPaths(directory).Take(SnapshotLimit))
        {
            try
            {
                Dictionary<string, object> envelope = VerifySnapshot(path);
                Dictionary<string, object> database = ObjectDictionary(envelope["database"]);
                object[] systems = ObjectArray(database["systems"]), users = ObjectArray(database["users"]);
                Dictionary<string, object> system = systems.Length > 0 ? ObjectDictionary(systems[0]) : null;
                if (system == null || !String.Equals(Convert.ToString(system["id"]), logicalSystemId, StringComparison.Ordinal)) throw new InvalidDataException("The snapshot belongs to a different information system.");
                output.Add(new Dictionary<string, object> { { "filename", Path.GetFileName(path) }, { "created", Convert.ToString(envelope["created"]) }, { "systemName", Convert.ToString(system["name"]) }, { "userCount", users.Length }, { "valid", true } });
            }
            catch (Exception ex)
            {
                output.Add(new Dictionary<string, object> { { "filename", Path.GetFileName(path) }, { "valid", false }, { "error", CleanLine(ex.Message, 300) } });
            }
        }
        return json.Serialize(output);
    }

    public string Restore(string systemId, string logicalSystemId, string filename)
    {
        ValidateSystemId(logicalSystemId);
        string directory = SupportDirectory(Root(systemId), "backup"), path = SafeBackupPath(directory, filename);
        lock (RootLock(systemId))
        {
            Dictionary<string, object> envelope = VerifySnapshot(path), restored = ObjectDictionary(envelope["database"]);
            ValidateDatabaseObject(restored);
            object[] systems = ObjectArray(restored["systems"]);
            if (systems.Length != 1 || !String.Equals(Convert.ToString(ObjectDictionary(systems[0])["id"]), logicalSystemId, StringComparison.Ordinal)) throw new InvalidDataException("The backup does not match the selected information system.");
            string manifestPath = SystemFile(Root(systemId), ManifestFilename);
            if (File.Exists(manifestPath))
            {
                string catalogHash;Dictionary<string, object> current = ReadManifestFullyVerified(Root(systemId), manifestPath, true, out catalogHash);
                CreateSnapshot(directory, current, true);
            }
            string now = DateTime.UtcNow.ToString("o");
            restored["updated"] = now;
            string restoredText = json.Serialize(restored);
            HashSet<string> activeShardFiles;byte[] restoredBytes = BuildShardedManifest(Root(systemId), restored, now, out activeShardFiles);
            string destinationHash = Sha256Bytes(restoredBytes), transaction = BeginTransaction(Root(systemId), "manifest-write", manifestPath, manifestPath, TryFileHash(manifestPath), destinationHash);
            try { AtomicWrite(manifestPath, restoredBytes);FailAfter("manifest-write-before-checksum");WriteManifestChecksum(manifestPath, destinationHash);SaveLocalManifestCache(Root(systemId), restoredText, destinationHash);CompleteTransaction(transaction);PruneManifestShardFiles(Root(systemId),activeShardFiles); }
            catch { if (!String.Equals(TryFileHash(manifestPath), destinationHash, StringComparison.OrdinalIgnoreCase)) CompleteTransaction(transaction);throw; }
            CreateSnapshot(directory, restored, true);
            return restoredText;
        }
    }

    public string RestoreDrill(string systemId, string logicalSystemId, string filename)
    {
        ValidateSystemId(logicalSystemId);
        string directory = SupportDirectory(Root(systemId), "backup"), path = SafeBackupPath(directory, filename);
        lock (RootLock(systemId))
        {
            Dictionary<string, object> envelope = VerifySnapshot(path), database = ObjectDictionary(envelope["database"]);
            ValidateDatabaseObject(database);
            object[] systems = ObjectArray(database["systems"]), users = ObjectArray(database["users"]);
            if (systems.Length != 1 || !String.Equals(Convert.ToString(ObjectDictionary(systems[0])["id"]), logicalSystemId, StringComparison.Ordinal)) throw new InvalidDataException("The backup does not match the selected information system.");
            string roundTrip = json.Serialize(database);
            Dictionary<string, object> reconstructed = ValidateDatabase(roundTrip);
            if (!String.Equals(StateHash(reconstructed), Convert.ToString(envelope["contentHash"], CultureInfo.InvariantCulture), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The restore drill reconstructed records with an unexpected content hash.");
            Dictionary<string, object> system = ObjectDictionary(systems[0]);
            return json.Serialize(new Dictionary<string, object> { { "healthy", true }, { "filename", Path.GetFileName(path) }, { "created", Convert.ToString(envelope["created"], CultureInfo.InvariantCulture) }, { "systemName", Convert.ToString(system["name"], CultureInfo.InvariantCulture) }, { "userCount", users.Length }, { "contentHash", Convert.ToString(envelope["contentHash"], CultureInfo.InvariantCulture) }, { "testedAtUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "nonDestructive", true } });
        }
    }

    public string VerifyLatest(string systemId, string logicalSystemId, bool startup = false)
    {
        ValidateSystemId(logicalSystemId);
        string manifestPath = SystemFile(Root(systemId), ManifestFilename), directory = SupportDirectory(Root(systemId), "backup");
        if (!File.Exists(manifestPath)) throw new FileNotFoundException("The current database manifest is missing.");
        string fullyVerifiedCatalogHash;Dictionary<string, object> manifestDatabase = ReadManifestFullyVerified(Root(systemId), manifestPath, true, out fullyVerifiedCatalogHash);
        AuditState audit = startup ? VerifyAuditChainForStartup(SupportDirectory(Root(systemId), "Audit Logs")) : VerifyAuditChain(SupportDirectory(Root(systemId), "Audit Logs"));
        bool checksumInitialized = false;
        string manifestSha256;
        if (File.Exists(manifestPath + ".sha256")) manifestSha256 = VerifyManifestChecksum(manifestPath, false);
        else { manifestSha256 = null; }
        string latest;Dictionary<string, object> envelope;var rejectedBackups = new List<string>();
        bool hasVerifiedBackup = TryLatestVerifiedSnapshot(directory, logicalSystemId, out latest, out envelope, rejectedBackups), backupRebuilt = false;
        if (!hasVerifiedBackup && manifestSha256 != null)
        {
            CreateSnapshot(directory, manifestDatabase, true);
            backupRebuilt = true;
            if (!TryLatestVerifiedSnapshot(directory, logicalSystemId, out latest, out envelope, rejectedBackups)) throw new InvalidDataException("A replacement backup could not be verified after the live database and audit chain passed integrity checks.");
        }
        if (!hasVerifiedBackup && !backupRebuilt && manifestSha256 == null) throw new FileNotFoundException("No verified backup snapshot is available. The live database checksum cannot be initialized safely without a matching verified backup.");
        Dictionary<string, object> database = ObjectDictionary(envelope["database"]);
        if (manifestSha256 == null)
        {
            if (!String.Equals(StateHash(manifestDatabase), StateHash(database), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The live database has no integrity checksum and does not match the newest verified backup. Full Access is blocked until an operator restores a verified backup.");
            manifestSha256 = fullyVerifiedCatalogHash;
            WriteManifestChecksum(manifestPath, manifestSha256);
            checksumInitialized = true;
        }
        // Reuse this fully verified database in the browser instead of forcing a second
        // catalog-and-shard read across a slow SMB/VPN connection. Full Access also uses
        // a checksum-protected local working database so routine edits do not touch SMB.
        SaveLocalManifestCache(Root(systemId), json.Serialize(manifestDatabase), manifestSha256);
        string workspaceRoot = LocalWorkspaceRoot(systemId);LocalWorkspaceState workspaceState = ReadLocalWorkspaceState(workspaceRoot);bool workspaceResumed = false, workspaceRebased = false;
        if (workspaceState != null && workspaceState.Dirty)
        {
            Dictionary<string, object> localDatabase = ReadLocalWorkspaceDatabase(workspaceRoot);
            if (!String.Equals(workspaceState.BaseSharedSha256, manifestSha256, StringComparison.OrdinalIgnoreCase))
            {
                Dictionary<string, object> baseDatabase;string baseSharedHash;
                if (!TryReadLocalWorkspaceBaseDatabase(workspaceRoot, out baseDatabase, out baseSharedHash) || !String.Equals(baseSharedHash, workspaceState.BaseSharedSha256, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The shared master database changed after this computer created its local working copy. The earlier workspace predates safe cross-computer reconciliation, so publishing remains blocked. Preserve or discard that local session before continuing.");
                Dictionary<string, object> latestSharedDatabase = ObjectDictionary(json.DeserializeObject(json.Serialize(manifestDatabase)));manifestDatabase = MergeLocalWorkspaceDatabase(baseDatabase, localDatabase, latestSharedDatabase);
                WriteLocalWorkspaceBaseDatabase(workspaceRoot, latestSharedDatabase, manifestSha256);
                WriteLocalWorkspaceDatabase(workspaceRoot, manifestDatabase, manifestSha256, true);workspaceRebased = true;
            }
            else manifestDatabase = localDatabase;
            workspaceResumed = true;
        }
        else { WriteLocalWorkspaceBaseDatabase(workspaceRoot, ObjectDictionary(json.DeserializeObject(json.Serialize(manifestDatabase))), manifestSha256);WriteLocalWorkspaceDatabase(workspaceRoot, manifestDatabase, manifestSha256, false); }
        string recoveryWarning = rejectedBackups.Count == 0 && !backupRebuilt ? "" : (backupRebuilt ? "The backup set contained no usable snapshot. A new verified backup was created from the checksum-verified live database after the audit chain passed." : rejectedBackups.Count.ToString(CultureInfo.InvariantCulture) + " newer or invalid backup snapshot(s) were skipped; the newest valid verified backup was used.");
        return json.Serialize(new Dictionary<string, object> { { "healthy", true }, { "saved", File.GetLastWriteTimeUtc(manifestPath).ToString("o") }, { "backup", Convert.ToString(envelope["created"]) }, { "filename", Path.GetFileName(latest) }, { "auditHealthy", true },{ "auditEntries", audit.Entries }, { "auditHeadHash", audit.HeadHash }, { "auditVerification", audit.Incremental ? "verified-checkpoint" : "full-chain" }, { "lastLogon", LastLogonResult(audit) }, { "manifestSha256", manifestSha256 }, { "checksumInitialized", checksumInitialized }, { "manifest", manifestDatabase }, { "localWorkspace", true }, { "workspacePath", workspaceRoot }, { "workspaceResumed", workspaceResumed }, { "workspaceRebased", workspaceRebased }, { "backupRecoveryWarning", recoveryWarning }, { "skippedBackupCount", rejectedBackups.Count }, { "backupRebuilt", backupRebuilt } });
    }

    public void FinalizeMappedBackups()
    {
        FlushDueBackups(true);
        string[] ids;
        lock (mapGate) ids = roots.Keys.ToArray();
        foreach (string id in ids)
        {
            lock (RootLock(id))
            {
                string root = Root(id), manifest = SystemFile(root, ManifestFilename);
                if (!File.Exists(manifest)) continue;
                VerifyManifestChecksum(manifest, true);
                string catalogHash;Dictionary<string, object> database = ReadManifestFullyVerified(root, manifest, true, out catalogHash);
                string backupDirectory = SupportDirectory(root, "backup");
                CreateSnapshot(backupDirectory, database, false);
            }
        }
    }

    public void FinalizePendingBackups()
    {
        // Shutdown only needs to force out state that changed during this session.
        // Re-reading and snapshotting every cached mapping turns a no-op exit into
        // multiple SMB/VPN round trips and was a major source of slow shutdowns.
        FlushDueBackups(true);
    }

    private void QueueBackup(string systemId, Dictionary<string, object> database, byte[] csvBytes)
    {
        lock (backupGate)
        {
            PendingBackupState pending;
            if (!pendingBackups.TryGetValue(systemId, out pending)) pending = new PendingBackupState { SystemId = systemId };
            if (database != null) pending.Database = database;
            if (csvBytes != null) pending.CsvBytes = csvBytes.ToArray();
            pending.QueuedUtc = DateTime.UtcNow;pending.FailureReported = false;
            pendingBackups[systemId] = pending;
        }
    }

    private void FlushDueBackups(bool force)
    {
        PendingBackupState[] due;
        lock (backupGate) due = pendingBackups.Values.Where(item => force || DateTime.UtcNow - item.QueuedUtc >= TimeSpan.FromSeconds(BackupCoalesceSeconds)).ToArray();
        foreach (PendingBackupState pending in due)
        {
            try
            {
                lock (RootLock(pending.SystemId))
                {
                    string root = Root(pending.SystemId), manifest = SystemFile(root, ManifestFilename);
                    Dictionary<string, object> database = pending.Database;
                    if (database == null && File.Exists(manifest)) { bool cacheHit;database = ValidateDatabase(ReadManifestOptimized(root, manifest, out cacheHit)); }
                    if (database != null) CreateSnapshot(SupportDirectory(root, "backup"), database, false);
                    if (pending.CsvBytes != null) SaveCsv(pending.SystemId, pending.CsvBytes);
                }
                lock (backupGate)
                {
                    PendingBackupState current;
                    if (pendingBackups.TryGetValue(pending.SystemId, out current) && Object.ReferenceEquals(current, pending)) pendingBackups.Remove(pending.SystemId);
                }
            }
            catch (Exception error) { if (!pending.FailureReported) { pending.FailureReported = true;try { StoreErrorReport(pending.SystemId, "error-report-" + DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) + ".txt", "A.U.D.I.T. Error Entry\r\nGeneration Time UTC: " + DateTime.UtcNow.ToString("o") + "\r\nContext: Deferred backup or CSV flush failure.\r\nDetails: " + error); } catch { } }if (force) throw; }
        }
    }

    private string Root(string systemId)
    {
        ValidateSystemId(systemId);
        lock (mapGate) { string root; if (roots.TryGetValue(systemId, out root)) return root; }
        throw new InvalidOperationException("Map the selected information system folder first.");
    }

    private void RememberLastSystem(string systemId)
    {
        lock (mapGate) lastSystemId = systemId;
        SaveMappingCache();
    }

    private void LoadMappingCache()
    {
        try
        {
            if (!File.Exists(mappingCachePath) || new FileInfo(mappingCachePath).Length > 1024 * 1024) return;
            Dictionary<string, object> value = ObjectDictionary(json.DeserializeObject(File.ReadAllText(mappingCachePath, Encoding.UTF8)));
            if (Convert.ToInt32(value["version"], CultureInfo.InvariantCulture) != MappingCacheVersion) return;
            object[] mappings = ObjectArray(value["mappings"]);
            if (mappings.Length > 1000) return;
            foreach (object item in mappings)
            {
                Dictionary<string, object> mapping = ObjectDictionary(item);
                string systemId = Convert.ToString(mapping["systemId"], CultureInfo.InvariantCulture), path = Convert.ToString(mapping["path"], CultureInfo.InvariantCulture);
                ValidateSystemId(systemId);
                if (String.IsNullOrWhiteSpace(path) || path.Length > 32767 || !Path.IsPathRooted(path)) continue;
                cachedRoots[systemId] = Path.GetFullPath(path);
            }
            string selected = value.ContainsKey("lastSystemId") ? Convert.ToString(value["lastSystemId"], CultureInfo.InvariantCulture) : "";
            if (!String.IsNullOrWhiteSpace(selected) && cachedRoots.ContainsKey(selected)) lastSystemId = selected;
        }
        catch { cachedRoots.Clear(); lastSystemId = null; }
    }

    private void SaveMappingCache()
    {
        try
        {
            KeyValuePair<string, string>[] mappings;
            string selected;
            lock (mapGate) { mappings = cachedRoots.ToArray(); selected = lastSystemId; }
            var items = mappings.Select(mapping => (object)new Dictionary<string, object> { { "systemId", mapping.Key }, { "path", mapping.Value } }).ToArray();
            var value = new Dictionary<string, object> { { "version", MappingCacheVersion }, { "lastSystemId", selected ?? "" }, { "mappings", items } };
            AtomicWrite(mappingCachePath, Encoding.UTF8.GetBytes(json.Serialize(value)));
        }
        catch { }
    }

    private object RootLock(string systemId) { lock (mapGate) { Root(systemId); return rootLocks[systemId]; } }
    private object LeaseLock(string systemId) { lock (mapGate) { Root(systemId); object gate;if (!leaseLocks.TryGetValue(systemId, out gate)) { gate = new object();leaseLocks[systemId] = gate; }return gate; } }
}
