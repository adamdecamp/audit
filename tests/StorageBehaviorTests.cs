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
        }
        RunShardTampering(parent);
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
}
