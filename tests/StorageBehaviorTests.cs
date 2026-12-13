using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Web.Script.Serialization;

// Runs storage behaviors that were only checked by reading the launcher's source: how many evidence files are
// validated at once, the weekly full re-verification of the audit chain at startup, the database shard integrity
// check, the backup decompression limit, and reuse of an unchanged daily CSV backup.
internal static class StorageBehaviorTests
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 100 * 1024 * 1024 };
    private const BindingFlags Instance = BindingFlags.Instance | BindingFlags.NonPublic;
    private const BindingFlags Static = BindingFlags.Static | BindingFlags.NonPublic;

    private static void Assert(bool condition, string message) { if (!condition) throw new Exception(message); }

    private static object Call(object target, string name, params object[] arguments)
    {
        MethodInfo method = typeof(PortableStorage).GetMethod(name, target == null ? Static : Instance);
        try { return method.Invoke(target, arguments); }
        catch (TargetInvocationException error) { throw error.InnerException; }
    }

    private static string Failure(Action action)
    {
        try { action();return null; }
        catch (Exception error) { return error.Message; }
    }

    internal static void Run(string parent)
    {
        RunValidationConcurrency(parent);
        RunGzipLimit();
        string root = Path.Combine(parent, "storage-behavior"), cache = Path.Combine(parent, "storage-behavior-cache", "mappings.json");
        Directory.CreateDirectory(root);Directory.CreateDirectory(Path.GetDirectoryName(cache));
        using (var storage = new PortableStorage("DOMAIN\\storage-behavior", cache))
        {
            storage.Map("behavior", root);
            RunUnchangedCsvBackup(storage, root);
            RunStartupAuditReverification(storage, root);
            RunLegacySnapshotListed(storage, root);
            RunSharedManifestCache(storage, root);
            RunDatabaseValidation(storage);
            RunStartupChecksum(storage, root);
        }
        RunShardTampering(parent);
        RunShutdownBackupFlush(parent);
        RunRetiredPerformanceLogs(parent);
        RunCompleteCopyNotPublished(parent);
        RunChangeWatcherOverflow(parent);
        RunCustomTypeFolders(parent);
        RunFastDailyPreflight(parent);
    }

    // A routine daily Sync's Archive preflight inspects only files waiting in an organization folder, Incoming, and
    // Rework; a Daily Full Rescan or legacy import walks every evidence folder and records the day's sweep.
    private static void RunFastDailyPreflight(string parent)
    {
        string root = Path.Combine(parent, "fast-daily"), cacheDirectory = Path.Combine(parent, "fast-daily-cache");
        Directory.CreateDirectory(root);Directory.CreateDirectory(cacheDirectory);
        using (var storage = new PortableStorage("DOMAIN\\fast-daily", Path.Combine(cacheDirectory, "mappings.json")))
        {
            Assert(storage.MapForFullSession("fast-daily", root, "fast-daily-session"), "The fast daily test must acquire its lease.");
            string local = (string)Call(storage, "LocalEvidenceRoot", "fast-daily"), organization = Path.Combine(local, "Organizations", "LM");
            string waiting = Path.Combine(organization, "waiting-notes.txt"), incoming = Path.Combine(organization, "LM Incoming", "incoming-notes.txt"), filed = Path.Combine(organization, "LM Training", "filed-notes.txt");
            foreach (string file in new[] { waiting, incoming, filed }) { Directory.CreateDirectory(Path.GetDirectoryName(file));File.WriteAllText(file, "unsupported evidence format", Encoding.UTF8); }
            string marker = Path.Combine(local, "System", "retention-preflight-date.txt");
            var daily = (Dictionary<string, object>)Json.DeserializeObject(storage.ProcessReworkRetention("fast-daily", "legacy", false, null, false));
            Assert(!File.Exists(waiting) && File.Exists(Path.Combine(organization, "REWORK_waiting-notes.txt")), "A routine daily preflight inspects files waiting in the organization folder.");
            Assert(!File.Exists(incoming), "A routine daily preflight inspects Incoming.");
            Assert(File.Exists(filed) && !Convert.ToBoolean(daily["dailyFullSweep"]), "A routine daily preflight leaves filed evidence folders to the Daily Full Rescan.");
            Assert(!File.Exists(marker), "A routine daily preflight never records the day's full sweep.");
            var sweep = (Dictionary<string, object>)Json.DeserializeObject(storage.ProcessReworkRetention("fast-daily", "legacy", false, null, true));
            Assert(!File.Exists(filed) && Convert.ToBoolean(sweep["dailyFullSweep"]), "A legacy import walks every evidence folder.");
            Assert(File.Exists(marker), "A full sweep records the day so later runs that day can skip unchanged files.");
        }
    }

    private static int Concurrency(string root, long probeMilliseconds, int count)
    {
        return Convert.ToInt32(Call(null, "AdaptiveValidationConcurrency", root, probeMilliseconds, count), CultureInfo.InvariantCulture);
    }

    private static void RunValidationConcurrency(string parent)
    {
        string local = parent, network = @"\\fileserver\share\System";
        Assert(Concurrency(network, 0, 10) == 4, "A fast network share should validate four evidence files at once.");
        Assert(Concurrency(network, 1499, 10) == 4, "A network share probe under 1.5 seconds should keep four validations at once.");
        Assert(Concurrency(network, 1500, 10) == 2, "A network share probe of 1.5 seconds or more should back off to two validations at once.");
        Assert(Concurrency(network, 3000, 10) == 1, "A network share probe of 3 seconds or more should validate one file at a time.");
        Assert(Concurrency(network, 0, 1) == 1, "A single evidence file should be validated by itself.");
        int localFast = Concurrency(local, 0, 10), expectedLocal = Math.Min(4, Math.Max(1, Environment.ProcessorCount / 2));
        Assert(localFast == expectedLocal, "A fast local folder should use half the processors, from one to four validations at once.");
        Assert(Concurrency(local, 1500, 10) == 2, "A slow local folder should back off to two validations at once.");
        Assert(Concurrency(local, 3000, 10) == 1, "A very slow local folder should validate one file at a time.");
    }

    private static byte[] Gzip(byte[] clear)
    {
        using (var memory = new MemoryStream())
        {
            using (var gzip = new GZipStream(memory, CompressionMode.Compress, true)) gzip.Write(clear, 0, clear.Length);
            return memory.ToArray();
        }
    }

    private static void RunGzipLimit()
    {
        byte[] clear = Encoding.UTF8.GetBytes(new string('a', 200 * 1024)), compressed = Gzip(clear);
        byte[] restored = (byte[])Call(null, "DecompressGzip", compressed, (long)clear.Length);
        Assert(restored.SequenceEqual(clear), "A backup exactly at the decompression limit should be restored in full.");
        string refusal = Failure(() => Call(null, "DecompressGzip", compressed, (long)clear.Length - 1));
        Assert(refusal == "The decompressed backup exceeds the safety limit.", "A backup that decompresses past its limit should be refused: " + refusal);
    }

    private static Dictionary<string, object> SaveShared(PortableStorage storage, string database, string csv)
    {
        string envelope = Json.Serialize(new Dictionary<string, object> { { "database", Json.DeserializeObject(database) }, { "csv", csv } });
        return (Dictionary<string, object>)Json.DeserializeObject(Convert.ToString(Call(storage, "SaveSharedSystemState", "behavior", Encoding.UTF8.GetBytes(envelope))));
    }

    private static void RunUnchangedCsvBackup(PortableStorage storage, string root)
    {
        string database = PortableStorageTests.Database("csv-backup@example.mil"), csv = "Last,First,Email\r\nShaw,Vivian,csv-backup@example.mil\r\n";
        Dictionary<string, object> first = SaveShared(storage, database, csv);
        Assert(!Convert.ToBoolean(first["csvUnchanged"]) && Convert.ToBoolean(first["backupPending"]), "The first commit of the day should queue its CSV backup.");
        storage.FinalizeMappedBackups();
        string csvPath = Path.Combine(root, "System", "backup", "user-tracker-" + DateTime.UtcNow.ToString("yyyy-MM-dd") + ".csv");
        Assert(File.Exists(csvPath) && File.ReadAllText(csvPath, Encoding.UTF8).Contains("csv-backup@example.mil"), "Finalizing backups should write the daily CSV backup.");
        DateTime past = DateTime.UtcNow.AddHours(-1);File.SetLastWriteTimeUtc(csvPath, past);
        Dictionary<string, object> repeat = SaveShared(storage, database, csv);
        Assert(Convert.ToBoolean(repeat["unchanged"]) && Convert.ToBoolean(repeat["csvUnchanged"]) && !Convert.ToBoolean(repeat["backupPending"]), "An unchanged commit should reuse the daily CSV backup without queuing another.");
        storage.FinalizeMappedBackups();
        Assert(File.GetLastWriteTimeUtc(csvPath) == past, "An unchanged commit must not rewrite the daily CSV backup.");
        Dictionary<string, object> changed = SaveShared(storage, PortableStorageTests.Database("csv-changed@example.mil"), csv.Replace("csv-backup", "csv-changed"));
        Assert(!Convert.ToBoolean(changed["csvUnchanged"]) && Convert.ToBoolean(changed["backupPending"]), "A changed commit should queue a new CSV backup.");
        storage.FinalizeMappedBackups();
        Assert(File.ReadAllText(csvPath, Encoding.UTF8).Contains("csv-changed@example.mil"), "A changed commit should rewrite the daily CSV backup.");
    }

    private static object Field(object state, string name) { return state.GetType().GetField(name).GetValue(state); }

    private static void SetFullVerification(PortableStorage storage, string auditDirectory, DateTime fullVerifiedAtUtc)
    {
        object state = Call(storage, "ReadAuditCheckpoint", auditDirectory);
        Assert(state != null, "The audit checkpoint should exist after a full verification.");
        state.GetType().GetField("Incremental").SetValue(state, true);
        state.GetType().GetField("FullVerifiedAtUtc").SetValue(state, fullVerifiedAtUtc.ToString("o", CultureInfo.InvariantCulture));
        Call(storage, "SaveAuditCheckpoint", auditDirectory, state);
    }

    private static DateTime FullVerifiedAt(PortableStorage storage, string auditDirectory)
    {
        object state = Call(storage, "ReadAuditCheckpoint", auditDirectory);
        return DateTime.Parse(Convert.ToString(Field(state, "FullVerifiedAtUtc")), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal);
    }

    private static void RunStartupAuditReverification(PortableStorage storage, string root)
    {
        string auditDirectory = Convert.ToString(Call(null, "SupportDirectory", root, "Audit Logs"));
        storage.AppendAudit("behavior", "Startup audit re-verification test entry one.");storage.AppendAudit("behavior", "Startup audit re-verification test entry two.");
        Assert(Directory.EnumerateFiles(auditDirectory, "audit-*.jsonl").Any(), "The test entries should be in the audit log.");
        Call(storage, "VerifyAuditChain", auditDirectory);
        DateTime sixDays = DateTime.UtcNow.AddDays(-6);
        SetFullVerification(storage, auditDirectory, sixDays);
        object reused = Call(storage, "VerifyAuditChainForStartup", auditDirectory);
        Assert(Convert.ToBoolean(Field(reused, "Incremental")), "Startup should reuse a checkpoint whose full verification ran six days ago.");
        Assert(Math.Abs((FullVerifiedAt(storage, auditDirectory) - sixDays).TotalSeconds) < 1, "Reusing the checkpoint must keep its last full verification time.");
        SetFullVerification(storage, auditDirectory, DateTime.UtcNow.AddDays(-8));
        object full = Call(storage, "VerifyAuditChainForStartup", auditDirectory);
        Assert(!Convert.ToBoolean(Field(full, "Incremental")), "Startup should verify the whole audit chain when the last full verification is over a week old.");
        Assert(DateTime.UtcNow - FullVerifiedAt(storage, auditDirectory) < TimeSpan.FromMinutes(5), "A startup full verification should record its time on the checkpoint.");
    }

    private static void RunShardTampering(string parent)
    {
        string root = Path.Combine(parent, "shard-tampering"), cache = Path.Combine(parent, "shard-tampering-cache", "mappings.json");
        Directory.CreateDirectory(root);Directory.CreateDirectory(Path.GetDirectoryName(cache));
        using (var storage = new PortableStorage("DOMAIN\\shard-writer", cache))
        {
            storage.Map("shards", root);storage.SaveManifest("shards", PortableStorageTests.Database("shard-a@example.mil"));storage.FinalizeMappedBackups();
        }
        string shard = Directory.EnumerateFiles(Path.Combine(root, "System", "Database Shards"), "*.json", SearchOption.AllDirectories).Single();
        string text = File.ReadAllText(shard, Encoding.UTF8);
        Assert(text.Contains("shard-a@example.mil"), "The organization shard should hold the user record.");
        File.WriteAllText(shard, text.Replace("shard-a@example.mil", "shard-b@example.mil"), new UTF8Encoding(false));
        string cache2 = Path.Combine(parent, "shard-tampering-reader", "mappings.json");Directory.CreateDirectory(Path.GetDirectoryName(cache2));
        using (var reader = new PortableStorage("DOMAIN\\shard-reader", cache2))
        {
            string refusal = Failure(() => { reader.Map("shards", root);reader.ReadManifest("shards"); });
            Assert(refusal != null && refusal.Contains("A database organization shard failed its SHA-256 integrity check."), "A shard edited outside the app should fail its integrity check: " + refusal);
        }
    }

    private static string QueueCsvBackup(PortableStorage storage, string systemId, string root)
    {
        storage.Map(systemId, root);
        string envelope = Json.Serialize(new Dictionary<string, object> { { "database", Json.DeserializeObject(PortableStorageTests.Database("shutdown@example.mil")) }, { "csv", "Last,First\r\nShaw,Vivian\r\n" } });
        Call(storage, "SaveSharedSystemState", systemId, Encoding.UTF8.GetBytes(envelope));
        string csvPath = Path.Combine(root, "System", "backup", "user-tracker-" + DateTime.UtcNow.ToString("yyyy-MM-dd") + ".csv");
        Assert(!File.Exists(csvPath), "A commit queues its CSV backup instead of writing it at once.");
        return csvPath;
    }

    // Backups are coalesced for 30 seconds, so shutdown and disposal must force out what is still queued; a forced
    // shutdown skips that so a stalled share cannot hold the process open.
    private static void RunShutdownBackupFlush(string parent)
    {
        string[] roots = { "flush-finalize", "flush-dispose", "flush-forced" };
        foreach (string name in roots) { Directory.CreateDirectory(Path.Combine(parent, name));Directory.CreateDirectory(Path.Combine(parent, name + "-cache")); }
        string finalized;
        using (var storage = new PortableStorage("DOMAIN\\flush", Path.Combine(parent, "flush-finalize-cache", "mappings.json")))
        {
            finalized = QueueCsvBackup(storage, "finalize", Path.Combine(parent, "flush-finalize"));
            storage.FinalizePendingBackups();
            Assert(File.Exists(finalized), "Finalizing pending backups at shutdown should write a backup queued moments earlier.");
        }
        var disposed = new PortableStorage("DOMAIN\\flush", Path.Combine(parent, "flush-dispose-cache", "mappings.json"));
        string disposedCsv = QueueCsvBackup(disposed, "dispose", Path.Combine(parent, "flush-dispose"));
        disposed.Dispose();
        Assert(File.Exists(disposedCsv), "Disposing the storage should write a backup that is still queued.");
        var forced = new PortableStorage("DOMAIN\\flush", Path.Combine(parent, "flush-forced-cache", "mappings.json"));
        string forcedCsv = QueueCsvBackup(forced, "forced", Path.Combine(parent, "flush-forced"));
        forced.Dispose(false);
        Assert(!File.Exists(forcedCsv), "A forced shutdown should skip the network backup flush.");
    }

    // Older launchers wrote uncompressed .json snapshots; they stay listed and restorable beside the .json.gz ones.
    private static void RunLegacySnapshotListed(PortableStorage storage, string root)
    {
        string directory = Path.Combine(root, "System", "backup");
        string compressed = Directory.EnumerateFiles(directory, "user-tracker-*.json.gz").OrderBy(path => path, StringComparer.Ordinal).First();
        byte[] clear = (byte[])Call(null, "DecompressGzip", File.ReadAllBytes(compressed), 50L * 1024 * 1024);
        string legacyName = "user-tracker-2020-01-01T00-00-00-0000000Z.json", legacyPath = Path.Combine(directory, legacyName);
        File.WriteAllBytes(legacyPath, clear);
        File.WriteAllText(legacyPath + ".sha256", PortableStorageTests.Sha256(clear) + "  " + legacyName + Environment.NewLine, Encoding.ASCII);
        object[] listed = (object[])Json.DeserializeObject(storage.ListBackups("behavior", "system-1"));
        Assert(listed.Cast<Dictionary<string, object>>().Any(item => Convert.ToString(item["filename"]) == legacyName && Convert.ToBoolean(item["valid"])), "A legacy uncompressed snapshot should be listed as a valid backup.");
        Assert(listed.Cast<Dictionary<string, object>>().Any(item => Convert.ToString(item["filename"]).EndsWith(".json.gz", StringComparison.Ordinal) && Convert.ToBoolean(item["valid"])), "New snapshots should be compressed .json.gz backups.");
    }

    // Older launchers kept per-folder performance logs in the local cache; opening a system for Full Access removes them.
    private static void RunRetiredPerformanceLogs(string parent)
    {
        string root = Path.Combine(parent, "retired-logs"), cacheDirectory = Path.Combine(parent, "retired-logs-cache"), retired = Path.Combine(cacheDirectory, "performance-cache", "0123456789ab", "Performance");
        Directory.CreateDirectory(root);Directory.CreateDirectory(retired);File.WriteAllText(Path.Combine(retired, "sync.log"), "old timing log");
        using (var storage = new PortableStorage("DOMAIN\\retired", Path.Combine(cacheDirectory, "mappings.json")))
        {
            Assert(storage.MapForFullSession("retired", root, "retired-session"), "The retired-log test must acquire its lease.");
            Assert(!Directory.Exists(retired), "Opening a system for Full Access should remove retired performance logs.");
            Assert(Directory.Exists(Path.Combine(cacheDirectory, "performance-cache")), "Only the retired Performance folders are removed.");
        }
    }

    private static string MappingSource(PortableStorage storage, string systemId)
    {
        var mappings = (Dictionary<string, object>)Json.DeserializeObject(storage.CachedMappings());
        return ((object[])mappings["mappings"]).Cast<Dictionary<string, object>>().Where(item => Convert.ToString(item["storageId"]) == systemId).Select(item => Convert.ToString(item["source"])).Single();
    }

    // Reopening a mapped system reuses the locally verified copy of an unchanged shared database instead of reading
    // it again; a change to the shared file's modification time reads and verifies it again.
    private static void RunSharedManifestCache(PortableStorage storage, string root)
    {
        Assert(MappingSource(storage, "behavior") == "shared-cache", "An unchanged shared database should be served from the verified local cache.");
        string manifest = Path.Combine(root, "System", "information-system-user-tracker.json");
        File.SetLastWriteTimeUtc(manifest, File.GetLastWriteTimeUtc(manifest).AddSeconds(-5));
        Assert(MappingSource(storage, "behavior") == "shared", "A shared database whose modification time changed should be read and verified again.");
        Assert(MappingSource(storage, "behavior") == "shared-cache", "The database verified again should be cached for the next read.");
        // The startup check verifies the whole database and leaves that verified copy for the browser to reuse.
        string cacheFile = Path.Combine(Convert.ToString(Call(storage, "LocalPerformanceCacheDirectory", root, "Manifest")), Convert.ToString(typeof(PortableStorage).GetField("LocalManifestCacheFilename", Static).GetValue(null)));
        Assert(File.Exists(cacheFile), "The verified database cache should be on disk.");
        File.Delete(cacheFile);
        storage.VerifyLatest("behavior", "system-1", true);
        Assert(File.Exists(cacheFile) && MappingSource(storage, "behavior") == "shared-cache", "The startup check should cache the database it verified.");
    }

    // A pending upload whose local copy sits in an organization's Complete folder is a finished record kept for
    // reference: publishing must not resubmit it, and must say so.
    private static void RunCompleteCopyNotPublished(string parent)
    {
        string shared = Path.Combine(parent, "complete-copy-share"), cache = Path.Combine(parent, "complete-copy-cache", "mappings.json");
        Directory.CreateDirectory(shared);Directory.CreateDirectory(Path.GetDirectoryName(cache));
        using (var storage = new PortableStorage("DOMAIN\\complete-copy", cache))
        {
            Assert(storage.MapForFullSession("complete-copy", shared, "complete-copy-session"), "The Complete copy test must acquire its lease.");
            var database = (Dictionary<string, object>)Json.DeserializeObject(PortableStorageTests.Database("complete@example.mil"));var user = (Dictionary<string, object>)((object[])database["users"])[0];
            storage.PublishWorkspace("complete-copy", Encoding.UTF8.GetBytes(Json.Serialize(new Dictionary<string, object> { { "database", database }, { "csv", "initial" } })));
            string workspace = storage.LocalWorkspacePath("complete-copy"), incoming = Path.Combine(workspace, "Organizations", "GOV"), complete = Path.Combine(incoming, "GOV Complete");
            string name = "Shaw_Vivian_(GOV)_DoD_Cyber_Cert_16OCT2026.pdf.zip", relative = "Organizations/GOV/GOV DoD Cyber Cert/" + name;
            byte[] bytes = PortableStorageTests.EvidenceZip(name.Substring(0, name.Length - 4), PortableStorageTests.PdfBytes());
            storage.StoreEvidence("complete-copy", "GOV", "DoD Cyber Cert", name, bytes);
            Directory.CreateDirectory(complete);File.Move(Path.Combine(incoming, name), Path.Combine(complete, name));
            // Record the upload as sitting in the Complete folder, as a later local move would leave it.
            string mapPath = Path.Combine(workspace, "System", "workspace-evidence.json");
            string map = Convert.ToString(Call(storage, "ReadProtectedLocalJson", mapPath, "workspace-evidence", 50L * 1024 * 1024)), moved = map.Replace("\"localPath\":\"Organizations/GOV/" + name, "\"localPath\":\"Organizations/GOV/GOV Complete/" + name);
            Assert(moved != map, "The upload should be recorded in the local evidence map.");
            Call(storage, "WriteProtectedLocalJson", mapPath, "workspace-evidence", moved);
            user["artifacts"] = new object[] { new Dictionary<string, object> { { "kind", "DoD Cyber Cert" }, { "filename", name }, { "path", relative }, { "sha256", PortableStorageTests.Sha256(bytes) } } };
            var result = (Dictionary<string, object>)Json.DeserializeObject(storage.PublishWorkspace("complete-copy", Encoding.UTF8.GetBytes(Json.Serialize(new Dictionary<string, object> { { "database", database }, { "csv", "complete" } }))));
            string warnings = String.Join(" | ", ((object[])result["completionErrors"]).Select(Convert.ToString));
            Assert(!File.Exists(Path.Combine(shared, relative.Replace('/', Path.DirectorySeparatorChar))), "A local Complete copy must not be published to the shared folder.");
            Assert(warnings.Contains(name) && warnings.Contains("Complete copy"), "Publishing should name the Complete copy it left out: " + warnings);
            Assert(File.Exists(Path.Combine(complete, name)), "The local Complete copy is kept.");
            storage.ReleaseLease("complete-copy", "complete-copy-session");
        }
    }

    private static bool NoHintChanges(PortableStorage storage, string systemId, out string suggested)
    {
        object[] arguments = { systemId, false, 0 };
        MethodInfo method = typeof(PortableStorage).GetMethod("SuggestedChangeHintOrganization", Instance);
        suggested = (string)method.Invoke(storage, arguments);
        return (bool)arguments[1];
    }

    // Routine Sync scans only the organizations the folder watcher saw change. If the watcher reports an error, such
    // as a buffer overflow on a busy share, its list is incomplete, so the next Sync scans everything.
    private static void RunChangeWatcherOverflow(string parent)
    {
        string root = Path.Combine(parent, "change-watcher"), cache = Path.Combine(parent, "change-watcher-cache", "mappings.json");
        Directory.CreateDirectory(Path.Combine(root, "Organizations", "GOV"));Directory.CreateDirectory(Path.GetDirectoryName(cache));
        using (var storage = new PortableStorage("DOMAIN\\change-watcher", cache))
        {
            storage.Map("watched", root);
            Call(storage, "CompleteChangeHintScan", "watched", null, true);
            string suggested;
            Assert(NoHintChanges(storage, "watched", out suggested) && suggested == null, "After a full scan with no changes seen, routine Sync can skip the scan.");
            var watchers = (System.Collections.IDictionary)typeof(PortableStorage).GetField("changeWatchers", Instance).GetValue(storage);
            var watcher = (FileSystemWatcher)watchers["watched"];
            typeof(FileSystemWatcher).GetMethod("OnError", Instance).Invoke(watcher, new object[] { new ErrorEventArgs(new InternalBufferOverflowException()) });
            Assert(!NoHintChanges(storage, "watched", out suggested) && suggested == null, "After a watcher error, routine Sync must scan every organization.");
            Call(storage, "CompleteChangeHintScan", "watched", null, true);
            Assert(NoHintChanges(storage, "watched", out suggested), "A full scan after the error restores the change hints.");
        }
    }

    private static string WithChange(Action<Dictionary<string, object>, Dictionary<string, object>> change)
    {
        var database = (Dictionary<string, object>)Json.DeserializeObject(PortableStorageTests.Database("validation@example.mil"));
        change(database, (Dictionary<string, object>)((object[])database["users"])[0]);
        return Json.Serialize(database);
    }

    // Every database write is validated before anything is written, locally or on the share.
    private static void RunDatabaseValidation(PortableStorage storage)
    {
        string duplicate = Failure(() => storage.SaveManifest("behavior", WithChange((database, user) => database["systems"] = new object[] { ((object[])database["systems"])[0], ((object[])database["systems"])[0] })));
        Assert(duplicate != null && duplicate.Contains("duplicate system ID"), "A database with the same system twice must be refused: " + duplicate);
        string unknown = Failure(() => storage.SaveManifest("behavior", WithChange((database, user) => user["systemId"] = "system-9")));
        Assert(unknown == "A user references an unknown information system.", "A user of a system that is not in the database must be refused: " + unknown);
        string hash = Failure(() => storage.SaveManifest("behavior", WithChange((database, user) => user["artifacts"] = new object[] { new Dictionary<string, object> { { "kind", "SAAR" }, { "filename", "a.pdf.zip" }, { "path", "Organizations/GOV/a.pdf.zip" }, { "sha256", "not-a-hash" } } })));
        Assert(hash == "An artifact contains an invalid SHA-256 value.", "An artifact with a malformed hash must be refused: " + hash);
        string path = Failure(() => storage.SaveManifest("behavior", WithChange((database, user) => user["artifacts"] = new object[] { new Dictionary<string, object> { { "kind", "SAAR" }, { "filename", "a.pdf.zip" }, { "path", "Organizations/../../a.pdf.zip" }, { "sha256", new string('a', 64) } } })));
        Assert(path != null && path.Contains("invalid stored path"), "An artifact path that climbs out of the system folder must be refused: " + path);
    }

    // Startup refuses a shared database that no longer matches its SHA-256 sidecar.
    private static void RunStartupChecksum(PortableStorage storage, string root)
    {
        string sidecar = Path.Combine(root, "System", "information-system-user-tracker.json.sha256"), original = File.ReadAllText(sidecar, Encoding.ASCII);
        File.WriteAllText(sidecar, new string('0', 64) + original.Substring(64), Encoding.ASCII);
        string refusal = Failure(() => storage.VerifyLatest("behavior", "system-1", true));
        File.WriteAllText(sidecar, original, Encoding.ASCII);
        Assert(refusal != null && refusal.Contains("The live database failed its SHA-256 integrity check."), "Startup must refuse a database that does not match its checksum: " + refusal);
        storage.VerifyLatest("behavior", "system-1", true);
    }

    private static object CallTyped(string name, Type[] types, params object[] arguments)
    {
        MethodInfo method = typeof(PortableStorage).GetMethod(name, Static, null, types, null);
        try { return method.Invoke(null, arguments); }
        catch (TargetInvocationException error) { throw error.InnerException; }
    }

    // A system's custom evidence types are learned when its record is validated. Each gets its own folder name, a short
    // name never claims an organization folder, and only built-in folders are created up front for every organization.
    private static void RunCustomTypeFolders(string parent)
    {
        Func<int, object[]> customTypes = count => Enumerable.Range(0, count).Select(index => (object)new Dictionary<string, object> { { "name", "Ops Brief " + (char)('A' + index) }, { "code", "OPS_" + (char)('A' + index) } }).ToArray();
        var system = new Dictionary<string, object>
        {
            { "requirementPolicy", new Dictionary<string, object>
                {
                    { "requirements", new object[] { new Dictionary<string, object> { { "kind", "SAAR" }, { "audience", "All Users" } }, new Dictionary<string, object> { { "kind", "Ops" }, { "audience", "All Users" } } } },
                    { "customTypes", new object[] { new Dictionary<string, object> { { "name", "Ops" }, { "code", "Ops_Brief" } } } }
                }
            }
        };
        PortableStorage.ValidateSystemRequirementPolicy(system);
        Assert(PortableStorage.KnownCustomTypeName("ops") == "Ops", "Validating a system record should learn its custom type names.");
        Assert(PortableStorage.AllArtifactDirectoryNames().Contains("Ops"), "A learned custom type should be a known evidence folder.");
        Assert(Convert.ToString(CallTyped("ArtifactStorageFolder", new[] { typeof(string) }, "OPS")) == "Ops", "A custom type should be stored in its own folder.");
        Assert(Convert.ToString(CallTyped("OrganizationArtifactStorageFolder", new[] { typeof(string), typeof(string) }, "ops", "LM")) == "LM Ops", "A custom type's organization folder should be named for the organization and type.");
        Assert(Failure(() => CallTyped("ArtifactStorageFolder", new[] { typeof(string) }, "Never Learned")) == "The associated evidence document type is invalid.", "An unknown type should have no folder.");

        Assert(PortableStorage.IsArtifactStorageDirectory("LM Ops", "LM"), "The organization's own custom type folder should be recognized.");
        Assert(PortableStorage.IsArtifactStorageDirectory("Ops", ""), "The bare custom type folder should be recognized.");
        Assert(!PortableStorage.IsArtifactStorageDirectory("North Ops", ""), "An organization whose name ends in a custom type's name is not a type folder.");
        Assert(!PortableStorage.IsArtifactStorageDirectory("North Ops", "LM"), "Another organization's prefix is not this organization's type folder.");
        Assert(PortableStorage.IsArtifactStorageDirectory("North SAAR", ""), "A built-in type folder is recognized under any prefix.");

        string organization = Path.Combine(parent, "custom-type-folders", "LM");Directory.CreateDirectory(organization);
        CallTyped("EnsureOrganizationDocumentFolders", new[] { typeof(string), typeof(string), typeof(bool) }, organization, "LM", false);
        string[] created = Directory.GetDirectories(organization).Select(Path.GetFileName).OrderBy(name => name, StringComparer.Ordinal).ToArray();
        Assert(created.SequenceEqual(new[] { "LM 8140 Certification Memo", "LM DTA Training", "LM DoD Cyber Cert", "LM Privileged User Training", "LM SAAR", "LM User Agreement" }), "Only built-in folders should be created for every organization, never another system's custom folders: " + String.Join(", ", created));

        MethodInfo validateTypes = typeof(PortableStorage).GetMethod("ValidateCustomTypes", Static);
        Func<int, string> validate = count => Failure(() => { try { validateTypes.Invoke(null, new object[] { customTypes(count), true }); } catch (TargetInvocationException error) { throw error.InnerException; } });
        Assert(validate(10) == null, "A system may define ten custom types.");
        Assert(validate(11) == "A system record has an invalid custom evidence type list.", "A system may not define more than ten custom types.");
    }
}
