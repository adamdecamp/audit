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


// The hash-chained audit log: appending, locking, checkpoints, signing key, anchors, and chain verification.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    public string VerifyAuditLogs(string systemId)
    {
        lock (RootLock(systemId))
        {
            string directory = SupportDirectory(Root(systemId), "Audit Logs");
            AuditState state = VerifyAuditChainWithRetry(directory);
            EnsureAuditAnchor(directory, state);SaveAuditCheckpoint(directory, state);
            return json.Serialize(new Dictionary<string, object> { { "healthy", true }, { "entries", state.Entries }, { "files", state.Files }, { "legacyFiles", state.LegacyFiles }, { "firstTimestamp", state.FirstTimestamp }, { "lastTimestamp", state.LastTimestamp }, { "headHash", state.HeadHash }, { "anchorHash", state.AnchorHash }, { "anchoredEntries", state.AnchoredEntries }, { "anchorAlgorithm", "RSA-SHA256" } });
        }
    }

    public string ReadAuditLogs(string systemId)
    {
        lock (RootLock(systemId))
        {
            string directory = SupportDirectory(Root(systemId), "Audit Logs");
            AuditState state = VerifyAuditChain(directory);
            EnsureAuditAnchor(directory, state);SaveAuditCheckpoint(directory, state);
            if (state.Recent.Count > 500) state.Recent.RemoveRange(0, state.Recent.Count - 500);
            state.Recent.Reverse();
            return json.Serialize(new Dictionary<string, object> { { "healthy", true }, { "entries", state.Entries }, { "files", state.Files }, { "legacyFiles", state.LegacyFiles }, { "firstTimestamp", state.FirstTimestamp }, { "lastTimestamp", state.LastTimestamp }, { "headHash", state.HeadHash }, { "anchorHash", state.AnchorHash }, { "anchoredEntries", state.AnchoredEntries }, { "anchorAlgorithm", "RSA-SHA256" }, { "recent", state.Recent } });
        }
    }

    public void AppendAudit(string systemId, string action)
    {
        AppendAuditBatch(systemId, new[] { action });
    }

    public void AppendAuditBatchJson(string systemId, string body)
    {
        object[] values;
        try { values = json.DeserializeObject(body) as object[]; }
        catch (Exception) { throw new InvalidDataException("The audit batch is not valid JSON."); }
        if (values == null) throw new InvalidDataException("The audit batch must be a JSON array.");
        var actions = new string[values.Length];
        for (int index = 0; index < values.Length; index++)
        {
            actions[index] = values[index] as string;
            if (actions[index] == null) throw new InvalidDataException("Every audit batch item must be text.");
        }
        AppendAuditBatch(systemId, actions);
    }

    public void AppendAuditBatch(string systemId, string[] actions)
    {
        if (actions == null || actions.Length == 0 || actions.Length > 10000) throw new InvalidDataException("The audit batch must contain between 1 and 10,000 actions.");
        lock (RootLock(systemId))
        {
            string directory = SupportDirectory(Root(systemId), "Audit Logs");
            using (FileStream auditLock = AcquireAuditFileLock(directory))
            {
            AuditState state = VerifyAuditChainIncrementalWithRetry(directory);
            EnsureAuditAnchor(directory, state);
            DateTimeOffset now = DateTimeOffset.UtcNow;
            if (state.LastInstant.HasValue && now < state.LastInstant.Value.Subtract(TimeSpan.FromSeconds(1))) throw new InvalidDataException("The system clock is earlier than the most recent audit entry.");
            if (state.LastInstant.HasValue && now <= state.LastInstant.Value) now = state.LastInstant.Value.AddTicks(1);
            string currentPath = null;
            var buffer = new StringBuilder();
            for (int index = 0; index < actions.Length; index++)
            {
                if (index > 0) now = now.AddTicks(1);
                string timestamp = now.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", CultureInfo.InvariantCulture), cleanAction = CleanLine(actions[index], 500);
                long sequence = checked(state.Entries + 1);
                string entryHash = AuditEntryHash(AuditVersion, sequence, timestamp, actor, cleanAction, state.HeadHash);
                var entry = new Dictionary<string, object> { { "version", AuditVersion }, { "sequence", sequence }, { "timestampUtc", timestamp }, { "actor", actor }, { "action", cleanAction }, { "previousHash", state.HeadHash }, { "entryHash", entryHash } };
                string path = Path.Combine(directory, "audit-" + now.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) + ".jsonl");
                if (currentPath != null && !String.Equals(currentPath, path, StringComparison.Ordinal))
                {
                    AppendAuditBytes(currentPath, Encoding.UTF8.GetBytes(buffer.ToString()));
                    buffer.Clear();
                }
                if (!String.Equals(currentPath, path, StringComparison.Ordinal) && !File.Exists(path)) state.Files++;
                currentPath = path;
                buffer.Append(json.Serialize(entry)).Append('\n');
                state.Entries = sequence;
                state.HeadHash = entryHash;
                state.LastInstant = now;
                state.LastTimestamp = timestamp;
                state.FirstTimestamp = state.FirstTimestamp ?? timestamp;
                TrackLogonActivity(state, actor, timestamp, cleanAction);
            }
            if (currentPath != null) AppendAuditBytes(currentPath, Encoding.UTF8.GetBytes(buffer.ToString()));
            AppendAuditAnchor(directory, state);
            SaveAuditCheckpoint(directory, state);
            }
        }
    }

    private static FileStream AcquireAuditFileLock(string directory)
    {
        string path = Path.Combine(directory, "audit-chain.lock");
        for (int attempt = 0; ; attempt++)
        {
            try { return OpenCompatibleFileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 4096); }
            catch (IOException)
            {
                if (attempt >= 100) throw new IOException("The audit chain is busy with another session. Retry after the other audit entry finishes.");
                Thread.Sleep(100);
            }
        }
    }

    private static void AppendAuditBytes(string path, byte[] bytes)
    {
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                long existingLength = File.Exists(path) ? new FileInfo(path).Length : 0L;
                if (existingLength + bytes.Length > AuditFileLimit) throw new InvalidDataException(Path.GetFileName(path) + " exceeds the audit-log size limit.");
                using (var stream = OpenCompatibleFileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read, 4096))
                {
                    stream.Write(bytes, 0, bytes.Length);
                    FlushCompatible(stream);
                }
                return;
            }
            catch (IOException)
            {
                if (attempt >= 2) throw;
                Thread.Sleep(75 * (attempt + 1));
            }
        }
    }

    private static byte[] AuditCheckpointEntropy() { return Encoding.UTF8.GetBytes("AUDIT verified audit checkpoint v1"); }

    private AuditState VerifyAuditChainIncrementalWithRetry(string directory)
    {
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                AuditState cached = ReadAuditCheckpoint(directory);
                if (cached != null) { cached.Incremental = true;return cached; }
                return VerifyAuditChain(directory);
            }
            catch (IOException) { if (attempt >= 2) throw;Thread.Sleep(75 * (attempt + 1)); }
        }
    }

    private void SaveAuditCheckpoint(string directory, AuditState state)
    {
        try
        {
            string root = Path.GetDirectoryName(Path.GetDirectoryName(directory));if (String.IsNullOrWhiteSpace(root)) return;
            string[] paths = Directory.Exists(directory) ? Directory.EnumerateFiles(directory, "audit-*.jsonl", SearchOption.TopDirectoryOnly).OrderBy(Path.GetFileName, StringComparer.Ordinal).ToArray() : new string[0];
            var files = new List<object>();foreach (string path in paths) { var info = new FileInfo(path);files.Add(new Dictionary<string, object> { { "name", info.Name }, { "length", info.Length }, { "modifiedUnixMs", new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds() } }); }
            var envelope = new Dictionary<string, object> { { "version", AuditCheckpointVersion }, { "verifiedAtUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "fullVerifiedAtUtc", state.Incremental ? state.FullVerifiedAtUtc ?? "" : DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "entries", state.Entries }, { "filesCount", state.Files }, { "legacyFiles", state.LegacyFiles }, { "headHash", state.HeadHash }, { "anchorHash", state.AnchorHash ?? AuditGenesisHash }, { "anchoredEntries", state.AnchoredEntries }, { "firstTimestamp", state.FirstTimestamp ?? "" }, { "lastTimestamp", state.LastTimestamp ?? "" }, { "lastLogonActor", state.LastLogonActor ?? "" }, { "lastLogonTimestamp", state.LastLogonTimestamp ?? "" }, { "lastLogonAccessMode", state.LastLogonAccessMode ?? "" }, { "lastLogonActionCount", state.LastLogonActionCount }, { "lastLogonSyncActions", state.LastLogonSyncActions }, { "lastLogonUserChanges", state.LastLogonUserChanges }, { "lastLogonEvidenceActions", state.LastLogonEvidenceActions }, { "lastLogonReportActions", state.LastLogonReportActions }, { "lastLogonAdministrativeActions", state.LastLogonAdministrativeActions }, { "lastSyncTimestamp", state.LastSyncTimestamp ?? "" }, { "files", files.ToArray() } };
            byte[] clear = Encoding.UTF8.GetBytes(json.Serialize(envelope)), encrypted = ProtectedData.Protect(clear, AuditCheckpointEntropy(), DataProtectionScope.CurrentUser);AtomicWrite(Path.Combine(LocalPerformanceCacheDirectory(root, "Audit"), LocalAuditCheckpointFilename), encrypted);
        }
        catch { }
    }

    private AuditState ReadAuditCheckpoint(string directory)
    {
        string path = null;
        try
        {
            string root = Path.GetDirectoryName(Path.GetDirectoryName(directory));if (String.IsNullOrWhiteSpace(root)) return null;path = Path.Combine(LocalPerformanceCacheDirectory(root, "Audit"), LocalAuditCheckpointFilename);if (!File.Exists(path) || new FileInfo(path).Length <= 0 || new FileInfo(path).Length > 10L * 1024 * 1024) return null;
            byte[] clear = UnprotectAuditCheckpoint(path, File.ReadAllBytes(path));Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(new UTF8Encoding(false, true).GetString(clear)));if (Convert.ToInt32(envelope["version"], CultureInfo.InvariantCulture) != AuditCheckpointVersion || !envelope.ContainsKey("lastSyncTimestamp")) return null; // a checkpoint from before the last Sync was tracked is verified in full once
            object[] cachedFiles = ObjectArray(envelope["files"]);string[] current = Directory.Exists(directory) ? Directory.EnumerateFiles(directory, "audit-*.jsonl", SearchOption.TopDirectoryOnly).OrderBy(Path.GetFileName, StringComparer.Ordinal).ToArray() : new string[0];if (cachedFiles.Length != current.Length) return null;
            for (int index = 0; index < current.Length; index++)
            {
                Dictionary<string, object> cached = ObjectDictionary(cachedFiles[index]);var info = new FileInfo(current[index]);if (!String.Equals(Convert.ToString(cached["name"], CultureInfo.InvariantCulture), info.Name, StringComparison.Ordinal) || Convert.ToInt64(cached["length"], CultureInfo.InvariantCulture) != info.Length || Convert.ToInt64(cached["modifiedUnixMs"], CultureInfo.InvariantCulture) != new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds()) return null;
            }
            string headHash = Convert.ToString(envelope["headHash"], CultureInfo.InvariantCulture), firstTimestamp = Convert.ToString(envelope["firstTimestamp"], CultureInfo.InvariantCulture), lastTimestamp = Convert.ToString(envelope["lastTimestamp"], CultureInfo.InvariantCulture);if (!IsSha256(headHash)) return null;DateTimeOffset instant;DateTimeOffset? parsedInstant = String.IsNullOrWhiteSpace(lastTimestamp) ? (DateTimeOffset?)null : DateTimeOffset.TryParse(lastTimestamp, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out instant) ? instant : (DateTimeOffset?)null;if (!String.IsNullOrWhiteSpace(lastTimestamp) && !parsedInstant.HasValue) return null;
            string anchorHash = Convert.ToString(envelope["anchorHash"], CultureInfo.InvariantCulture);if (!IsSha256(anchorHash)) return null;
            return new AuditState { Entries = Convert.ToInt64(envelope["entries"], CultureInfo.InvariantCulture), Files = Convert.ToInt32(envelope["filesCount"], CultureInfo.InvariantCulture), LegacyFiles = Convert.ToInt32(envelope["legacyFiles"], CultureInfo.InvariantCulture), HeadHash = headHash.ToLowerInvariant(), AnchorHash = anchorHash.ToLowerInvariant(), AnchoredEntries = Convert.ToInt64(envelope["anchoredEntries"], CultureInfo.InvariantCulture), FirstTimestamp = String.IsNullOrWhiteSpace(firstTimestamp) ? null : firstTimestamp, LastTimestamp = String.IsNullOrWhiteSpace(lastTimestamp) ? null : lastTimestamp, LastInstant = parsedInstant, Incremental = true, FullVerifiedAtUtc = envelope.ContainsKey("fullVerifiedAtUtc") ? EmptyToNull(Convert.ToString(envelope["fullVerifiedAtUtc"], CultureInfo.InvariantCulture)) : null, LastLogonActor = EmptyToNull(Convert.ToString(envelope["lastLogonActor"], CultureInfo.InvariantCulture)), LastLogonTimestamp = EmptyToNull(Convert.ToString(envelope["lastLogonTimestamp"], CultureInfo.InvariantCulture)), LastLogonAccessMode = EmptyToNull(Convert.ToString(envelope["lastLogonAccessMode"], CultureInfo.InvariantCulture)), LastLogonActionCount = Convert.ToInt32(envelope["lastLogonActionCount"], CultureInfo.InvariantCulture), LastLogonSyncActions = Convert.ToInt32(envelope["lastLogonSyncActions"], CultureInfo.InvariantCulture), LastLogonUserChanges = Convert.ToInt32(envelope["lastLogonUserChanges"], CultureInfo.InvariantCulture), LastLogonEvidenceActions = Convert.ToInt32(envelope["lastLogonEvidenceActions"], CultureInfo.InvariantCulture), LastLogonReportActions = Convert.ToInt32(envelope["lastLogonReportActions"], CultureInfo.InvariantCulture), LastLogonAdministrativeActions = Convert.ToInt32(envelope["lastLogonAdministrativeActions"], CultureInfo.InvariantCulture), LastSyncTimestamp = EmptyToNull(Convert.ToString(envelope["lastSyncTimestamp"], CultureInfo.InvariantCulture)) };
        }
        catch { if (!String.IsNullOrWhiteSpace(path)) TryDelete(path);return null; }
    }

    private static byte[] AuditSigningKeyEntropy() { return Encoding.UTF8.GetBytes("AUDIT signing key v1"); }

    private byte[] LoadOrCreateAuditSigningKey(string root)
    {
        if (AuditSigningKeyOverrideForTests != null) return (byte[])AuditSigningKeyOverrideForTests.Clone();
        string directory = LocalPerformanceCacheDirectory(root, "Audit"), path = Path.Combine(directory, LocalAuditSigningKeyFilename);
        if (File.Exists(path))
        {
            byte[] protectedKey = File.ReadAllBytes(path), clear = CachedAuditClear(path, protectedKey);
            if (clear != null) return clear;
            clear = ProtectedData.Unprotect(protectedKey, AuditSigningKeyEntropy(), DataProtectionScope.CurrentUser);
            using (var probe = new RSACryptoServiceProvider()) { probe.PersistKeyInCsp = false;probe.ImportCspBlob(clear);if (probe.PublicOnly) throw new InvalidDataException("The local audit signing key does not contain its private component."); }
            RememberAuditClear(path, protectedKey, clear);
            return clear;
        }
        byte[] privateBlob;
        using (var rsa = new RSACryptoServiceProvider(2048)) { rsa.PersistKeyInCsp = false;privateBlob = rsa.ExportCspBlob(true); }
        byte[] protectedBlob = ProtectedData.Protect(privateBlob, AuditSigningKeyEntropy(), DataProtectionScope.CurrentUser);AtomicWrite(path, protectedBlob);
        return privateBlob;
    }

    private static string AuditAnchorPayload(int version, string timestamp, string anchorActor, long entries, int files, string headHash, string previousAnchorHash, string publicKeyId, string publicKey)
    {
        return version.ToString(CultureInfo.InvariantCulture) + "\n" + timestamp + "\n" + CleanLine(anchorActor, 500) + "\n" + entries.ToString(CultureInfo.InvariantCulture) + "\n" + files.ToString(CultureInfo.InvariantCulture) + "\n" + headHash.ToLowerInvariant() + "\n" + previousAnchorHash.ToLowerInvariant() + "\n" + publicKeyId.ToLowerInvariant() + "\n" + publicKey;
    }

    private void AppendAuditAnchor(string directory, AuditState state)
    {
        string root = Path.GetDirectoryName(Path.GetDirectoryName(directory));if (String.IsNullOrWhiteSpace(root)) throw new InvalidDataException("The audit root could not be resolved.");
        byte[] privateBlob = LoadOrCreateAuditSigningKey(root), publicBlob, signature;string timestamp = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", CultureInfo.InvariantCulture), publicKey;
        using (var rsa = new RSACryptoServiceProvider())
        using (var sha = new SHA256CryptoServiceProvider())
        {
            rsa.PersistKeyInCsp = false;rsa.ImportCspBlob(privateBlob);publicBlob = rsa.ExportCspBlob(false);publicKey = Convert.ToBase64String(publicBlob);
            string keyId = Sha256Bytes(publicBlob), payload = AuditAnchorPayload(AuditAnchorVersion, timestamp, actor, state.Entries, state.Files, state.HeadHash, state.AnchorHash, keyId, publicKey);
            signature = rsa.SignData(Encoding.UTF8.GetBytes(payload), sha);
            string signatureText = Convert.ToBase64String(signature), anchorHash = Sha256(payload + "\n" + signatureText);
            var entry = new Dictionary<string, object> { { "version", AuditAnchorVersion }, { "timestampUtc", timestamp }, { "actor", actor }, { "entries", state.Entries }, { "files", state.Files }, { "headHash", state.HeadHash }, { "previousAnchorHash", state.AnchorHash }, { "publicKeyId", keyId }, { "publicKey", publicKey }, { "signature", signatureText }, { "anchorHash", anchorHash } };
            AppendAuditBytes(Path.Combine(directory, AuditAnchorFilename), Encoding.UTF8.GetBytes(json.Serialize(entry) + "\n"));state.AnchorHash = anchorHash;state.AnchoredEntries = state.Entries;
        }
    }

    private string ExpectedLocalAuditAnchorHash(string root)
    {
        string path = Path.Combine(LocalPerformanceCacheDirectory(root, "Audit"), LocalAuditCheckpointFilename);
        try
        {
            if (!File.Exists(path)) return AuditGenesisHash;
            byte[] clear = UnprotectAuditCheckpoint(path, File.ReadAllBytes(path));Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(new UTF8Encoding(false, true).GetString(clear)));
            if (Convert.ToInt32(envelope["version"], CultureInfo.InvariantCulture) != AuditCheckpointVersion) return AuditGenesisHash;
            string value = Convert.ToString(envelope["anchorHash"], CultureInfo.InvariantCulture);return IsSha256(value) ? value.ToLowerInvariant() : AuditGenesisHash;
        }
        catch { return AuditGenesisHash; }
    }

    private string AuditHeadAtSequence(string directory, long target)
    {
        if (target == 0) return AuditGenesisHash;
        foreach (string path in Directory.EnumerateFiles(directory, "audit-*.jsonl", SearchOption.TopDirectoryOnly).OrderBy(item => Path.GetFileName(item), StringComparer.Ordinal))
        using (var reader = new StreamReader(path, new UTF8Encoding(false, true)))
        {
            string line;while ((line = reader.ReadLine()) != null) { Dictionary<string, object> entry = ObjectDictionary(json.DeserializeObject(line));long sequence = Convert.ToInt64(entry["sequence"], CultureInfo.InvariantCulture);if (sequence == target) return Convert.ToString(entry["entryHash"], CultureInfo.InvariantCulture);if (sequence > target) break; }
        }
        return "";
    }

    private AuditState VerifyAuditChainWithRetry(string directory)
    {
        for (int attempt = 0; ; attempt++)
        {
            try { return VerifyAuditChain(directory); }
            catch (IOException)
            {
                if (attempt >= 2) throw;
                Thread.Sleep(75 * (attempt + 1));
            }
        }
    }

    private AuditState VerifyAuditChain(string directory)
    {
        // A full verification of the chain also verifies the whole anchor log again on the next audited action.
        ForgetAuditAnchorCheckpoint(directory);
        var state = new AuditState();
        if (!Directory.Exists(directory)) return state;
        state.LegacyFiles = Directory.EnumerateFiles(directory, "audit-*.txt", SearchOption.TopDirectoryOnly).Count();
        string[] paths = Directory.EnumerateFiles(directory, "audit-*.jsonl", SearchOption.TopDirectoryOnly).OrderBy(path => Path.GetFileName(path), StringComparer.Ordinal).ToArray();
        if (paths.Length > 10000) throw new InvalidDataException("The audit-log file count exceeds the verification limit.");
        foreach (string path in paths)
        {
            string filename = Path.GetFileName(path), dayText;
            DateTime fileDay;
            if (filename.Length != 22 || !filename.StartsWith("audit-", StringComparison.Ordinal) || !filename.EndsWith(".jsonl", StringComparison.Ordinal) || !DateTime.TryParseExact(dayText = filename.Substring(6, 10), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out fileDay)) throw new InvalidDataException("An audit-log filename is invalid.");
            var info = new FileInfo(path);
            if (info.Length <= 0 || info.Length > AuditFileLimit) throw new InvalidDataException(filename + " is empty or exceeds the audit-log size limit.");
            int fileEntries = 0;
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var reader = new StreamReader(stream, new UTF8Encoding(false, true), true, 4096))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length == 0 || line.Length > 8192) throw new InvalidDataException(filename + " contains an invalid audit entry length.");
                    Dictionary<string, object> entry;
                    try { entry = ObjectDictionary(json.DeserializeObject(line)); }
                    catch (Exception) { throw new InvalidDataException(filename + " contains invalid audit JSON."); }
                    int version; long sequence; string timestamp, entryActor, entryAction, previousHash, entryHash;
                    try
                    {
                        version = Convert.ToInt32(entry["version"], CultureInfo.InvariantCulture);
                        sequence = Convert.ToInt64(entry["sequence"], CultureInfo.InvariantCulture);
                        timestamp = Convert.ToString(entry["timestampUtc"], CultureInfo.InvariantCulture);
                        entryActor = Convert.ToString(entry["actor"], CultureInfo.InvariantCulture);
                        entryAction = Convert.ToString(entry["action"], CultureInfo.InvariantCulture);
                        previousHash = Convert.ToString(entry["previousHash"], CultureInfo.InvariantCulture);
                        entryHash = Convert.ToString(entry["entryHash"], CultureInfo.InvariantCulture);
                    }
                    catch (Exception) { throw new InvalidDataException(filename + " is missing required audit fields."); }
                    DateTimeOffset instant;
                    if (version != AuditVersion || sequence != state.Entries + 1 || String.IsNullOrWhiteSpace(timestamp) || !timestamp.EndsWith("Z", StringComparison.Ordinal) || !DateTimeOffset.TryParse(timestamp, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out instant) || instant.Offset != TimeSpan.Zero || instant.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) != dayText) throw new InvalidDataException(filename + " contains an invalid sequence or UTC timestamp.");
                    if (state.LastInstant.HasValue && instant <= state.LastInstant.Value) throw new InvalidDataException(filename + " contains a non-increasing UTC timestamp.");
                    if (!IsSha256(previousHash) || !IsSha256(entryHash) || !String.Equals(previousHash, state.HeadHash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException(filename + " has a broken audit hash chain.");
                    string expected = AuditEntryHash(version, sequence, timestamp, entryActor, entryAction, previousHash);
                    if (!String.Equals(entryHash, expected, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException(filename + " failed its audit-entry integrity check.");
                    state.Entries = sequence;
                    state.HeadHash = entryHash.ToLowerInvariant();
                    state.FirstTimestamp = state.FirstTimestamp ?? timestamp;
                    state.LastTimestamp = timestamp;
                    state.LastInstant = instant;
                    TrackLogonActivity(state, entryActor, timestamp, entryAction);
                    TrackOperator(state, entryActor, timestamp);
                    state.Recent.Add(new Dictionary<string, object> { { "version", version }, { "sequence", sequence }, { "timestampUtc", timestamp }, { "actor", entryActor }, { "action", entryAction }, { "previousHash", previousHash }, { "entryHash", entryHash } });
                    // Trimmed in bulk rather than once per entry; ReadAuditLogs keeps the newest 500.
                    if (state.Recent.Count > 1000) state.Recent.RemoveRange(0, state.Recent.Count - 500);
                    fileEntries++;
                }
            }
            if (fileEntries == 0) throw new InvalidDataException(filename + " contains no audit entries.");
            state.Files++;
        }
        return state;
    }

    private static string AuditEntryHash(int version, long sequence, string timestamp, string entryActor, string entryAction, string previousHash)
    {
        string payload = version.ToString(CultureInfo.InvariantCulture) + "\n" + sequence.ToString(CultureInfo.InvariantCulture) + "\n" + timestamp + "\n" + CleanLine(entryActor, 500) + "\n" + CleanLine(entryAction, 500) + "\n" + previousHash.ToLowerInvariant();
        return Sha256(payload);
    }

    private static bool IsSha256(string value)
    {
        if (value == null || value.Length != 64) return false;
        foreach (char c in value) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return false;
        return true;
    }
}
