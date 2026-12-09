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


// Storage transactions and their recovery.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    private string BeginTransaction(string root, string operation, string source, string destination, string sourceHash, string destinationHash)
    {
        string directory = SupportDirectory(root, "Storage Transactions");
        string transactionGuid = Guid.NewGuid().ToString("N");
        string id = DateTime.UtcNow.ToString("yyyyMMddTHHmmssfffffffZ", CultureInfo.InvariantCulture) + "-" + transactionGuid;
        // Keep the timestamped identifier in the journal payload, but use the shorter
        // GUID-only leaf name so transaction recovery also works from long CI, VPN,
        // OneDrive, and organization paths on legacy Windows filesystem APIs.
        string path = Path.Combine(directory, "transaction-" + transactionGuid + ".json");
        var value = new Dictionary<string, object> { { "version", StorageTransactionVersion }, { "id", id }, { "operation", operation }, { "createdAtUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "source", RelativeOrSelf(root, source) }, { "destination", RelativeOrSelf(root, destination) }, { "sourceHash", sourceHash ?? "" }, { "destinationHash", destinationHash ?? "" }, { "state", "prepared" } };
        AtomicWrite(Path.Combine(directory, StorageTransactionPendingFilename), Encoding.ASCII.GetBytes("1" + Environment.NewLine));AtomicWrite(path, Encoding.UTF8.GetBytes(json.Serialize(value)));return path;
    }

    private void RecoverTransactions(string root)
    {
        string directory = SupportDirectory(root, "Storage Transactions");
        string[] paths = Directory.EnumerateFiles(directory, "transaction-*.json", SearchOption.TopDirectoryOnly).OrderBy(path => path, StringComparer.Ordinal).Take(1001).ToArray();
        if (paths.Length > 1000) throw new InvalidDataException("The recoverable storage transaction count exceeds the safety limit.");
        foreach (string path in paths)
        {
            Dictionary<string, object> item;
            try { item = ObjectDictionary(json.DeserializeObject(ReadText(path, 1024 * 1024))); }
            catch (Exception error) { throw new InvalidDataException("A storage transaction journal is unreadable: " + Path.GetFileName(path) + ". " + CleanLine(error.Message, 200)); }
            if (Convert.ToInt32(item["version"], CultureInfo.InvariantCulture) != StorageTransactionVersion) throw new InvalidDataException("A storage transaction uses an unsupported version.");
            string operation = Convert.ToString(item["operation"], CultureInfo.InvariantCulture), source = SafeRelativeOrSelf(root, Convert.ToString(item["source"], CultureInfo.InvariantCulture)), destination = SafeRelativeOrSelf(root, Convert.ToString(item["destination"], CultureInfo.InvariantCulture)), sourceHash = Convert.ToString(item["sourceHash"], CultureInfo.InvariantCulture), destinationHash = Convert.ToString(item["destinationHash"], CultureInfo.InvariantCulture);
            if (operation == "compression" || operation == "compression-delete-source")
            {
                bool removeVerifiedSource = operation == "compression-delete-source";
                if (File.Exists(destination))
                {
                    string validationError;if (!TryValidateEvidenceFile(destination, out validationError)) { if (File.Exists(source)) { TryDelete(destination);CompleteTransaction(path);continue; } throw new InvalidDataException("An interrupted evidence compression left an invalid ZIP without its source PDF."); }
                    if (!String.IsNullOrEmpty(sourceHash) && !String.Equals(sourceHash, EvidencePdfSha256(destination), StringComparison.OrdinalIgnoreCase)) { CompleteTransaction(path);continue; }
                    if (File.Exists(source))
                    {
                        if (!String.IsNullOrEmpty(sourceHash) && !String.Equals(sourceHash, EvidencePdfSha256(source), StringComparison.OrdinalIgnoreCase)) { CompleteTransaction(path);continue; }
                        if (removeVerifiedSource && !String.IsNullOrEmpty(sourceHash)) { File.Delete(source);if (File.Exists(source)) throw new IOException("An interrupted evidence compression could not remove its verified source PDF."); }
                    }
                    CompleteTransaction(path);continue;
                }
                if (File.Exists(source)) { CompleteTransaction(path);continue; }
                throw new InvalidDataException("An interrupted evidence compression lost both source and destination files.");
            }
            if (operation == "rework-extract" || operation == "unarchive-extract")
            {
                string extractionLabel = operation == "rework-extract" ? "Rework" : "Unarchive";
                bool extractSourceExists = File.Exists(source), extractDestinationExists = File.Exists(destination);
                if (extractDestinationExists)
                {
                    string validationError;if (!TryValidateEvidenceFile(destination, out validationError) || !destination.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) { if (extractSourceExists) { TryDelete(destination);CompleteTransaction(path);continue; } throw new InvalidDataException("An interrupted " + extractionLabel + " extraction left an invalid destination PDF."); }
                    if (!String.IsNullOrEmpty(destinationHash) && !String.Equals(destinationHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) { CompleteTransaction(path);continue; }
                    if (extractSourceExists)
                    {
                        if (!String.IsNullOrEmpty(sourceHash) && !String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(source)), StringComparison.OrdinalIgnoreCase)) { CompleteTransaction(path);continue; }
                    }
                    CompleteTransaction(path);continue;
                }
                if (extractSourceExists) { CompleteTransaction(path);continue; }
                throw new InvalidDataException("An interrupted " + extractionLabel + " extraction lost both source and destination files.");
            }
            if (operation == "manifest-write")
            {
                if (!File.Exists(destination)) { CompleteTransaction(path);continue; }
                string currentHash = Sha256Bytes(File.ReadAllBytes(destination));
                if ((!String.IsNullOrEmpty(destinationHash) && String.Equals(currentHash, destinationHash, StringComparison.OrdinalIgnoreCase)) || (!String.IsNullOrEmpty(sourceHash) && String.Equals(currentHash, sourceHash, StringComparison.OrdinalIgnoreCase))) { WriteManifestChecksum(destination, currentHash);CompleteTransaction(path);continue; }
                throw new InvalidDataException("An interrupted manifest transaction could not be reconciled safely.");
            }
            bool sourceExists = File.Exists(source), destinationExists = File.Exists(destination);
            if (!sourceExists && destinationExists)
            {
                if (!String.IsNullOrEmpty(sourceHash) && !String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("A recovered file move failed its SHA-256 integrity check.");
                CompleteTransaction(path);continue;
            }
            if (sourceExists && !destinationExists) { CompleteTransaction(path);continue; }
            if (sourceExists && destinationExists && !String.IsNullOrEmpty(sourceHash) && String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) { TryDelete(destination);CompleteTransaction(path);continue; }
            if (sourceExists && destinationExists) { CompleteTransaction(path);continue; }
            throw new InvalidDataException("An interrupted file transaction lost both its source and destination: " + Path.GetFileName(path) + ".");
        }
        RefreshTransactionPendingMarker(directory);
    }

    private static string RelativeOrSelf(string root, string path) { return String.Equals(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar), Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase) ? "." : Relative(root, path).Replace(Path.DirectorySeparatorChar, '/'); }
    private static string SafeRelativeOrSelf(string root, string relative) { return relative == "." ? root : SafeRelativePath(root, relative); }
    private static void CompleteTransaction(string path) { if (File.Exists(path)) File.Delete(path);RefreshTransactionPendingMarker(Path.GetDirectoryName(path)); }
    private static void RefreshTransactionPendingMarker(string directory)
    {
        if (String.IsNullOrWhiteSpace(directory) || !Directory.Exists(directory)) return;
        if (!Directory.EnumerateFiles(directory, "transaction-*.json", SearchOption.TopDirectoryOnly).Any()) TryDelete(Path.Combine(directory, StorageTransactionPendingFilename));
    }
    private static void FailAfter(string stage) { if (String.Equals(FailAfterStageForTests, stage, StringComparison.Ordinal)) { FailAfterStageForTests = null;throw new IOException("Injected interruption after " + stage + "."); } }
}
