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


// Database snapshots, manifest checksums, and database validation and migration.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    private string CreateSnapshot(string directory, Dictionary<string, object> database, bool force)
    {
        Directory.CreateDirectory(directory);
        string stateHash = StateHash(database), today = DateTime.UtcNow.ToString("yyyy-MM-dd"), latest = SnapshotPaths(directory).FirstOrDefault();
        if (!force && latest != null && Path.GetFileName(latest).Contains(today))
        {
            try { if (String.Equals(Convert.ToString(VerifySnapshot(latest)["contentHash"]), stateHash, StringComparison.OrdinalIgnoreCase)) return null; }
            catch { }
        }
        string created = DateTime.UtcNow.ToString("o"), filename = "user-tracker-" + DateTime.UtcNow.ToString("yyyy-MM-ddTHH-mm-ss-fffffffZ") + ".json.gz";
        var envelope = new Dictionary<string, object> { { "backupVersion", 1 }, { "created", created }, { "contentHash", stateHash }, { "database", database } };
        string text = json.Serialize(envelope);byte[] compressed = CompressGzip(Encoding.UTF8.GetBytes(text)), pathBytes = compressed;string path = Path.Combine(directory, filename), integrity = Sha256Bytes(pathBytes);
        AtomicWrite(path, pathBytes);
        try { AtomicWrite(path + ".sha256", Encoding.ASCII.GetBytes(integrity + "  " + filename + Environment.NewLine)); }
        catch { TryDelete(path); throw; }
        return created;
    }

    private Dictionary<string, object> VerifySnapshot(string path)
    {
        if (!File.Exists(path + ".sha256")) throw new InvalidDataException("The matching SHA-256 file is missing.");
        byte[] stored = ReadAllBytesWithRetry(path, ManifestLimit);string checksum = ReadText(path + ".sha256", 1024).Trim(), filename = Path.GetFileName(path);
        string[] parts = checksum.Split((char[])null, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length != 2 || parts[1] != filename || parts[0].Length != 64 || !String.Equals(parts[0], Sha256Bytes(stored), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The backup SHA-256 integrity check failed.");
        byte[] clear = filename.EndsWith(".json.gz", StringComparison.OrdinalIgnoreCase) ? DecompressGzip(stored, ManifestLimit) : stored;string text;
        try { text = new UTF8Encoding(false, true).GetString(clear); }
        catch (DecoderFallbackException) { throw new InvalidDataException("The backup is not valid UTF-8 JSON."); }
        Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(text));
        if (Convert.ToInt32(envelope["backupVersion"]) != 1 || !(envelope["created"] is string) || !(envelope["contentHash"] is string) || !envelope.ContainsKey("database")) throw new InvalidDataException("The backup format is invalid.");
        Dictionary<string, object> database = ObjectDictionary(envelope["database"]);
        if (!String.Equals(Convert.ToString(envelope["contentHash"]), StateHash(database), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The backup content hash does not match its records.");
        database = MigrateDatabaseObject(database);envelope["database"] = database;
        return envelope;
    }

    private bool TryLatestVerifiedSnapshot(string directory, string logicalSystemId, out string path, out Dictionary<string, object> envelope, List<string> rejected)
    {
        path = null;envelope = null;
        foreach (string candidate in SnapshotPaths(directory).Take(SnapshotLimit))
        {
            try { Dictionary<string, object> verified = VerifySnapshot(candidate), database = ObjectDictionary(verified["database"]);object[] systems = ObjectArray(database["systems"]);if (systems.Length != 1 || !String.Equals(Convert.ToString(ObjectDictionary(systems[0])["id"]), logicalSystemId, StringComparison.Ordinal)) throw new InvalidDataException("The backup belongs to a different information system.");path = candidate;envelope = verified;return true; }
            catch (Exception ex) { if (rejected != null) rejected.Add(Path.GetFileName(candidate) + ": " + CleanLine(ex.Message, 300)); }
        }
        return false;
    }

    private string LatestCreated(string directory)
    {
        foreach (string candidate in SnapshotPaths(directory).Take(SnapshotLimit)) { try { return Convert.ToString(VerifySnapshot(candidate)["created"]); } catch { } }
        return null;
    }

    private IEnumerable<string> SnapshotPaths(string directory)
    {
        if (!Directory.Exists(directory)) return Enumerable.Empty<string>();
        return Directory.EnumerateFiles(directory, "user-tracker-*", SearchOption.TopDirectoryOnly).Where(path => path.EndsWith(".json", StringComparison.OrdinalIgnoreCase) || path.EndsWith(".json.gz", StringComparison.OrdinalIgnoreCase)).OrderByDescending(path => Path.GetFileName(path), StringComparer.Ordinal);
    }

    private static byte[] CompressGzip(byte[] clear)
    {
        using (var memory = new MemoryStream())
        {
            using (var gzip = new GZipStream(memory, CompressionLevel.Optimal, true)) gzip.Write(clear, 0, clear.Length);
            return memory.ToArray();
        }
    }

    private static byte[] DecompressGzip(byte[] compressed, long maximumBytes)
    {
        using (var input = new MemoryStream(compressed, false))
        using (var gzip = new GZipStream(input, CompressionMode.Decompress))
        using (var output = new MemoryStream())
        {
            var buffer = new byte[64 * 1024];int read;
            while ((read = gzip.Read(buffer, 0, buffer.Length)) > 0) { if (output.Length + read > maximumBytes) throw new InvalidDataException("The decompressed backup exceeds the safety limit.");output.Write(buffer, 0, read); }
            return output.ToArray();
        }
    }

    private static string ManifestChecksumText(string hash)
    {
        return hash.ToLowerInvariant() + "  " + ManifestFilename + Environment.NewLine;
    }

    private static void WriteManifestChecksum(string manifestPath, string hash)
    {
        if (String.IsNullOrWhiteSpace(hash) || !Regex.IsMatch(hash, "^[a-fA-F0-9]{64}$")) throw new InvalidDataException("The database manifest SHA-256 value is invalid.");
        AtomicWrite(manifestPath + ".sha256", Encoding.ASCII.GetBytes(ManifestChecksumText(hash)));
    }

    private static string VerifyManifestChecksum(string manifestPath, bool allowMissing)
    {
        string expected = ReadManifestChecksumHash(manifestPath, allowMissing);if (!IsSha256(expected)) return null;
        string actual = Sha256Bytes(ReadAllBytesWithRetry(manifestPath, ManifestLimit));
        if (!String.Equals(expected, actual, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The live database failed its SHA-256 integrity check. Full Access is blocked until an operator restores a verified backup.");
        return actual;
    }

    private Dictionary<string, object> ValidateDatabase(string text)
    {
        if (Encoding.UTF8.GetByteCount(text) > ManifestLimit) throw new InvalidDataException("The database manifest exceeds the 50 MB safety limit.");
        Dictionary<string, object> value;
        try { value = ObjectDictionary(json.DeserializeObject(text)); }
        catch (Exception) { throw new InvalidDataException("The database manifest is invalid JSON."); }
        return MigrateDatabaseObject(value);
    }
    private static Dictionary<string, object> MigrateDatabaseObject(Dictionary<string, object> value)
    {
        int version = value.ContainsKey("version") ? Convert.ToInt32(value["version"], CultureInfo.InvariantCulture) : 1;
        if (version == 1) { if (!value.ContainsKey("systems") || !value.ContainsKey("users")) throw new InvalidDataException("The database manifest format is invalid.");value["version"] = 2;version = 2; }
        if (version == 2) { value["version"] = 3;version = 3; }
        if (version == 3) { value["version"] = 4;version = 4; }
        if (version == 4) { value["version"] = 5;value["minimumApplicationVersion"] = CurrentApplicationVersion;value["lastWriterVersion"] = CurrentApplicationVersion;version = 5; }
        if (version == 5) { value["version"] = 6;value["recognitionAliases"] = new object[0];version = 6; }
        if (version == 6) { value["version"] = 7;version = 7; }if (version == 7) { value["version"] = 8;version = 8; }if (version == 8) { value["version"] = 9;version = 9; }if (version == 9) { value["version"] = 10;version = 10; }if (version == 10) { value["version"] = 11;version = 11; }if (version == 11) { value["version"] = 12;version = 12; } // v7 adds optional systems[].timeZone, v8 optional systems[].organizationContacts, v9 optional systems[].pendingEvidenceMoves, v10 optional users[].complianceLog, v11 optional systems[].requirementPolicy, and v12 optional systems[].organizationNoticePolicies; older clients drop them, so they must refuse newer versions.
        if (version != 12 || !value.ContainsKey("systems") || !value.ContainsKey("users") || !value.ContainsKey("recognitionAliases")) throw new InvalidDataException("The database manifest format is invalid or uses a newer unsupported schema.");
        string minimumVersion = RequiredBoundedString(value, "minimumApplicationVersion", 40, false, "database"), lastWriterVersion = RequiredBoundedString(value, "lastWriterVersion", 40, false, "database");
        if (CompareApplicationVersions(minimumVersion, CurrentApplicationVersion) > 0) throw new InvalidDataException("This shared system requires A.U.D.I.T. " + CleanLine(minimumVersion, 40) + " or newer. Install the current approved release before opening this system.");
        if (!ValidApplicationVersion(lastWriterVersion)) throw new InvalidDataException("The database manifest contains an invalid writer version.");
        object[] systems = ObjectArray(value["systems"]), users = ObjectArray(value["users"]);
        if (systems.Length > 1000 || users.Length > 100000) throw new InvalidDataException("The database manifest exceeds its record limits.");
        var systemIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (object raw in systems)
        {
            Dictionary<string, object> system = ObjectDictionary(raw);string id = RequiredBoundedString(system, "id", 100, false, "system"), name = RequiredBoundedString(system, "name", 200, false, "system");
            RequiredBoundedString(system, "type", 200, true, "system");RequiredBoundedString(system, "organization", 200, true, "system");RequiredBoolean(system, "archived", "system");ValidateSystemTimeZone(system);ValidateSystemOrganizationContacts(system);ValidateSystemPendingEvidenceMoves(system);ValidateSystemRequirementPolicy(system);ValidateSystemOrganizationNoticePolicies(system);
            if (!systemIds.Add(id)) throw new InvalidDataException("The database contains a duplicate system ID: " + CleanLine(id, 100) + ".");
            if (String.IsNullOrWhiteSpace(name)) throw new InvalidDataException("A system name cannot be blank.");
        }
        var userIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (object raw in users)
        {
            Dictionary<string, object> user = ObjectDictionary(raw);
            if (!user.ContainsKey("affiliatedOrganizations")) user["affiliatedOrganizations"] = new object[0];if (!user.ContainsKey("privilegedUsernames")) user["privilegedUsernames"] = new object[0];if (!user.ContainsKey("privilegedTypes")) user["privilegedTypes"] = new object[0];if (!user.ContainsKey("changes")) user["changes"] = new object[0];if (!user.ContainsKey("exceptions")) user["exceptions"] = new object[0];if (!user.ContainsKey("extractionProvenance")) user["extractionProvenance"] = new Dictionary<string, object>();
            foreach (object changeRaw in ObjectArray(user["changes"]))
            {
                Dictionary<string, object> change = ObjectDictionary(changeRaw);
                // Historical releases did not always persist these non-identity arrays.
                // Empty defaults preserve the recorded action without weakening validation
                // for timestamps, actors, descriptions, roles, or evidence records.
                if (!change.ContainsKey("rolesBefore")) change["rolesBefore"] = new object[0];
                if (!change.ContainsKey("rolesAfter")) change["rolesAfter"] = new object[0];
                if (!change.ContainsKey("files")) change["files"] = new object[0];
            }
            string id = RequiredBoundedString(user, "id", 100, false, "user"), systemId = RequiredBoundedString(user, "systemId", 100, false, "user");
            if (!userIds.Add(id)) throw new InvalidDataException("The database contains a duplicate user ID: " + CleanLine(id, 100) + ".");
            if (!systemIds.Contains(systemId)) throw new InvalidDataException("A user references an unknown information system.");
            RequiredBoundedString(user, "organization", 200, true, "user");ValidateStringArray(user, "affiliatedOrganizations", 50, 200, "user");RequiredBoundedString(user, "last", 100, true, "user");RequiredBoundedString(user, "first", 100, true, "user");RequiredBoundedString(user, "middle", 10, true, "user");RequiredBoundedString(user, "email", 254, true, "user");RequiredBoolean(user, "disabled", "user");
            ValidateStringArray(user, "roles", 20, 100, "user");foreach (string role in ObjectArray(user["roles"]).Cast<object>().Select(item => Convert.ToString(item, CultureInfo.InvariantCulture))) if (role != "General" && role != "Privileged" && role != "DTA") throw new InvalidDataException("A user contains an unsupported role.");
            ValidateStringArray(user, "privilegedUsernames", 50, 200, "user");ValidateStringArray(user, "privilegedTypes", 50, 200, "user");
            object[] artifacts = RequiredArray(user, "artifacts", 100, "user");foreach (object artifactRaw in artifacts) ValidateArtifactRecord(ObjectDictionary(artifactRaw));
            object[] changes = RequiredArray(user, "changes", 10000, "user");foreach (object changeRaw in changes) ValidateChangeRecord(ObjectDictionary(changeRaw));
            object[] exceptions = RequiredArray(user, "exceptions", 1000, "user");foreach (object exceptionRaw in exceptions) ValidateExceptionRecord(ObjectDictionary(exceptionRaw));
            ValidateExtractionProvenance(ObjectDictionary(user["extractionProvenance"]));ValidateUserComplianceLog(user);
        }
        object[] aliases = RequiredArray(value, "recognitionAliases", 100000, "database");var aliasIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (object raw in aliases) { Dictionary<string, object> alias = ObjectDictionary(raw);string id = RequiredBoundedString(alias, "id", 100, false, "recognition alias"), systemId = RequiredBoundedString(alias, "systemId", 100, false, "recognition alias"), userId = OptionalBoundedString(alias, "userId", 100, "recognition alias");if (!aliasIds.Add(id) || !systemIds.Contains(systemId) || (userId != null && !userIds.Contains(userId))) throw new InvalidDataException("A recognition alias has an invalid or duplicate relationship.");RequiredBoundedString(alias, "normalizedPattern", 1000, false, "recognition alias");RequiredBoundedString(alias, "organization", 200, false, "recognition alias");OptionalBoundedString(alias, "artifactKind", 100, "recognition alias");RequiredBoundedString(alias, "operator", 500, false, "recognition alias");RequiredBoundedString(alias, "createdAtUtc", 50, false, "recognition alias");RequiredBoundedString(alias, "originalFilename", 500, false, "recognition alias");foreach (object filename in RequiredArray(alias, "affectedFilenames", 100, "recognition alias")) if (!(filename is string) || String.IsNullOrWhiteSpace((string)filename) || ((string)filename).Length > 500 || ((string)filename).IndexOfAny(new[] { '\r', '\n', '\0' }) >= 0) throw new InvalidDataException("A recognition alias contains an invalid affected filename.");OptionalBoundedString(alias, "revokedAtUtc", 50, "recognition alias");OptionalBoundedString(alias, "revokedBy", 500, "recognition alias"); }
        return value;
    }
    private static string RequiredBoundedString(Dictionary<string, object> record, string key, int maximum, bool allowEmpty, string label)
    {
        object raw;if (!record.TryGetValue(key, out raw) || !(raw is string)) throw new InvalidDataException("A " + label + " record has an invalid " + key + " field.");
        string value = (string)raw;if (value.Length > maximum || value.IndexOfAny(new[] { '\r', '\n', '\0' }) >= 0 || (!allowEmpty && String.IsNullOrWhiteSpace(value))) throw new InvalidDataException("A " + label + " record has an invalid " + key + " field.");return value;
    }

    private static string OptionalBoundedString(Dictionary<string, object> record, string key, int maximum, string label)
    {
        if (!record.ContainsKey(key) || record[key] == null) return null;return RequiredBoundedString(record, key, maximum, true, label);
    }

    private static void RequiredBoolean(Dictionary<string, object> record, string key, string label) { if (!record.ContainsKey(key) || !(record[key] is bool)) throw new InvalidDataException("A " + label + " record has an invalid " + key + " field."); }

    private static object[] RequiredArray(Dictionary<string, object> record, string key, int maximum, string label)
    {
        object raw;if (!record.TryGetValue(key, out raw)) throw new InvalidDataException("A " + label + " record is missing " + key + ".");object[] values = ObjectArray(raw);if (values.Length > maximum) throw new InvalidDataException("A " + label + " record exceeds the " + key + " limit.");return values;
    }

    private static void ValidateStringArray(Dictionary<string, object> record, string key, int maximumItems, int maximumLength, string label)
    {
        foreach (object raw in RequiredArray(record, key, maximumItems, label)) { string value = raw as string;if (value == null || value.Length > maximumLength || value.IndexOfAny(new[] { '\r', '\n', '\0' }) >= 0) throw new InvalidDataException("A " + label + " record has an invalid " + key + " value."); }
    }

    private static void ValidateArtifactRecord(Dictionary<string, object> artifact)
    {
        RequiredBoundedString(artifact, "kind", 100, false, "artifact");string filename = RequiredBoundedString(artifact, "filename", 500, false, "artifact");string hash = OptionalBoundedString(artifact, "sha256", 64, "artifact"), path = OptionalBoundedString(artifact, "path", 32767, "artifact"), source = OptionalBoundedString(artifact, "source", 30, "artifact");OptionalBoundedString(artifact, "storedAt", 50, "artifact");OptionalBoundedString(artifact, "storedBy", 500, "artifact");OptionalBoundedString(artifact, "recognitionAliasId", 100, "artifact");if (artifact.ContainsKey("recognitionReviewRequired")) RequiredBoolean(artifact, "recognitionReviewRequired", "artifact");
        if (!String.Equals(filename, Path.GetFileName(filename), StringComparison.Ordinal) || filename == "." || filename == "..") throw new InvalidDataException("An artifact contains an invalid stored filename.");
        if (hash != null && !IsSha256(hash)) throw new InvalidDataException("An artifact contains an invalid SHA-256 value.");
        if (path != null && (path.IndexOfAny(new[] { '\r', '\n', '\0', ':' }) >= 0 || Path.IsPathRooted(path) || path.Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries).Any(part => part == "." || part == ".."))) throw new InvalidDataException("An artifact contains an invalid stored path.");
        if (source != null && source != "Manual Add" && source != "Manual Update" && source != "Sync") throw new InvalidDataException("An artifact contains an unsupported source.");
    }

    private static void ValidateChangeRecord(Dictionary<string, object> change)
    {
        RequiredBoundedString(change, "timestamp", 50, false, "change");RequiredBoundedString(change, "actor", 500, true, "change");RequiredBoundedString(change, "action", 500, false, "change");RequiredBoundedString(change, "description", 500, true, "change");ValidateStringArray(change, "rolesBefore", 20, 100, "change");ValidateStringArray(change, "rolesAfter", 20, 100, "change");ValidateStringArray(change, "files", 100, 500, "change");
    }

    private static void ValidateExceptionRecord(Dictionary<string, object> exception)
    {
        RequiredBoundedString(exception, "id", 100, false, "exception");RequiredBoundedString(exception, "artifact", 100, false, "exception");RequiredBoundedString(exception, "reason", 500, false, "exception");RequiredBoundedString(exception, "approvedBy", 200, false, "exception");RequiredBoundedString(exception, "createdAt", 50, false, "exception");RequiredBoundedString(exception, "createdBy", 500, false, "exception");string expires = RequiredBoundedString(exception, "expiresOn", 10, false, "exception");OptionalBoundedString(exception, "revokedAt", 50, "exception");OptionalBoundedString(exception, "revokedBy", 500, "exception");DateTime parsed;if (!DateTime.TryParseExact(expires, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out parsed)) throw new InvalidDataException("An exception has an invalid expiration date.");
    }

    private static void ValidateDatabaseObject(Dictionary<string, object> value) { MigrateDatabaseObject(value); }

    private string StateHash(Dictionary<string, object> database)
    {
        var state = new Dictionary<string, object> { { "systems", database["systems"] }, { "users", database["users"] } };
        return Sha256(json.Serialize(state));
    }
}
