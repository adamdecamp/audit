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


// The published-evidence catalog and its shards and sidecar checksums.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    private List<string> RecordPublishedEvidence(string root, List<PublicationEvidence> staged, Dictionary<string, object> database)
    {
        var recoveries = new List<string>();
        if (staged == null || staged.Count == 0) return recoveries;
        string directory = SupportDirectory(root, PublicationDirectoryName);Dictionary<string, Dictionary<string, object>> shardReferences = EnsurePublishedEvidenceShards(root);
        foreach (var group in staged.GroupBy(item => PublicationOrganization(item.Relative), StringComparer.OrdinalIgnoreCase))
        {
            string organization = group.Key;var damaged = new List<string>();var records = LoadPublishedEvidence(root, organization, damaged);
            if (damaged.Count > 0)
            {
                records = RebuildPublishedEvidenceRecords(root, organization, database);
                recoveries.Add("Recovered the " + organization + " publication-receipt cache from " + records.Count.ToString(CultureInfo.InvariantCulture) + " verified database evidence reference(s) after its prior SHA-256 check failed. Evidence files and the master database were preserved.");
            }
            foreach (PublicationEvidence item in group)
            {
                var info = new FileInfo(item.Destination);info.Refresh();if (!info.Exists) throw new FileNotFoundException("A published evidence file disappeared before its publication receipt was recorded.", item.Destination);
                string relative = item.Relative.Replace('\\', '/');records[relative] = new Dictionary<string, object> { { "operationKey", item.OperationKey ?? Sha256("publish-file-v1\n" + relative.ToUpperInvariant() + "\n" + item.SourceSha256.ToLowerInvariant() + "\n" + item.PdfSha256.ToLowerInvariant()) }, { "path", relative }, { "size", info.Length }, { "lastModifiedUnixMs", new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds() }, { "sha256", item.Sha256 }, { "publishedAtUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "publishedBy", actor } };
            }
            Dictionary<string, object> reference = WritePublishedEvidenceShard(directory, organization, records);shardReferences[organization] = reference;
        }
        WritePublishedEvidenceCatalog(directory, shardReferences);
        return recoveries;
    }

    private Dictionary<string, Dictionary<string, object>> LoadPublishedEvidence(string root, string organization = null, List<string> damagedOrganizations = null)
    {
        var result = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);string directory = Path.Combine(root, SystemDirectoryName, PublicationDirectoryName), path = Path.Combine(directory, PublicationIndexFilename);Dictionary<string, Dictionary<string, object>> references;
        if (TryReadPublishedEvidenceCatalog(path, out references))
        {
            IEnumerable<Dictionary<string, object>> selected = String.IsNullOrWhiteSpace(organization) ? references.Values : references.Where(item => String.Equals(item.Key, organization, StringComparison.OrdinalIgnoreCase)).Select(item => item.Value);
            foreach (Dictionary<string, object> reference in selected)
            {
                string referencedOrganization = Convert.ToString(reference["organization"], CultureInfo.InvariantCulture);
                try { LoadPublishedEvidenceShard(directory, reference, result); }
                catch (InvalidDataException) { if (damagedOrganizations != null && !damagedOrganizations.Contains(referencedOrganization, StringComparer.OrdinalIgnoreCase)) damagedOrganizations.Add(referencedOrganization); }
                catch (FileNotFoundException) { if (damagedOrganizations != null && !damagedOrganizations.Contains(referencedOrganization, StringComparer.OrdinalIgnoreCase)) damagedOrganizations.Add(referencedOrganization); }
                catch (DirectoryNotFoundException) { if (damagedOrganizations != null && !damagedOrganizations.Contains(referencedOrganization, StringComparer.OrdinalIgnoreCase)) damagedOrganizations.Add(referencedOrganization); }
            }
            return result;
        }
        return LoadLegacyPublishedEvidence(path, organization);
    }

    private Dictionary<string, Dictionary<string, object>> EnsurePublishedEvidenceShards(string root)
    {
        string directory = SupportDirectory(root, PublicationDirectoryName), catalogPath = Path.Combine(directory, PublicationIndexFilename);Dictionary<string, Dictionary<string, object>> references;
        if (TryReadPublishedEvidenceCatalog(catalogPath, out references)) return references;
        references = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        Dictionary<string, Dictionary<string, object>> legacy = LoadLegacyPublishedEvidence(catalogPath, null);
        foreach (var group in legacy.Values.GroupBy(item => PublicationOrganization(Convert.ToString(item["path"], CultureInfo.InvariantCulture)), StringComparer.OrdinalIgnoreCase)) references[group.Key] = WritePublishedEvidenceShard(directory, group.Key, group.ToDictionary(item => Convert.ToString(item["path"], CultureInfo.InvariantCulture), item => item, StringComparer.OrdinalIgnoreCase));
        WritePublishedEvidenceCatalog(directory, references);return references;
    }

    private bool TryReadPublishedEvidenceCatalog(string path, out Dictionary<string, Dictionary<string, object>> references)
    {
        references = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        try
        {
            if (!File.Exists(path) || !File.Exists(path + ".sha256")) return false;byte[] bytes = ReadAllBytesWithRetry(path, SyncIndexLimit);if (!VerifySidecarChecksum(path, bytes)) return false;
            Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(new UTF8Encoding(false, true).GetString(bytes)));if (!envelope.ContainsKey("storageFormat") || !String.Equals(Convert.ToString(envelope["storageFormat"], CultureInfo.InvariantCulture), PublicationIndexStorageFormat, StringComparison.Ordinal)) return false;
            object[] shards = ObjectArray(envelope["shards"]);if (shards.Length > 1000) return false;
            foreach (object value in shards) { Dictionary<string, object> reference = ObjectDictionary(value);string organization = ValidOrganizationName(Convert.ToString(reference["organization"], CultureInfo.InvariantCulture)), file = Convert.ToString(reference["file"], CultureInfo.InvariantCulture), hash = Convert.ToString(reference["sha256"], CultureInfo.InvariantCulture);if (!String.Equals(file, Path.GetFileName(file), StringComparison.Ordinal) || !file.StartsWith("published-", StringComparison.Ordinal) || !file.EndsWith(".json", StringComparison.Ordinal) || !IsSha256(hash)) return false;references[organization] = reference; }
            return true;
        }
        catch { references.Clear();return false; }
    }

    private Dictionary<string, Dictionary<string, object>> LoadLegacyPublishedEvidence(string path, string organization)
    {
        var result = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        try
        {
            if (!File.Exists(path) || !File.Exists(path + ".sha256")) return result;byte[] bytes = ReadAllBytesWithRetry(path, SyncIndexLimit);if (!VerifySidecarChecksum(path, bytes)) return result;
            Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(new UTF8Encoding(false, true).GetString(bytes)));if (!envelope.ContainsKey("items") || Convert.ToInt32(envelope["version"], CultureInfo.InvariantCulture) != PublicationIndexVersion) return result;LoadPublishedEvidenceItems(ObjectArray(envelope["items"]), organization, result);
        }
        catch { result.Clear(); }
        return result;
    }

    private void LoadPublishedEvidenceShard(string directory, Dictionary<string, object> reference, Dictionary<string, Dictionary<string, object>> result)
    {
        string referencedOrganization = ValidOrganizationName(Convert.ToString(reference["organization"], CultureInfo.InvariantCulture)), file = Convert.ToString(reference["file"], CultureInfo.InvariantCulture), expected = Convert.ToString(reference["sha256"], CultureInfo.InvariantCulture), path = Path.Combine(directory, PublicationIndexShardDirectoryName, file);byte[] bytes = ReadAllBytesWithRetry(path, SyncIndexLimit);
        if (!String.Equals(Sha256Bytes(bytes), expected, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A published-evidence organization shard failed its SHA-256 check.");
        Dictionary<string, object> envelope;
        try { envelope = ObjectDictionary(json.DeserializeObject(new UTF8Encoding(false, true).GetString(bytes))); }
        catch (Exception) { throw new InvalidDataException("A published-evidence organization shard contains invalid JSON."); }
        string envelopeOrganization = envelope.ContainsKey("organization") ? Convert.ToString(envelope["organization"], CultureInfo.InvariantCulture) : "";
        if (!envelope.ContainsKey("version") || !envelope.ContainsKey("items") || Convert.ToInt32(envelope["version"], CultureInfo.InvariantCulture) != PublicationIndexShardVersion) throw new InvalidDataException("A published-evidence organization shard uses an unsupported version.");
        if (!String.Equals(envelopeOrganization, referencedOrganization, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A published-evidence organization shard is assigned to the wrong organization.");
        LoadPublishedEvidenceItems(ObjectArray(envelope["items"]), referencedOrganization, result);
    }

    private static void LoadPublishedEvidenceItems(object[] items, string organization, Dictionary<string, Dictionary<string, object>> result)
    {
        if (items.Length > 100000) throw new InvalidDataException("The published-evidence provenance index exceeds its safety limit.");
        foreach (object value in items)
        {
            Dictionary<string, object> item = ObjectDictionary(value);string relative = Convert.ToString(item["path"], CultureInfo.InvariantCulture);long size = Convert.ToInt64(item["size"], CultureInfo.InvariantCulture), modified = Convert.ToInt64(item["lastModifiedUnixMs"], CultureInfo.InvariantCulture);string hash = Convert.ToString(item["sha256"], CultureInfo.InvariantCulture);
            if (String.IsNullOrWhiteSpace(relative) || size < 0 || modified < 0 || !IsSha256(hash) || !String.IsNullOrWhiteSpace(organization) && !String.Equals(PublicationOrganization(relative), organization, StringComparison.OrdinalIgnoreCase)) continue;result[relative] = item;
        }
    }

    private Dictionary<string, object> WritePublishedEvidenceShard(string directory, string organization, Dictionary<string, Dictionary<string, object>> records)
    {
        if (records.Count > 100000) throw new InvalidDataException("A published-evidence organization shard exceeds its safety limit.");
        string cleanOrganization = ValidOrganizationName(organization), filename = "published-" + Sha256(cleanOrganization.ToUpperInvariant()).Substring(0, 20) + ".json", shardDirectory = Path.Combine(directory, PublicationIndexShardDirectoryName), path = Path.Combine(shardDirectory, filename);Directory.CreateDirectory(shardDirectory);
        var envelope = new Dictionary<string, object> { { "version", PublicationIndexShardVersion }, { "organization", cleanOrganization }, { "updatedAtUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "items", records.Values.OrderBy(value => Convert.ToString(value["path"], CultureInfo.InvariantCulture), StringComparer.OrdinalIgnoreCase).Cast<object>().ToArray() } };
        byte[] bytes = Encoding.UTF8.GetBytes(json.Serialize(envelope));if (bytes.LongLength > SyncIndexLimit) throw new InvalidDataException("A published-evidence organization shard exceeds its size limit.");AtomicWrite(path, bytes);return new Dictionary<string, object> { { "organization", cleanOrganization }, { "file", filename }, { "sha256", Sha256Bytes(bytes) }, { "count", records.Count } };
    }

    private void WritePublishedEvidenceCatalog(string directory, Dictionary<string, Dictionary<string, object>> references)
    {
        string path = Path.Combine(directory, PublicationIndexFilename);var envelope = new Dictionary<string, object> { { "version", PublicationIndexVersion }, { "storageFormat", PublicationIndexStorageFormat }, { "updatedAtUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "shards", references.Values.OrderBy(value => Convert.ToString(value["organization"], CultureInfo.InvariantCulture), StringComparer.OrdinalIgnoreCase).Cast<object>().ToArray() } };
        byte[] bytes = Encoding.UTF8.GetBytes(json.Serialize(envelope));if (bytes.LongLength > SyncIndexLimit) throw new InvalidDataException("The published-evidence catalog exceeds its size limit.");AtomicWrite(path, bytes);AtomicWrite(path + ".sha256", Encoding.ASCII.GetBytes(Sha256Bytes(bytes) + "  " + PublicationIndexFilename + Environment.NewLine));
    }

    private static bool VerifySidecarChecksum(string path, byte[] bytes)
    {
        string[] checksumParts = File.ReadAllText(path + ".sha256", Encoding.ASCII).Trim().Split((char[])null, StringSplitOptions.RemoveEmptyEntries);return checksumParts.Length == 2 && String.Equals(checksumParts[1], Path.GetFileName(path), StringComparison.Ordinal) && String.Equals(checksumParts[0], Sha256Bytes(bytes), StringComparison.OrdinalIgnoreCase);
    }

    private static string PublicationOrganization(string relative)
    {
        string[] parts = (relative ?? "").Replace('\\', '/').Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);if (parts.Length < 3 || !String.Equals(parts[0], "Organizations", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A published-evidence receipt has an invalid organization path.");return ValidOrganizationName(parts[1]);
    }

    private static bool PublishedEvidenceMatches(Dictionary<string, Dictionary<string, object>> published, string relative, long size, long modified)
    {
        Dictionary<string, object> item;if (published == null || !published.TryGetValue(relative, out item)) return false;
        try { return Convert.ToInt64(item["size"], CultureInfo.InvariantCulture) == size && Convert.ToInt64(item["lastModifiedUnixMs"], CultureInfo.InvariantCulture) == modified; }
        catch { return false; }
    }
}
