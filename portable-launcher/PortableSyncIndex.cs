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


// The folder scan, its Sync journal and change hints, the local manifest cache, and the Sync index.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    public string Scan(string systemId) { return Scan(systemId, "legacy", false); }

    public string Scan(string systemId, string ruleSetVersion, bool fullRescan)
    {
        Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(ScanWithJournal(systemId, ruleSetVersion, fullRescan, null, true)));
        return json.Serialize(ObjectArray(envelope["items"]));
    }

    public string ScanWithJournal(string systemId, string ruleSetVersion, bool fullRescan) { return ScanWithJournal(systemId, ruleSetVersion, fullRescan, null, true); }

    public string ScanWithJournal(string systemId, string ruleSetVersion, bool fullRescan, string organization)
    {
        return ScanWithJournal(systemId, ruleSetVersion, fullRescan, organization, true);
    }

    public string ScanWithJournal(string systemId, string ruleSetVersion, bool fullRescan, string organization, bool legacyImport)
    {
        string cleanRuleSet = CleanLine(ruleSetVersion, 100);
        if (String.IsNullOrWhiteSpace(cleanRuleSet)) throw new InvalidDataException("The Sync rule-set version is missing.");
        lock (RootLock(systemId))
        {
            string sharedRoot = Root(systemId), root = SyncOperationRoot(systemId, fullRescan, legacyImport), cleanOrganization = String.IsNullOrWhiteSpace(organization) ? null : ValidOrganizationName(organization), scanRoot = OrganizationScopeRoot(root, cleanOrganization), journalRuleSet = cleanRuleSet + "|scope=" + (cleanOrganization ?? "system") + "|mode=" + (legacyImport ? "legacy" : "daily");bool dailyIncomingOnly = !legacyImport && !fullRescan, scanningSharedRoot = String.Equals(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar), Path.GetFullPath(sharedRoot).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase);Dictionary<string, Dictionary<string, object>> publishedEvidence = scanningSharedRoot ? LoadPublishedEvidence(sharedRoot, cleanOrganization) : null, localAliases = scanningSharedRoot ? null : LocalEvidenceAliases(systemId);
            RecoverTransactions(root);
            SyncJournalState journal = StartOrResumeSyncJournal(root, journalRuleSet, fullRescan);
            using (var journalWriter = new SyncJournalWriter(this, journal.Path))
            {
            FailAfter("scan-start");
            Dictionary<string, Dictionary<string, object>> allPrevious = LoadSyncIndex(root, cleanRuleSet, cleanOrganization), previous = fullRescan ? new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase) : allPrevious;
            var result = new List<Dictionary<string, object>>();
            var next = new List<Dictionary<string, object>>();
            var validations = new List<PendingEvidenceValidation>();
            int discoveredFiles = 0, unchangedFiles = 0;
            var enumerationTimer = Stopwatch.StartNew();
            if (cleanOrganization != null) foreach (KeyValuePair<string, Dictionary<string, object>> item in allPrevious) if (!PathInOrganizationScope(item.Key, cleanOrganization)) next.Add(IndexItem(item.Value));
            var pending = new Stack<Tuple<string, int, bool>>();
            pending.Push(Tuple.Create(scanRoot, 0, false));
            while (pending.Count > 0)
            {
                Tuple<string, int, bool> current = pending.Pop();
                if (current.Item2 > 25) throw new InvalidDataException("Folder nesting limit exceeded.");
                DirectoryScanEntry[] directoryEntries = EnumerateDirectoryEntries(root, current.Item1);
                foreach (DirectoryScanEntry directoryEntry in directoryEntries.Where(item => !item.IsDirectory))
                {
                    string file = directoryEntry.Path;
                    discoveredFiles++;
                    if (discoveredFiles >= 100000) throw new InvalidDataException("File scan limit exceeded.");
                    string filename = Path.GetFileName(file), relative = Relative(root, file).Replace(Path.DirectorySeparatorChar, '/');
                    if (dailyIncomingOnly && !IsOrganizationIntakeEvidencePath(relative) && !IsOrganizationReworkEvidencePath(relative)) continue;
                    Dictionary<string, object> localAlias;if (localAliases != null && localAliases.TryGetValue(relative, out localAlias)) { if (!Convert.ToBoolean(localAlias["pending"], CultureInfo.InvariantCulture)) continue;relative = Convert.ToString(localAlias["destination"], CultureInfo.InvariantCulture); }
                    bool reworkEvidence = IsOrganizationReworkEvidencePath(relative);
                    if (current.Item2 == 0 && (String.Equals(filename, "tracker-active-session.json", StringComparison.OrdinalIgnoreCase) || String.Equals(filename, "tracker-exclusive-session.lock", StringComparison.OrdinalIgnoreCase) || String.Equals(filename, ManifestFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(filename, ManifestChecksumFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(filename, SyncIndexFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(filename, SyncIndexChecksumFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(filename, RenamerQueueFilename, StringComparison.OrdinalIgnoreCase))) continue;
                    bool supportedExtension = filename.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) || filename.EndsWith(".zip", StringComparison.OrdinalIgnoreCase), historicalSaar = current.Item3 && supportedExtension && LooksLikeSaarFilename(filename);
                    if (current.Item3 && !historicalSaar) continue;
                    long journalSize = supportedExtension && directoryEntry.HasMetadata ? directoryEntry.Size : 0L, journalModified = supportedExtension && directoryEntry.HasMetadata ? directoryEntry.LastModifiedUnixMs : 0L;string journalMetadataError = "";
                    bool journalMetadataRead = !supportedExtension || directoryEntry.HasMetadata || TryReadFileMetadata(file, out journalSize, out journalModified, out journalMetadataError);
                    bool externalSharedAddition = supportedExtension && scanningSharedRoot && !PublishedEvidenceMatches(publishedEvidence, relative, journalSize, journalModified);
                    Dictionary<string, object> resumed;
                    if ((!legacyImport || !reworkEvidence) && journal.Completed.TryGetValue(relative, out resumed) && resumed.ContainsKey("cacheable") && Convert.ToBoolean(resumed["cacheable"], CultureInfo.InvariantCulture) && JournalItemMatches(resumed, filename, journalSize, journalModified))
                    {
                        Dictionary<string, object> indexed;bool indexUnchanged = previous.TryGetValue(relative, out indexed) && JournalItemMatches(indexed, filename, journalSize, journalModified);
                        var resumedItem = new Dictionary<string, object>(resumed);resumedItem["unchanged"] = indexUnchanged;resumedItem["resumed"] = true;resumedItem["externalSharedAddition"] = externalSharedAddition;
                        result.Add(resumedItem);journal.ResumedFiles++;
                        if (indexUnchanged) unchangedFiles++;
                        bool resumedCacheable = resumed.ContainsKey("cacheable") && Convert.ToBoolean(resumed["cacheable"], CultureInfo.InvariantCulture);
                        if (resumedCacheable) next.Add(IndexItem(resumedItem));
                        continue;
                    }
                    Dictionary<string, object> indexedItem = null;
                    bool indexedUnchanged = (!legacyImport || !reworkEvidence) && supportedExtension && previous.TryGetValue(relative, out indexedItem) && JournalItemMatches(indexedItem, filename, journalSize, journalModified);
                    if (indexedUnchanged)
                    {
                        var unchangedItem = new Dictionary<string, object>(indexedItem);unchangedItem["unchanged"] = true;unchangedItem["externalSharedAddition"] = externalSharedAddition;
                        result.Add(unchangedItem);next.Add(IndexItem(unchangedItem));unchangedFiles++;
                        continue;
                    }
                    journalWriter.Append(new Dictionary<string, object> { { "type", "file" }, { "state", "pending" }, { "path", relative }, { "name", CleanLine(filename, 500) }, { "size", journalSize }, { "lastModifiedUnixMs", journalModified }, { "timestampUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) } });
                    FailAfter("scan-file-pending");
                    if (!supportedExtension)
                    {
                        var rejected = new Dictionary<string, object> { { "name", CleanLine(filename, 500) }, { "path", relative }, { "size", journalSize }, { "lastModifiedUnixMs", journalModified }, { "accepted", false }, { "error", "Only PDF evidence or a ZIP containing one PDF is accepted." }, { "unchanged", false }, { "cacheable", true } };
                        result.Add(rejected);AppendSyncJournalResult(journalWriter, rejected, "rejected");
                        continue;
                    }
                    long size = journalSize, lastModifiedUnixMs = journalModified;string metadataError = journalMetadataError;
                    if (!journalMetadataRead)
                    {
                        var rejected = new Dictionary<string, object> { { "name", CleanLine(filename, 500) }, { "path", relative }, { "size", 0L }, { "lastModifiedUnixMs", 0L }, { "accepted", false }, { "error", "File metadata could not be read after network-aware retries: " + metadataError }, { "unchanged", false }, { "cacheable", false } };
                        result.Add(rejected);AppendSyncJournalResult(journalWriter, rejected, "rejected");
                        continue;
                    }
                    validations.Add(new PendingEvidenceValidation { File = file, Filename = filename, Relative = relative, Size = size, LastModifiedUnixMs = lastModifiedUnixMs, HistoricalSaar = historicalSaar, ExternalSharedAddition = externalSharedAddition });
                }
                foreach (DirectoryScanEntry directoryEntry in PrioritizedDirectories(directoryEntries))
                {
                    string directory = directoryEntry.Path;
                    string name = Path.GetFileName(directory);
                    if (!scanningSharedRoot && IsCompleteStorageDirectory(name)) continue;
                    bool permanentSaarArchive = IsPermanentSaarArchiveDirectory(name);
                    if (IsReworkStorageDirectory(name)) continue;
                    bool incoming = IsIncomingStorageDirectory(name), artifactStorage = IsArtifactStorageDirectory(directory), managedStorage = IsManagedStorageDirectory(name) || incoming || artifactStorage;
                    if (current.Item3) continue;
                    if (dailyIncomingOnly && managedStorage && !incoming) continue;
                    if (permanentSaarArchive) continue;
                    if (!dailyIncomingOnly && managedStorage && !incoming && !((fullRescan || legacyImport) && artifactStorage)) continue;
                    if (directoryEntry.IsReparsePoint || !directoryEntry.HasAttributes && IsScanReparsePoint(root, directory)) continue;
                    pending.Push(Tuple.Create(directory, current.Item2 + 1, permanentSaarArchive));
                }
            }
            enumerationTimer.Stop();
            var validationTimer = Stopwatch.StartNew();
            var validationResults = new ConcurrentDictionary<string, EvidenceValidationResult>(StringComparer.OrdinalIgnoreCase);
            int validationConcurrency = 1;
            if (validations.Count > 0)
            {
                EvidenceValidationResult probe = ValidateEvidenceFromLocalStage(root, validations[0]);
                validationResults[validations[0].Relative] = probe;
                validationConcurrency = AdaptiveValidationConcurrency(root, probe.DurationMilliseconds, validations.Count);
                if (validations.Count > 1)
                {
                    var options = new ParallelOptions { MaxDegreeOfParallelism = validationConcurrency };
                    Parallel.ForEach(validations.Skip(1), options, pendingValidation => validationResults[pendingValidation.Relative] = ValidateEvidenceFromLocalStage(root, pendingValidation));
                }
            }
            long stagedBytes = 0L, maxValidationDurationMs = 0L;int slowValidationFiles = 0;
            foreach (PendingEvidenceValidation pendingValidation in validations)
            {
                EvidenceValidationResult validation = validationResults[pendingValidation.Relative];stagedBytes += validation.StagedBytes;maxValidationDurationMs = Math.Max(maxValidationDurationMs, validation.DurationMilliseconds);if (validation.DurationMilliseconds >= 2000) slowValidationFiles++;
                string cleanName = CleanLine(pendingValidation.Filename, 500), cleanError = CleanLine(validation.Error, 300);
                var item = new Dictionary<string, object> { { "name", cleanName }, { "path", pendingValidation.Relative }, { "size", pendingValidation.Size }, { "lastModifiedUnixMs", pendingValidation.LastModifiedUnixMs }, { "accepted", validation.Accepted }, { "error", cleanError }, { "encryptedPdf", validation.EncryptedPdf }, { "externalSharedAddition", pendingValidation.ExternalSharedAddition }, { "unchanged", false } };
                result.Add(item);
                if (validation.Cacheable) next.Add(new Dictionary<string, object> { { "name", cleanName }, { "path", pendingValidation.Relative }, { "size", pendingValidation.Size }, { "lastModifiedUnixMs", pendingValidation.LastModifiedUnixMs }, { "accepted", validation.Accepted }, { "error", cleanError }, { "encryptedPdf", validation.EncryptedPdf }, { "externalSharedAddition", pendingValidation.ExternalSharedAddition } });
                item["cacheable"] = validation.Cacheable;AppendSyncJournalResult(journalWriter, item, validation.Accepted ? "validated" : "rejected");item.Remove("cacheable");
            }
            validationTimer.Stop();
            journalWriter.Flush();
            SaveSyncIndex(root, cleanRuleSet, next, cleanOrganization);
            journalWriter.Append(new Dictionary<string, object> { { "type", "run-state" }, { "state", "indexed" }, { "timestampUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }, { "files", result.Count } });
            journalWriter.Flush();
            var diagnostics = new Dictionary<string, object> { { "enumerationDurationMs", enumerationTimer.ElapsedMilliseconds }, { "validationDurationMs", validationTimer.ElapsedMilliseconds }, { "discoveredFiles", discoveredFiles }, { "changedFiles", validations.Count }, { "unchangedFiles", unchangedFiles }, { "externalSharedAdditions", result.Count(item => item.ContainsKey("externalSharedAddition") && Convert.ToBoolean(item["externalSharedAddition"], CultureInfo.InvariantCulture)) }, { "stagedBytes", stagedBytes }, { "validationConcurrency", validationConcurrency }, { "slowValidationFiles", slowValidationFiles }, { "maxValidationDurationMs", maxValidationDurationMs }, { "networkRoot", IsNetworkRoot(root) } };
            return json.Serialize(new Dictionary<string, object> { { "version", SyncJournalVersion }, { "runId", journal.RunId }, { "resumedFiles", journal.ResumedFiles }, { "items", result.ToArray() }, { "diagnostics", diagnostics } });
            }
        }
    }

    public string ListEvidenceLocations(string systemId) { return ListEvidenceLocations(systemId, null); }

    public string ListEvidenceLocations(string systemId, string organization) { return ListEvidenceLocations(systemId, organization, false); }

    public string ListEvidenceLocations(string systemId, string organization, bool fullRescan)
    {
        lock (RootLock(systemId))
        {
            string sharedRoot = Root(systemId), localRoot = LocalEvidenceRoot(systemId), cleanOrganization = String.IsNullOrWhiteSpace(organization) ? null : ValidOrganizationName(organization);RecoverTransactions(localRoot);
            var result = new List<Dictionary<string, object>>();var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);int skippedZips = 0, skippedArchives = 0;
            CollectEvidenceLocations(localRoot, cleanOrganization, result, seen, ref skippedZips, ref skippedArchives);
            var localAliases = LocalEvidenceAliases(systemId);foreach (Dictionary<string, object> item in result) { Dictionary<string, object> alias;if (localAliases.TryGetValue(Convert.ToString(item["path"], CultureInfo.InvariantCulture), out alias)) item["path"] = alias["destination"]; }seen = new HashSet<string>(result.Select(item => Convert.ToString(item["path"], CultureInfo.InvariantCulture)), StringComparer.OrdinalIgnoreCase);
            if (fullRescan) { RecoverTransactions(sharedRoot);CollectEvidenceLocations(sharedRoot, cleanOrganization, result, seen, ref skippedZips, ref skippedArchives); }
            else CollectRecordedEvidenceLocations(systemId, cleanOrganization, result, seen);
            return json.Serialize(new Dictionary<string, object> { { "items", result.ToArray() }, { "skippedZips", skippedZips }, { "skippedArchives", skippedArchives } });
        }
    }

    private void CollectRecordedEvidenceLocations(string systemId, string organization, List<Dictionary<string, object>> result, HashSet<string> seen)
    {
        Dictionary<string, object> database = ReadWorkingDatabase(systemId);if (database == null) return;
        foreach (object value in ObjectArray(database["users"]))
        {
            Dictionary<string, object> user = ObjectDictionary(value);
            if (user.ContainsKey("disabled") && Convert.ToBoolean(user["disabled"], CultureInfo.InvariantCulture)) continue;
            string userOrganization = Convert.ToString(user["organization"], CultureInfo.InvariantCulture);
            if (organization != null && !String.Equals(userOrganization, organization, StringComparison.OrdinalIgnoreCase)) continue;
            foreach (object artifactValue in ObjectArray(user["artifacts"]))
            {
                Dictionary<string, object> artifact = ObjectDictionary(artifactValue);
                string filename = Convert.ToString(artifact["filename"], CultureInfo.InvariantCulture), relative = artifact.ContainsKey("path") ? Convert.ToString(artifact["path"], CultureInfo.InvariantCulture) : "";
                if (String.IsNullOrWhiteSpace(filename)) continue;
                if (String.IsNullOrWhiteSpace(relative)) relative = "Organizations/" + ValidOrganizationName(userOrganization) + "/" + OrganizationArtifactStorageFolder(ArtifactStorageFolder(Convert.ToString(artifact["kind"], CultureInfo.InvariantCulture)), userOrganization) + "/" + filename;
                relative = relative.Replace('\\', '/');
                if (ContainsManagedStorageDirectory(relative) || !seen.Add(relative)) continue;
                if (result.Count >= 100000) throw new InvalidDataException("Evidence location limit exceeded.");
                result.Add(new Dictionary<string, object> { { "name", filename }, { "path", relative }, { "recorded", true } });
            }
        }
    }

    private static void CollectEvidenceLocations(string root, string organization, List<Dictionary<string, object>> result, HashSet<string> seen, ref int skippedZips, ref int skippedArchives)
    {
            string scanRoot = OrganizationScopeRoot(root, organization);if (!Directory.Exists(scanRoot)) return;
            var pending = new Stack<Tuple<string, int>>();pending.Push(Tuple.Create(scanRoot, 0));
            while (pending.Count > 0)
            {
                Tuple<string, int> current = pending.Pop();
                if (current.Item2 > 25) throw new InvalidDataException("Folder nesting limit exceeded while refreshing evidence locations.");
                DirectoryScanEntry[] directoryEntries = EnumerateDirectoryEntries(root, current.Item1);
                foreach (DirectoryScanEntry directoryEntry in directoryEntries.Where(item => !item.IsDirectory))
                {
                    string file = directoryEntry.Path;
                    if (result.Count >= 100000) throw new InvalidDataException("Evidence location limit exceeded.");
                    string filename = Path.GetFileName(file);
                    if (current.Item2 == 0 && (String.Equals(filename, "tracker-active-session.json", StringComparison.OrdinalIgnoreCase) || String.Equals(filename, "tracker-exclusive-session.lock", StringComparison.OrdinalIgnoreCase) || String.Equals(filename, ManifestFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(filename, ManifestChecksumFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(filename, SyncIndexFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(filename, SyncIndexChecksumFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(filename, RenamerQueueFilename, StringComparison.OrdinalIgnoreCase))) continue;
                    if (!filename.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) && !filename.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) continue;if (filename.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) skippedZips++;
                    string relative = Relative(root, file).Replace(Path.DirectorySeparatorChar, '/');long size = directoryEntry.HasMetadata ? directoryEntry.Size : 0L, modified = directoryEntry.HasMetadata ? directoryEntry.LastModifiedUnixMs : 0L;string metadataError = "";
                    if (!seen.Add(relative)) continue;
                    if (!directoryEntry.HasMetadata && !TryReadFileMetadata(file, out size, out modified, out metadataError)) { result.Add(new Dictionary<string, object> { { "name", CleanLine(filename, 500) }, { "path", relative }, { "error", "File metadata could not be read after network-aware retries: " + metadataError } });continue; }
                    result.Add(new Dictionary<string, object> { { "name", CleanLine(filename, 500) }, { "path", relative }, { "size", size }, { "lastModifiedUnixMs", modified } });
                }
                foreach (DirectoryScanEntry directoryEntry in PrioritizedDirectories(directoryEntries))
                {
                    string directory = directoryEntry.Path;
                    string name = Path.GetFileName(directory);
                    if (IsCompleteStorageDirectory(name) || IsManagedStorageDirectory(name)) { if (name.EndsWith(" Archive", StringComparison.OrdinalIgnoreCase)) skippedArchives++;continue; }
                    if (!directoryEntry.IsReparsePoint && (directoryEntry.HasAttributes || !IsScanReparsePoint(root, directory))) pending.Push(Tuple.Create(directory, current.Item2 + 1));
                }
            }
    }

    public string ListArchivedEvidenceLocations(string systemId, string organization)
    {
        lock (RootLock(systemId))
        {
            string root = LocalEvidenceRoot(systemId), cleanOrganization = ValidOrganizationName(organization);RecoverTransactions(root);
            var result = new List<Dictionary<string, object>>();
            foreach (string file in EnumerateOrganizationArchiveFiles(root, cleanOrganization))
            {
                long size = 0L, modified = 0L;string metadataError;
                if (!TryReadFileMetadata(file, out size, out modified, out metadataError)) continue;
                result.Add(new Dictionary<string, object> { { "name", CleanLine(Path.GetFileName(file), 500) }, { "path", Relative(root, file).Replace(Path.DirectorySeparatorChar, '/') }, { "size", size }, { "lastModifiedUnixMs", modified } });
            }
            return json.Serialize(new Dictionary<string, object> { { "items", result.ToArray() } });
        }
    }

    public string CommitSyncJournal(string systemId, string runId)
    {
        ValidateSessionId(runId);
        lock (RootLock(systemId))
        {
            // Daily journals belong to the workspace cache; full-scan journals belong
            // to the mapped-root cache. Both directories are local to this computer.
            string directory = LocalPerformanceCacheDirectory(LocalWorkspaceRoot(systemId), "Sync Journals"), path = Path.Combine(directory, "sync-" + runId + ".jsonl");
            if (!File.Exists(path)) { directory = LocalPerformanceCacheDirectory(Root(systemId), "Sync Journals");path = Path.Combine(directory, "sync-" + runId + ".jsonl"); }
            // A journal is resumability metadata, not the authoritative commit.
            // The browser finalizes it only after the protected local database has
            // already been saved. A pruned or previously finalized journal must
            // therefore be an idempotent success instead of rolling the UI back to
            // stale file actions that may already have moved their sources.
            if (!File.Exists(path)) return json.Serialize(new Dictionary<string, object> { { "committed", true }, { "alreadyFinalized", true }, { "journalMissing", true } });
            AppendSyncJournal(path, new Dictionary<string, object> { { "type", "run-state" }, { "state", "committed" }, { "timestampUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) } });
            PruneSyncJournals(directory);
            return "{\"committed\":true}";
        }
    }

    private SyncJournalState StartOrResumeSyncJournal(string root, string ruleSetVersion, bool fullRescan)
    {
        string directory = LocalPerformanceCacheDirectory(root, "Sync Journals");
        if (!fullRescan)
        {
            foreach (string candidate in Directory.EnumerateFiles(directory, "sync-*.jsonl", SearchOption.TopDirectoryOnly).OrderByDescending(Path.GetFileName))
            {
                SyncJournalState resumed = ReadResumableSyncJournal(candidate, ruleSetVersion);
                if (resumed != null) return resumed;
            }
        }
        string runId = DateTime.UtcNow.ToString("yyyyMMddTHHmmssfffffffZ", CultureInfo.InvariantCulture) + "-" + Guid.NewGuid().ToString("N"), path = Path.Combine(directory, "sync-" + runId + ".jsonl");
        var state = new SyncJournalState { Path = path, RunId = runId, RuleSetVersion = ruleSetVersion };
        AppendSyncJournal(path, new Dictionary<string, object> { { "type", "run" }, { "version", SyncJournalVersion }, { "runId", runId }, { "ruleSetVersion", ruleSetVersion }, { "state", "running" }, { "startedAtUtc", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) } });
        return state;
    }

    private SyncJournalState ReadResumableSyncJournal(string path, string ruleSetVersion)
    {
        try
        {
            var info = new FileInfo(path);if (!info.Exists || info.Length <= 0 || info.Length > JournalLimit) return null;
            var state = new SyncJournalState { Path = path };
            bool header = false, committed = false;
            foreach (string line in File.ReadLines(path, Encoding.UTF8))
            {
                if (String.IsNullOrWhiteSpace(line)) continue;
                Dictionary<string, object> item = ObjectDictionary(json.DeserializeObject(line));
                string type = item.ContainsKey("type") ? Convert.ToString(item["type"], CultureInfo.InvariantCulture) : "";
                if (type == "run")
                {
                    if (Convert.ToInt32(item["version"], CultureInfo.InvariantCulture) != SyncJournalVersion) return null;
                    state.RunId = Convert.ToString(item["runId"], CultureInfo.InvariantCulture);state.RuleSetVersion = Convert.ToString(item["ruleSetVersion"], CultureInfo.InvariantCulture);header = true;
                }
                else if (type == "file" && item.ContainsKey("path") && item.ContainsKey("state"))
                {
                    string itemState = Convert.ToString(item["state"], CultureInfo.InvariantCulture), relative = Convert.ToString(item["path"], CultureInfo.InvariantCulture);
                    if (itemState == "validated" || itemState == "rejected") state.Completed[relative] = item;
                }
                else if (type == "run-state" && String.Equals(Convert.ToString(item["state"], CultureInfo.InvariantCulture), "committed", StringComparison.Ordinal)) committed = true;
            }
            if (!header || committed || !String.Equals(state.RuleSetVersion, ruleSetVersion, StringComparison.Ordinal) || String.IsNullOrWhiteSpace(state.RunId)) return null;
            return state;
        }
        catch { return null; }
    }

    private void AppendSyncJournalResult(string path, Dictionary<string, object> item, string state)
    {
        var entry = new Dictionary<string, object>(item);entry["type"] = "file";entry["state"] = state;entry["timestampUtc"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
        entry.Remove("unchanged");entry.Remove("resumed");AppendSyncJournal(path, entry);
    }

    private static void AppendSyncJournalResult(SyncJournalWriter writer, Dictionary<string, object> item, string state)
    {
        var entry = new Dictionary<string, object>(item);entry["type"] = "file";entry["state"] = state;entry["timestampUtc"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
        entry.Remove("unchanged");entry.Remove("resumed");writer.Append(entry);
    }

    private void AppendSyncJournal(string path, Dictionary<string, object> item)
    {
        string line = json.Serialize(item) + Environment.NewLine;
        AppendSyncJournalLines(path, new List<string> { line }, Encoding.UTF8.GetByteCount(line));
    }

    private void AppendSyncJournalLines(string path, IList<string> lines, int expectedBytes)
    {
        if (lines == null || lines.Count == 0) return;
        var builder = new StringBuilder(Math.Max(expectedBytes, 256));
        foreach (string line in lines) builder.Append(line);
        byte[] bytes = Encoding.UTF8.GetBytes(builder.ToString());
        var info = new FileInfo(path);if (info.Exists && info.Length + bytes.Length > JournalLimit) throw new InvalidDataException("The resumable Sync journal exceeds the 100 MB limit.");
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        using (var stream = OpenCompatibleFileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read, Math.Max(8192, Math.Min(bytes.Length, 65536)))) { stream.Write(bytes, 0, bytes.Length);FlushCompatible(stream); }
    }

    private static bool JournalItemMatches(Dictionary<string, object> item, string filename, long size, long modified)
    {
        try { return String.Equals(Convert.ToString(item["name"], CultureInfo.InvariantCulture), filename, StringComparison.OrdinalIgnoreCase) && Convert.ToInt64(item["size"], CultureInfo.InvariantCulture) == size && Convert.ToInt64(item["lastModifiedUnixMs"], CultureInfo.InvariantCulture) == modified && item.ContainsKey("accepted") && item.ContainsKey("error"); }
        catch { return false; }
    }

    private static Dictionary<string, object> IndexItem(Dictionary<string, object> item)
    {
        var indexed = new Dictionary<string, object> { { "name", item["name"] }, { "path", item["path"] }, { "size", item["size"] }, { "lastModifiedUnixMs", item["lastModifiedUnixMs"] }, { "accepted", item["accepted"] }, { "error", item["error"] } };
        if (item.ContainsKey("encryptedPdf")) indexed["encryptedPdf"] = item["encryptedPdf"];
        if (item.ContainsKey("externalSharedAddition")) indexed["externalSharedAddition"] = item["externalSharedAddition"];
        return indexed;
    }

    private static void PruneSyncJournals(string directory)
    {
        if (!Directory.Exists(directory)) return;
        foreach (string stale in Directory.EnumerateFiles(directory, "sync-*.jsonl", SearchOption.TopDirectoryOnly).OrderByDescending(Path.GetFileName).Skip(30)) TryDelete(stale);
    }

    private void StartChangeWatcher(string systemId, string root)
    {
        try
        {
            string organizations = Path.Combine(root, "Organizations");
            if (!Directory.Exists(organizations))
            {
                lock (changeHintGate)
                {
                    ChangeHintState unavailable;
                    if (!changeHints.TryGetValue(systemId, out unavailable)) changeHints[systemId] = unavailable = new ChangeHintState();
                    unavailable.Overflowed = true;
                }
                return;
            }
            var watcher = new FileSystemWatcher(organizations) { IncludeSubdirectories = true, NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size, InternalBufferSize = 64 * 1024 };
            FileSystemEventHandler changed = delegate(object sender, FileSystemEventArgs eventArgs) { RecordChangeHint(systemId, organizations, eventArgs.FullPath); };
            RenamedEventHandler renamed = delegate(object sender, RenamedEventArgs eventArgs) { RecordChangeHint(systemId, organizations, eventArgs.OldFullPath);RecordChangeHint(systemId, organizations, eventArgs.FullPath); };
            ErrorEventHandler failed = delegate { lock (changeHintGate) { ChangeHintState state;if (!changeHints.TryGetValue(systemId, out state)) changeHints[systemId] = state = new ChangeHintState();state.Overflowed = true;state.LastEventUtc = DateTime.UtcNow; } };
            watcher.Created += changed;watcher.Changed += changed;watcher.Deleted += changed;watcher.Renamed += renamed;watcher.Error += failed;watcher.EnableRaisingEvents = true;
            lock (mapGate)
            {
                FileSystemWatcher previous;if (changeWatchers.TryGetValue(systemId, out previous)) try { previous.Dispose(); } catch { }
                changeWatchers[systemId] = watcher;
            }
            lock (changeHintGate) if (!changeHints.ContainsKey(systemId)) changeHints[systemId] = new ChangeHintState();
        }
        catch
        {
            lock (changeHintGate) { ChangeHintState state;if (!changeHints.TryGetValue(systemId, out state)) changeHints[systemId] = state = new ChangeHintState();state.Overflowed = true; }
        }
    }

    private void RecordChangeHint(string systemId, string organizationsRoot, string path)
    {
        try
        {
            string relative = Relative(organizationsRoot, path);string[] parts = relative.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);if (parts.Length == 0 || ReservedOrganizationName(parts[0])) return;
            lock (changeHintGate) { ChangeHintState state;if (!changeHints.TryGetValue(systemId, out state)) changeHints[systemId] = state = new ChangeHintState();state.Organizations.Add(parts[0]);state.LastEventUtc = DateTime.UtcNow; }
        }
        catch { lock (changeHintGate) { ChangeHintState state;if (!changeHints.TryGetValue(systemId, out state)) changeHints[systemId] = state = new ChangeHintState();state.Overflowed = true; } }
    }

    private string SuggestedChangeHintOrganization(string systemId, out bool noChanges, out int dirtyCount)
    {
        lock (changeHintGate)
        {
            ChangeHintState state;if (!changeHints.TryGetValue(systemId, out state) || !state.Baselined || state.Overflowed) { noChanges = false;dirtyCount = state == null ? 0 : state.Organizations.Count;return null; }
            dirtyCount = state.Organizations.Count;noChanges = dirtyCount == 0;return dirtyCount == 1 ? state.Organizations.First() : null;
        }
    }

    private void CompleteChangeHintScan(string systemId, string organization, bool authoritativeSystemScan)
    {
        lock (changeHintGate)
        {
            ChangeHintState state;if (!changeHints.TryGetValue(systemId, out state)) changeHints[systemId] = state = new ChangeHintState();
            if (authoritativeSystemScan) { state.Baselined = true;state.Overflowed = false;state.Organizations.Clear(); }
            else if (!String.IsNullOrWhiteSpace(organization)) state.Organizations.Remove(organization);
        }
    }

    private static IEnumerable<DirectoryScanEntry> PrioritizedDirectories(DirectoryScanEntry[] entries)
    {
        IEnumerable<DirectoryScanEntry> directories = entries.Where(item => item.IsDirectory);
        if (String.IsNullOrWhiteSpace(threadPriorityOrganization)) return directories;
        // A watcher event only changes traversal order. Every in-scope directory is still
        // enumerated, so a missed or delayed network notification cannot hide evidence.
        return directories.OrderBy(item => String.Equals(Path.GetFileName(item.Path), threadPriorityOrganization, StringComparison.OrdinalIgnoreCase) ? 1 : 0);
    }

    private string LocalPerformanceCacheDirectory(string root, string purpose)
    {
        string rootKey = Sha256(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToUpperInvariant()).Substring(0, 24);
        string directory = Path.Combine(LocalCacheParent(), "performance-cache", rootKey, purpose);
        Directory.CreateDirectory(directory);
        return directory;
    }

    private string LocalCacheParent()
    {
        string parent = Path.GetDirectoryName(mappingCachePath);
        return String.IsNullOrWhiteSpace(parent) ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AUDIT", "Tracker") : parent;
    }

    // Performance Diagnostics was removed. Its timing logs sat in a "Performance" folder under this Windows
    // user's local cache, keyed by the shared folder or by the local workspace, so remove every one of them.
    // A linked (reparse-point) folder is skipped so a delete can never follow a link out of the cache.
    private void RemoveRetiredPerformanceLogs()
    {
        try
        {
            string cache = Path.Combine(LocalCacheParent(), "performance-cache");if (!Directory.Exists(cache)) return;
            foreach (string rootCache in Directory.EnumerateDirectories(cache))
            {
                string directory = Path.Combine(rootCache, "Performance");
                try { if (Directory.Exists(directory) && (File.GetAttributes(rootCache) & FileAttributes.ReparsePoint) == 0 && (File.GetAttributes(directory) & FileAttributes.ReparsePoint) == 0) Directory.Delete(directory, true); }
                catch { }
            }
        }
        catch { }
    }

    private static byte[] ManifestCacheEntropy()
    {
        return Encoding.UTF8.GetBytes("AUDIT verified local manifest cache v2");
    }

    private void SaveLocalManifestCache(string root, string manifest, string sharedSha256)
    {
        try
        {
            if (String.IsNullOrWhiteSpace(manifest)) return;
            ValidateDatabase(manifest);
            string contentHash = Sha256(manifest), sharedHash = IsSha256(sharedSha256) ? sharedSha256.ToLowerInvariant() : contentHash;
            long sharedLength = 0L, sharedModifiedUnixMs = 0L;string manifestPath = Path.Combine(root, SystemDirectoryName, ManifestFilename);
            try { var info = new FileInfo(manifestPath);info.Refresh();if (info.Exists) { sharedLength = info.Length;sharedModifiedUnixMs = new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds(); } } catch { }
            string now = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            var envelope = new Dictionary<string, object> { { "version", ManifestCacheVersion }, { "cachedAtUtc", now }, { "verifiedAtUtc", now }, { "sharedSha256", sharedHash }, { "contentSha256", contentHash }, { "sharedLength", sharedLength }, { "sharedModifiedUnixMs", sharedModifiedUnixMs }, { "manifest", manifest } };
            byte[] clear = Encoding.UTF8.GetBytes(json.Serialize(envelope)), encrypted = ProtectedData.Protect(clear, ManifestCacheEntropy(), DataProtectionScope.CurrentUser);
            AtomicWrite(Path.Combine(LocalPerformanceCacheDirectory(root, "Manifest"), LocalManifestCacheFilename), encrypted);
        }
        catch { }
    }

    private string ReadLocalManifestCache(string root, out string cachedAtUtc)
    {
        ManifestCacheRecord record = ReadLocalManifestCacheRecord(root);cachedAtUtc = record == null ? "" : record.CachedAtUtc;return record == null ? null : record.Manifest;
    }

    private ManifestCacheRecord ReadLocalManifestCacheRecord(string root)
    {
        string path = null;
        try
        {
            path = Path.Combine(LocalPerformanceCacheDirectory(root, "Manifest"), LocalManifestCacheFilename);
            if (!File.Exists(path) || new FileInfo(path).Length <= 0 || new FileInfo(path).Length > ManifestLimit * 2) return null;
            byte[] protectedBytes = File.ReadAllBytes(path);
            // A record already decrypted and validated is reused only while the encrypted file is
            // byte-for-byte the same; any other content goes through the full checks below.
            string protectedHash = Sha256Bytes(protectedBytes);
            lock (manifestCacheMemo) { ManifestCacheRecord remembered;if (manifestCacheMemo.TryGetValue(path + "|" + protectedHash, out remembered)) return remembered; }
            byte[] clear = ProtectedData.Unprotect(protectedBytes, ManifestCacheEntropy(), DataProtectionScope.CurrentUser);
            Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(new UTF8Encoding(false, true).GetString(clear)));
            if (Convert.ToInt32(envelope["version"], CultureInfo.InvariantCulture) != ManifestCacheVersion) return null;
            string manifest = Convert.ToString(envelope["manifest"], CultureInfo.InvariantCulture), hash = Convert.ToString(envelope["sharedSha256"], CultureInfo.InvariantCulture), contentHash = Convert.ToString(envelope["contentSha256"], CultureInfo.InvariantCulture), cachedAtUtc = Convert.ToString(envelope["cachedAtUtc"], CultureInfo.InvariantCulture), verifiedAtUtc = Convert.ToString(envelope["verifiedAtUtc"], CultureInfo.InvariantCulture);
            if (String.IsNullOrWhiteSpace(manifest) || !IsSha256(hash) || !IsSha256(contentHash) || !String.Equals(contentHash, Sha256(manifest), StringComparison.OrdinalIgnoreCase)) return null;
            ValidateDatabase(manifest);DateTime parsed, verified;if (!DateTime.TryParse(cachedAtUtc, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out parsed) || !DateTime.TryParse(verifiedAtUtc, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out verified)) return null;
            var record = new ManifestCacheRecord { Manifest = manifest, CachedAtUtc = cachedAtUtc, VerifiedAtUtc = verifiedAtUtc, SharedSha256 = hash.ToLowerInvariant(), ContentSha256 = contentHash.ToLowerInvariant(), SharedLength = Convert.ToInt64(envelope["sharedLength"], CultureInfo.InvariantCulture), SharedModifiedUnixMs = Convert.ToInt64(envelope["sharedModifiedUnixMs"], CultureInfo.InvariantCulture) };
            lock (manifestCacheMemo)
            {
                foreach (string stale in manifestCacheMemo.Keys.Where(key => key.StartsWith(path + "|", StringComparison.Ordinal)).ToArray()) manifestCacheMemo.Remove(stale);
                if (manifestCacheMemo.Count >= 8) manifestCacheMemo.Clear();
                manifestCacheMemo[path + "|" + protectedHash] = record;
            }
            return record;
        }
        catch { if (!String.IsNullOrWhiteSpace(path)) TryDelete(path);return null; }
    }

    private Dictionary<string, Dictionary<string, object>> LoadSyncIndex(string root, string ruleSetVersion, string organization = null)
    {
        var result = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        try
        {
            string directory = Path.Combine(root, SystemDirectoryName, SyncIndexDirectoryName);
            string[] paths = Directory.Exists(directory) ? (String.IsNullOrWhiteSpace(organization) ? Directory.EnumerateFiles(directory, "index-*.json", SearchOption.TopDirectoryOnly).ToArray() : new[] { Path.Combine(directory, SyncIndexShardFilename(organization)) }.Where(File.Exists).ToArray()) : new string[0];
            foreach (string indexPath in paths) LoadSyncIndexFile(root, indexPath, ruleSetVersion, SyncIndexVersion, result);
            if (result.Count > 0 || paths.Length > 0) return result;
            string legacyPath = SystemFile(root, SyncIndexFilename);
            if (File.Exists(legacyPath)) LoadSyncIndexFile(root, legacyPath, ruleSetVersion, 1, result);
            if (!String.IsNullOrWhiteSpace(organization)) foreach (string key in result.Keys.Where(key => !PathInOrganizationScope(key, organization)).ToArray()) result.Remove(key);
        }
        catch { return new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase); }
        return result;
    }

    private void LoadSyncIndexFile(string root, string indexPath, string ruleSetVersion, int expectedVersion, Dictionary<string, Dictionary<string, object>> result)
    {
        string checksumPath = indexPath + ".sha256", filename = Path.GetFileName(indexPath);if (!File.Exists(checksumPath)) return;
        string[] checksumParts = ReadText(checksumPath, 1024).Trim().Split((char[])null, StringSplitOptions.RemoveEmptyEntries);if (checksumParts.Length != 2 || !String.Equals(checksumParts[1], filename, StringComparison.Ordinal) || !IsSha256(checksumParts[0])) return;
        string expectedHash = checksumParts[0].ToLowerInvariant(), localPath = Path.Combine(LocalPerformanceCacheDirectory(root, "Sync Index Shards"), filename), text = null;
        try { if (File.Exists(localPath)) { string cached = File.ReadAllText(localPath, Encoding.UTF8);if (Encoding.UTF8.GetByteCount(cached) <= SyncIndexLimit && String.Equals(expectedHash, Sha256(cached), StringComparison.OrdinalIgnoreCase)) text = cached; } } catch { TryDelete(localPath); }
        if (text == null) { text = ReadText(indexPath, SyncIndexLimit);if (!String.Equals(expectedHash, Sha256(text), StringComparison.OrdinalIgnoreCase)) return;try { AtomicWrite(localPath, Encoding.UTF8.GetBytes(text)); } catch { TryDelete(localPath); } }
        Dictionary<string, object> envelope = ObjectDictionary(json.DeserializeObject(text));if (!envelope.ContainsKey("version") || Convert.ToInt32(envelope["version"], CultureInfo.InvariantCulture) != expectedVersion || !envelope.ContainsKey("ruleSetVersion") || !String.Equals(Convert.ToString(envelope["ruleSetVersion"], CultureInfo.InvariantCulture), ruleSetVersion, StringComparison.Ordinal) || !envelope.ContainsKey("files")) return;
        object[] files = ObjectArray(envelope["files"]);if (files.Length > 100000) return;
        foreach (object value in files)
        {
            Dictionary<string, object> item = ObjectDictionary(value);if (!item.ContainsKey("path") || !item.ContainsKey("name") || !item.ContainsKey("size") || !item.ContainsKey("lastModifiedUnixMs") || !item.ContainsKey("accepted") || !item.ContainsKey("error")) continue;
            string relative = Convert.ToString(item["path"], CultureInfo.InvariantCulture), name = Convert.ToString(item["name"], CultureInfo.InvariantCulture), error = Convert.ToString(item["error"], CultureInfo.InvariantCulture);long size = Convert.ToInt64(item["size"], CultureInfo.InvariantCulture), modified = Convert.ToInt64(item["lastModifiedUnixMs"], CultureInfo.InvariantCulture);
            string normalizedRelative = (relative ?? "").Replace('\\', '/');
            if (String.IsNullOrWhiteSpace(relative) || relative.Length > 32767 || relative.IndexOf('\0') >= 0 || normalizedRelative.StartsWith("System/", StringComparison.OrdinalIgnoreCase) || normalizedRelative.StartsWith("performance-cache/", StringComparison.OrdinalIgnoreCase) || normalizedRelative.IndexOf("/Sync Index/", StringComparison.OrdinalIgnoreCase) >= 0 || normalizedRelative.IndexOf("/Sync Index Shards/", StringComparison.OrdinalIgnoreCase) >= 0 || String.IsNullOrWhiteSpace(name) || name.Length > 500 || size < 0 || modified < 0 || error.Length > 300) continue;
            item["accepted"] = Convert.ToBoolean(item["accepted"], CultureInfo.InvariantCulture);if (item.ContainsKey("encryptedPdf")) item["encryptedPdf"] = Convert.ToBoolean(item["encryptedPdf"], CultureInfo.InvariantCulture);if (item.ContainsKey("externalSharedAddition")) item["externalSharedAddition"] = Convert.ToBoolean(item["externalSharedAddition"], CultureInfo.InvariantCulture);result[relative] = item;
        }
    }

    private static string SyncIndexShardFilename(string organization)
    {
        return String.IsNullOrWhiteSpace(organization) ? "index-root.json" : "index-org-" + Sha256(organization.Trim().ToUpperInvariant()).Substring(0, 20) + ".json";
    }

    private static string SyncIndexOrganization(string relative)
    {
        string[] parts = (relative ?? "").Replace('\\', '/').Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);return parts.Length >= 2 && String.Equals(parts[0], "Organizations", StringComparison.OrdinalIgnoreCase) ? parts[1] : "";
    }

    private void SaveSyncIndex(string root, string ruleSetVersion, List<Dictionary<string, object>> files, string organization = null)
    {
        string directory = Path.Combine(root, SystemDirectoryName, SyncIndexDirectoryName);Directory.CreateDirectory(directory);
        try
        {
            var groups = files.GroupBy(item => SyncIndexOrganization(Convert.ToString(item["path"], CultureInfo.InvariantCulture)), StringComparer.OrdinalIgnoreCase).ToDictionary(group => group.Key, group => group.ToList(), StringComparer.OrdinalIgnoreCase);
            if (!String.IsNullOrWhiteSpace(organization) && !groups.ContainsKey(organization)) groups[organization] = new List<Dictionary<string, object>>();
            var written = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (KeyValuePair<string, List<Dictionary<string, object>>> group in groups)
            {
                string filename = SyncIndexShardFilename(group.Key), indexPath = Path.Combine(directory, filename);written.Add(filename);
                string localPath = Path.Combine(LocalPerformanceCacheDirectory(root, "Sync Index Shards"), filename), currentHash = File.Exists(indexPath + ".sha256") ? ReadSyncIndexChecksum(indexPath + ".sha256", filename) : null;
                // An unchanged index keeps its earlier generation time, so its hash matches the shared checksum and
                // neither copy is rewritten. The content is still hashed in full.
                string previousGenerated = currentHash == null ? null : SyncIndexGeneratedAt(localPath), text = SyncIndexText(ruleSetVersion, group.Key, previousGenerated, group.Value), hash = Sha256(text);
                if (previousGenerated != null && !String.Equals(hash, currentHash, StringComparison.OrdinalIgnoreCase)) { text = SyncIndexText(ruleSetVersion, group.Key, null, group.Value);hash = Sha256(text); }
                byte[] bytes = Encoding.UTF8.GetBytes(text);if (bytes.LongLength > SyncIndexLimit) continue;
                if (String.Equals(hash, currentHash, StringComparison.OrdinalIgnoreCase) && SameFileLength(indexPath, bytes.LongLength) && SameFileLength(localPath, bytes.LongLength)) continue;
                if (!String.Equals(hash, currentHash, StringComparison.OrdinalIgnoreCase) || !SameFileLength(indexPath, bytes.LongLength)) { AtomicWrite(indexPath, bytes);AtomicWrite(indexPath + ".sha256", Encoding.ASCII.GetBytes(hash + "  " + filename + Environment.NewLine)); }
                try { AtomicWrite(localPath, bytes); } catch { }
            }
            if (String.IsNullOrWhiteSpace(organization))
            {
                foreach (string stale in Directory.EnumerateFiles(directory, "index-*.json", SearchOption.TopDirectoryOnly).Where(path => !written.Contains(Path.GetFileName(path))).ToArray()) { TryDelete(stale);TryDelete(stale + ".sha256"); }
                TryDelete(SystemFile(root, SyncIndexFilename));TryDelete(SystemFile(root, SyncIndexChecksumFilename));
            }
        }
        catch { }
    }

    private static string ReadSyncIndexChecksum(string path, string filename)
    {
        try { string[] parts = File.ReadAllText(path, Encoding.ASCII).Trim().Split((char[])null, StringSplitOptions.RemoveEmptyEntries);return parts.Length == 2 && String.Equals(parts[1], filename, StringComparison.Ordinal) && IsSha256(parts[0]) ? parts[0].ToLowerInvariant() : null; } catch { return null; }
    }

    public byte[] ReadRelativeFile(string systemId, string relative)
    {
        string root, path = ResolveEvidencePath(systemId, relative, out root);
        var file = new FileInfo(path);
        if (!file.Exists) throw new FileNotFoundException("The selected evidence file no longer exists.");
        if (file.Length > EvidenceLimit) throw new InvalidDataException("The selected evidence file exceeds the size limit.");
        string staged = StagedEvidencePath(root, relative, file.Length, new DateTimeOffset(file.LastWriteTimeUtc).ToUnixTimeMilliseconds(), Path.GetExtension(path));
        try { var stagedInfo = new FileInfo(staged);if (stagedInfo.Exists && stagedInfo.Length == file.Length) return File.ReadAllBytes(staged); } catch { }
        return File.ReadAllBytes(path);
    }

    public string EvidenceLocation(string systemId, string relative)
    {
        string root, path = ResolveEvidencePath(systemId, relative, out root);
        if (!File.Exists(path)) throw new FileNotFoundException("The selected evidence file no longer exists.");
        EnsureReparseSafePath(root, path);
        return path;
    }
}
