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


// Evidence operations on the mapped folder: validation cache, renamer queue, archive and Rework retention, unarchive, organize, rename, relabel, compress, store, and organization, report, and error report folders.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    public string ClearEvidenceValidationCache(string systemId)
    {
        PruneEvidenceValidationCache(Root(systemId), true);return "{\"cleared\":true}";
    }

    private EvidenceValidationResult ValidateEvidenceFromLocalStage(string root, PendingEvidenceValidation pending)
    {
        var result = new EvidenceValidationResult();var timer = Stopwatch.StartNew();
        try
        {
            if (pending.HistoricalSaar) { result.Accepted = true;return result; }
            string staged = StagedEvidencePath(root, pending.Relative, pending.Size, pending.LastModifiedUnixMs, Path.GetExtension(pending.File));
            var stagedInfo = new FileInfo(staged);
            if (!stagedInfo.Exists || stagedInfo.Length != pending.Size)
            {
                TryDelete(staged);string temporary = staged + ".tmp-" + Guid.NewGuid().ToString("N");
                try
                {
                    using (var input = File.Open(pending.File, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                    using (var output = OpenCompatibleFileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920)) { input.CopyTo(output);FlushCompatible(output); }
                    if (new FileInfo(temporary).Length != pending.Size) throw new IOException("The staged evidence length changed while it was being read.");
                    File.Move(temporary, staged);result.StagedBytes = pending.Size;
                }
                finally { TryDelete(temporary); }
            }
            result.Accepted = TryValidateEvidenceFile(staged, out result.Error, out result.Cacheable, out result.EncryptedPdf);
            long verifiedSize, verifiedModified;string verifiedError;
            if (!TryReadFileMetadata(pending.File, out verifiedSize, out verifiedModified, out verifiedError)) { result.Accepted = false;result.Error = "File metadata could not be rechecked after validation and network-aware retries: " + verifiedError;result.Cacheable = false; }
            else if (verifiedSize != pending.Size || verifiedModified != pending.LastModifiedUnixMs) { result.Accepted = false;result.Error = "The evidence file changed during Sync. Run Sync again.";result.Cacheable = false; }
        }
        catch (Exception error) { result.Accepted = false;result.Cacheable = false;result.Error = CleanLine(error.Message, 300); }
        finally { timer.Stop();result.DurationMilliseconds = timer.ElapsedMilliseconds; }
        return result;
    }

    private string StagedEvidencePath(string root, string relative, long size, long modifiedUnixMs, string extension)
    {
        string key = Sha256(relative.ToUpperInvariant() + "|" + size.ToString(CultureInfo.InvariantCulture) + "|" + modifiedUnixMs.ToString(CultureInfo.InvariantCulture)).Substring(0, 32);
        string safeExtension = String.Equals(extension, ".zip", StringComparison.OrdinalIgnoreCase) ? ".zip" : ".pdf";
        return Path.Combine(EvidenceValidationCacheDirectory(root), key + safeExtension);
    }

    private string EvidenceValidationCacheDirectory(string root)
    {
        string baseDirectory = Path.GetDirectoryName(mappingCachePath);
        if (String.IsNullOrWhiteSpace(baseDirectory)) baseDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AUDIT", "Tracker");
        string rootKey = Sha256(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToUpperInvariant()).Substring(0, 12), directory = Path.Combine(baseDirectory, "ev", rootKey);
        Directory.CreateDirectory(directory);return directory;
    }

    private static bool IsNetworkRoot(string root)
    {
        try
        {
            if (root.StartsWith(@"\\", StringComparison.Ordinal)) return true;
            string driveRoot = Path.GetPathRoot(root);return !String.IsNullOrWhiteSpace(driveRoot) && new DriveInfo(driveRoot).DriveType == DriveType.Network;
        }
        catch { return false; }
    }

    private static int AdaptiveValidationConcurrency(string root, long probeMilliseconds, int count)
    {
        if (count <= 1 || probeMilliseconds >= 3000) return 1;
        // Network reads are latency-bound, so a few overlapping reads finish sooner; a slow probe still backs off.
        if (IsNetworkRoot(root)) return probeMilliseconds >= 1500 ? 2 : 4;
        return probeMilliseconds >= 1500 ? 2 : Math.Min(4, Math.Max(1, Environment.ProcessorCount / 2));
    }

    private void PruneEvidenceValidationCache(string root, bool removeAll)
    {
        try
        {
            string directory = EvidenceValidationCacheDirectory(root);
            foreach (string file in Directory.EnumerateFiles(directory, "*", SearchOption.TopDirectoryOnly))
            {
                try { if (removeAll || File.GetLastWriteTimeUtc(file) < DateTime.UtcNow.AddMinutes(-30)) TryDelete(file); } catch { }
            }
            if (removeAll && Directory.Exists(directory) && !Directory.EnumerateFileSystemEntries(directory).Any()) Directory.Delete(directory, false);
        }
        catch { }
    }

    public string ReadRenamerQueue(string systemId)
    {
        string path = SystemFile(Root(systemId), RenamerQueueFilename);
        if (!File.Exists(path)) return "null";
        string text = ReadText(path, RenamerQueueLimit);
        object parsed = json.DeserializeObject(text);
        if (!(parsed is Dictionary<string, object>)) throw new InvalidDataException("The saved Document Renamer queue is invalid.");
        return text;
    }

    public string SaveRenamerQueue(string systemId, byte[] bytes)
    {
        if (bytes == null || bytes.LongLength == 0 || bytes.LongLength > RenamerQueueLimit) throw new InvalidDataException("The Document Renamer queue is empty or exceeds the 20 MB limit.");
        string text = new UTF8Encoding(false, true).GetString(bytes);
        var value = json.DeserializeObject(text) as Dictionary<string, object>;
        object rawVersion, rawItems;
        if (value == null || !value.TryGetValue("version", out rawVersion) || Convert.ToInt32(rawVersion, CultureInfo.InvariantCulture) != 1 || !value.TryGetValue("items", out rawItems) || !(rawItems is object[]) || ((object[])rawItems).Length > 10000) throw new InvalidDataException("The Document Renamer queue has an invalid structure.");
        AtomicWrite(SystemFile(Root(systemId), RenamerQueueFilename), bytes);
        return "{\"saved\":true}";
    }

    public string ClearRenamerQueue(string systemId)
    {
        TryDelete(SystemFile(Root(systemId), RenamerQueueFilename));
        return "{\"cleared\":true}";
    }

    public string ArchiveEvidence(string systemId, string relative, string requestedFilename = null, bool allowReworkSource = false)
    {
        lock (RootLock(systemId))
        {
            string alreadyArchived, root, source;
            try { source = ResolveEvidencePath(systemId, relative, out root); }
            catch (FileNotFoundException) { if (TryResolveCompletedArchive(systemId, relative, requestedFilename, out alreadyArchived)) return json.Serialize(new Dictionary<string, object> { { "archived", alreadyArchived }, { "alreadyCompleted", true } });throw; }
            RecoverTransactions(root);string normalized = Relative(root, source);
            if (IsLocalWorkspaceRoot(systemId, root))
            {
                string currentDestination = LocalPublicEvidencePath(systemId, source);
                if (IsArchiveEvidencePath(currentDestination) && normalized.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries).Any(IsCompleteStorageDirectory))
                    return json.Serialize(new Dictionary<string, object> { { "archived", currentDestination }, { "alreadyCompleted", true } });
            }
            if (IsOrganizationReworkEvidencePath(normalized) ? !allowReworkSource : ContainsManagedStorageDirectory(normalized)) throw new InvalidDataException("Only active evidence files can be moved to an organization Archive folder. Collision cleanup may move a verified REWORK-marked file.");
            if (!File.Exists(source)) { if (TryResolveCompletedArchive(systemId, relative, requestedFilename, out alreadyArchived)) return json.Serialize(new Dictionary<string, object> { { "archived", alreadyArchived }, { "alreadyCompleted", true } });throw new FileNotFoundException("The selected evidence file no longer exists."); }
            string validationError;
            if (!TryValidateEvidenceFile(source, out validationError)) throw new InvalidDataException(String.IsNullOrWhiteSpace(validationError) ? "The selected evidence file is invalid." : validationError);
            if (IsLocalWorkspaceRoot(systemId, root)) return json.Serialize(new Dictionary<string, object> { { "archived", StageLocalArchive(systemId, source, requestedFilename) } });
            Tuple<string, string> organization = OrganizationStorageLocation(root, source);
            string filename = SafePart(Path.GetFileName(source), 180), sourceExtension = filename.EndsWith(".pdf.zip", StringComparison.OrdinalIgnoreCase) ? ".pdf.zip" : Path.GetExtension(filename), archiveFilename = String.IsNullOrWhiteSpace(requestedFilename) ? filename : SafePart(requestedFilename, 180);if (String.IsNullOrWhiteSpace(sourceExtension) || !archiveFilename.EndsWith(sourceExtension, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The archive filename must preserve the PDF or ZIP evidence extension.");bool permanentSaar = IsSaarFilename(filename);
            string bucket = permanentSaar ? "Permanent SAAR" : EvidenceOlderThanYears(filename, RetentionYearsFor(systemId)) ? "Superseded" : DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), directory = permanentSaar ? Path.Combine(organization.Item1, SafePart(organization.Item2, 60) + " SAAR Archive") : Path.Combine(organization.Item1, SafePart(organization.Item2, 60) + " Archive", bucket);
            Directory.CreateDirectory(directory);
            string extension = archiveFilename.EndsWith(".pdf.zip", StringComparison.OrdinalIgnoreCase) ? archiveFilename.Substring(archiveFilename.Length - 8) : Path.GetExtension(archiveFilename);archiveFilename = FitFilenameForDirectory(directory, archiveFilename, extension);string stem = archiveFilename.Substring(0, archiveFilename.Length - extension.Length), destination = Path.Combine(directory, archiveFilename);
            for (int index = 1; File.Exists(destination); index++) destination = Path.Combine(directory, stem + "_" + index.ToString(CultureInfo.InvariantCulture) + extension);
            string transaction = BeginTransaction(root, "archive", source, destination, Sha256Bytes(File.ReadAllBytes(source)), "");
            File.Move(source, destination);FailAfter("archive-move");
            if (!String.Equals(Sha256Bytes(File.ReadAllBytes(destination)), Convert.ToString(ObjectDictionary(json.DeserializeObject(ReadText(transaction, 1024 * 1024)))["sourceHash"]), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The archived evidence failed its SHA-256 integrity check.");
            CompleteTransaction(transaction);
            string archived = Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/');
            return json.Serialize(new Dictionary<string, object> { { "archived", archived } });
        }
    }

    private bool TryResolveCompletedArchive(string systemId, string relative, string requestedFilename, out string archived)
    {
        archived = null;string normalized = (relative ?? "").Replace('\\', '/'), requested = String.IsNullOrWhiteSpace(requestedFilename) ? Path.GetFileName(normalized) : Path.GetFileName(requestedFilename), workspace = LocalWorkspaceRoot(systemId);
        foreach (Dictionary<string, object> record in ReadLocalEvidenceMap(systemId).Values)
        {
            string destination = Convert.ToString(record["destination"], CultureInfo.InvariantCulture).Replace('\\', '/'), localPath = Convert.ToString(record["localPath"], CultureInfo.InvariantCulture), candidate = Path.GetFileName(destination);bool alias = record.ContainsKey("aliases") && ObjectArray(record["aliases"]).Any(item => String.Equals(Convert.ToString(item, CultureInfo.InvariantCulture).Replace('\\', '/'), normalized, StringComparison.OrdinalIgnoreCase));
            if (!IsArchiveEvidencePath(destination) || (!alias && !String.Equals(candidate, requested, StringComparison.OrdinalIgnoreCase))) continue;
            string physical;try { physical = SafeRelativePath(workspace, localPath); } catch { continue; }
            string shared;try { shared = SafeRelativePath(Root(systemId), destination); } catch { continue; }
            if (File.Exists(physical) || File.Exists(shared)) { archived = destination;return true; }
        }
        if (IsArchiveEvidencePath(normalized)) { string existing;try { existing = SafeRelativePath(Root(systemId), normalized); } catch { return false; }if (File.Exists(existing)) { archived = normalized;return true; } }
        return false;
    }

    private static DateTime? EvidenceDate(string filename)
    {
        string value = NormalizeMonthNames(filename ?? "");
        var candidates = new List<Tuple<int, DateTime>>();
        AddEvidenceDates(candidates, value, @"(?<![A-Za-z0-9])(0[1-9]|[12][0-9]|3[01])(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)((?:19|20)[0-9]{2})(?![A-Za-z0-9])", "ddMMMyyyy");
        AddEvidenceDates(candidates, value, @"(?<![A-Za-z0-9])(0?[1-9]|[12][0-9]|3[01])[-_., ]+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[-_., ]+((?:19|20)[0-9]{2})(?![A-Za-z0-9])", "d-MMM-yyyy");
        AddEvidenceDates(candidates, value, @"(?<![A-Za-z0-9])(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[-_., ]*(0?[1-9]|[12][0-9]|3[01])[-_., ]*((?:19|20)[0-9]{2})(?![A-Za-z0-9])", "MMM-d-yyyy");
        AddEvidenceDates(candidates, value, @"(?<![A-Za-z0-9])((?:19|20)[0-9]{2})[-_., ]*(0[1-9]|1[0-2])[-_., ]*(0[1-9]|[12][0-9]|3[01])(?![A-Za-z0-9])", "yyyy-MM-dd");
        AddEvidenceDates(candidates, value, @"(?<![A-Za-z0-9])(0[1-9]|1[0-2])[-_., ]*(0[1-9]|[12][0-9]|3[01])[-_., ]*((?:19|20)[0-9]{2})(?![A-Za-z0-9])", "MM-dd-yyyy");
        if (candidates.Count == 0) return null;
        return candidates.OrderByDescending(item => item.Item1).First().Item2.Date;
    }

    private static string NormalizeMonthNames(string value)
    {
        var aliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { "JANUARY", "JAN" }, { "FEBRUARY", "FEB" }, { "MARCH", "MAR" }, { "APRIL", "APR" },
            { "JUNE", "JUN" }, { "JULY", "JUL" }, { "AUGUST", "AUG" }, { "SEPTEMBER", "SEP" },
            { "SEPT", "SEP" }, { "OCTOBER", "OCT" }, { "NOVEMBER", "NOV" }, { "DECEMBER", "DEC" }
        };
        return Regex.Replace(value, "JANUARY|FEBRUARY|SEPTEMBER|NOVEMBER|DECEMBER|OCTOBER|AUGUST|MARCH|APRIL|JUNE|JULY|SEPT", match => aliases[match.Value], RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }

    private static void AddEvidenceDates(List<Tuple<int, DateTime>> candidates, string value, string pattern, string format)
    {
        foreach (Match match in Regex.Matches(value, pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
        {
            DateTime date;
            string token = Regex.Replace(match.Value, "[-_., ]+", "-"), effectiveFormat = token.IndexOf('-') >= 0 ? format : format.Replace("-", "");
            if (DateTime.TryParseExact(token, effectiveFormat, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out date) && date.Year >= 1900 && date.Year <= 2099) candidates.Add(Tuple.Create(match.Index, date.Date));
        }
    }

    private static bool EvidenceOlderThanYears(string filename, int years) { DateTime? date = EvidenceDate(filename);return date.HasValue && date.Value < DateTime.UtcNow.Date.AddYears(-years); }

    private static string FitFilenameForDirectory(string directory, string filename, string extension)
    {
        const int safeFullPathLength = 240;
        int available = safeFullPathLength - directory.Length - 1;
        if (filename.Length <= available) return filename;
        if (available <= extension.Length + 18) throw new PathTooLongException("The archive folder path leaves too little space for a safe evidence filename.");
        string stem = filename.Substring(0, filename.Length - extension.Length), hash = Sha256(filename).Substring(0, 12).ToUpperInvariant();
        int content = available - extension.Length - hash.Length - 2;Match conflict = Regex.Match(stem, @"_CONFLICT_[A-F0-9]{8,64}(?:_[0-9]{1,3})?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);int requiredTail = conflict.Success ? conflict.Length : 0, tailLength = Math.Min(stem.Length, Math.Max(requiredTail, Math.Min(32, content / 2))), headLength = content - tailLength;
        if (headLength < 1) { headLength = 1;tailLength = content - headLength; }
        return stem.Substring(0, Math.Min(headLength, stem.Length)) + "_" + hash + "_" + stem.Substring(Math.Max(0, stem.Length - tailLength)) + extension;
    }

    public string ProcessReworkRetention(string systemId) { return ProcessReworkRetention(systemId, "legacy", true, null, true); }

    public string ProcessReworkRetention(string systemId, string ruleSetVersion, bool forceFull) { return ProcessReworkRetention(systemId, ruleSetVersion, forceFull, null, true); }

    public string ProcessReworkRetention(string systemId, string ruleSetVersion, bool forceFull, string organization)
    {
        return ProcessReworkRetention(systemId, ruleSetVersion, forceFull, organization, true);
    }

    public string ProcessReworkRetention(string systemId, string ruleSetVersion, bool forceFull, string organization, bool legacyImport)
    {
        lock (RootLock(systemId))
        {
            string root = SyncOperationRoot(systemId, forceFull, legacyImport), cleanOrganization = String.IsNullOrWhiteSpace(organization) ? null : ValidOrganizationName(organization), scanRoot = OrganizationScopeRoot(root, cleanOrganization);bool localWorkspace = IsLocalWorkspaceRoot(systemId, root);RecoverTransactions(root);
            string cleanRuleSet = CleanLine(ruleSetVersion, 100);if (String.IsNullOrWhiteSpace(cleanRuleSet)) cleanRuleSet = "legacy";int retentionYears = RetentionYearsFor(systemId);
            string today = DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), systemDirectory = Path.Combine(root, SystemDirectoryName), markerName = cleanOrganization == null ? RetentionMarkerFilename : ".retention-sweep-" + SafePart(cleanOrganization, 60) + ".txt", markerPath = Path.Combine(systemDirectory, markerName);
            bool fastDaily = !forceFull && !legacyImport, dailyFullSweep = forceFull;try { dailyFullSweep = dailyFullSweep || !fastDaily && (!File.Exists(markerPath) || !String.Equals(ReadText(markerPath, 128).Trim(), today, StringComparison.Ordinal)); } catch { dailyFullSweep = !fastDaily; }
            Dictionary<string, Dictionary<string, object>> previous = dailyFullSweep ? new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase) : LoadSyncIndex(root, cleanRuleSet, cleanOrganization);
            var errors = new List<Dictionary<string, object>>();
            var moved = new List<Dictionary<string, object>>();
            var compressed = new List<Dictionary<string, object>>();
            var deleted = new List<Dictionary<string, object>>();
            var preserved = new List<Dictionary<string, object>>();
            var pending = new Stack<Tuple<string, int, bool, bool, bool, bool>>();
            pending.Push(Tuple.Create(scanRoot, 0, false, false, false, false));
            int scanned = 0, skippedSaar = 0, currentFiles = 0, undated = 0, unchangedSkipped = 0;
            while (pending.Count > 0)
            {
                Tuple<string, int, bool, bool, bool, bool> current = pending.Pop();
                if (current.Item2 > 25) { errors.Add(RetentionError(root, current.Item1, "Folder nesting limit exceeded during the Archive preflight."));continue; }
                DirectoryScanEntry[] directoryEntries;
                try { directoryEntries = EnumerateDirectoryEntries(root, current.Item1); }
                catch (Exception error) { errors.Add(RetentionError(root, current.Item1, CleanLine(error.Message, 300)));directoryEntries = new DirectoryScanEntry[0]; }
                foreach (DirectoryScanEntry sourceEntry in directoryEntries.Where(item => !item.IsDirectory))
                {
                    string source = sourceEntry.Path;
                    if (fastDaily && !current.Item5 && !current.Item6 && !IsOrganizationIntakeEvidencePath(Relative(root, source))) continue;
                    if (scanned >= 100000) { errors.Add(RetentionError(root, current.Item1, "Archive preflight file limit exceeded."));break; }
                    string filename = Path.GetFileName(source);
                    if (!dailyFullSweep && current.Item3) { unchangedSkipped++;continue; }
                    if (!dailyFullSweep && !HasReworkMarker(filename))
                    {
                        string relative = Relative(root, source).Replace(Path.DirectorySeparatorChar, '/');Dictionary<string, object> cached;long size = sourceEntry.HasMetadata ? sourceEntry.Size : 0L, modified = sourceEntry.HasMetadata ? sourceEntry.LastModifiedUnixMs : 0L;
                        if (!sourceEntry.HasMetadata) try { var metadata = new FileInfo(source);size = metadata.Length;modified = new DateTimeOffset(metadata.LastWriteTimeUtc).ToUnixTimeMilliseconds(); } catch { }
                        if (previous.TryGetValue(relative, out cached) && JournalItemMatches(cached, filename, size, modified)) { unchangedSkipped++;continue; }
                    }
                    if (IsOperatorMarkedIncomplete(filename))
                    {
                        scanned++;
                        try
                        {
                            string relative = Relative(root, source).Replace(Path.DirectorySeparatorChar, '/'), hash = Sha256Bytes(File.ReadAllBytes(source));
                            bool auditRecorded = false;
                            try { AppendAudit(systemId, "PRESERVE OPERATOR-MARKED INCOMPLETE EVIDENCE: " + relative + "; SHA-256 " + hash + "; reason Automatic file deletion is prohibited; operator review required");auditRecorded = true; }
                            catch (Exception auditError) { errors.Add(RetentionError(root, source, "Incomplete evidence was preserved, but its tamper-evident audit entry failed: " + CleanLine(auditError.Message, 220))); }
                            preserved.Add(new Dictionary<string, object> { { "source", relative }, { "sha256", hash }, { "reason", "Operator-marked Incomplete evidence preserved for manual review" }, { "auditRecorded", auditRecorded } });
                        }
                        catch (Exception error) { errors.Add(RetentionError(root, source, "Operator-marked Incomplete preservation audit failed: " + CleanLine(error.Message, 240))); }
                        continue;
                    }
                    bool supported = filename.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) || filename.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
                    if (!supported)
                    {
                        if (current.Item3 || HasReworkMarker(filename) || IsRootControlFile(root, source)) continue;
                        scanned++;
                        try
                        {
                            Tuple<string, string> orgLocation = OrganizationStorageLocation(root, source);string directory = orgLocation.Item1;
                            string destination = UniqueDestination(directory, WithReworkMarker(Path.GetFileName(source))), sourceHash = Sha256Bytes(File.ReadAllBytes(source)), transaction = BeginTransaction(root, "rework", source, destination, sourceHash, "");
                            File.Move(source, destination);FailAfter("rework-retention-move");
                            if (!MoveKeepsContents(root, source, destination) && !String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The unaccepted-file REWORK rename failed its SHA-256 integrity check.");
                            CompleteTransaction(transaction);
                            moved.Add(new Dictionary<string, object> { { "source", Relative(root, source).Replace(Path.DirectorySeparatorChar, '/') }, { "archived", Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/') }, { "bucket", "Unaccepted File Format" }, { "evidenceDate", "Not Applicable" } });
                        }
                        catch (Exception error) { errors.Add(RetentionError(root, source, CleanLine(error.Message, 300))); }
                        continue;
                    }
                    scanned++;
                    string effectiveSource = source;
                    if (HasReworkMarker(filename) && effectiveSource.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
                    {
                        try
                        {
                            string original = Relative(root, effectiveSource).Replace(Path.DirectorySeparatorChar, '/');
                            string extractedPath = ExtractEvidenceZip(root, effectiveSource, current.Item1, "rework-extract", "Rework", ReworkMarker);
                            effectiveSource = extractedPath;filename = Path.GetFileName(extractedPath);
                            moved.Add(new Dictionary<string, object> { { "source", original }, { "archived", Relative(root, extractedPath).Replace(Path.DirectorySeparatorChar, '/') }, { "bucket", "Rework Extraction" }, { "evidenceDate", "Not Applicable" } });
                        }
                        catch (Exception error) { errors.Add(RetentionError(root, source, "Rework extraction failed: " + CleanLine(error.Message, 260)));continue; }
                    }
                    bool saar = IsSaarFilename(filename), disabledSaar = saar && IsDisabledSaarFilename(filename), archivedSaar = current.Item3 && !current.Item4 && saar;
                    DateTime? evidenceDate = EvidenceDate(filename);bool insideSuperseded = current.Item3 && IsSupersededDirectory(root, current.Item1), datedArchiveRepair = insideSuperseded && !saar && evidenceDate.HasValue && evidenceDate.Value >= DateTime.UtcNow.Date.AddYears(-retentionYears);
                    if (current.Item4) continue;
                    if (current.Item3 && !archivedSaar && !datedArchiveRepair) continue;
                    if (!current.Item3 && saar && !disabledSaar) { skippedSaar++;continue; }
                    if (!disabledSaar && !archivedSaar && !datedArchiveRepair)
                    {
                        if (evidenceDate.HasValue) currentFiles++; else undated++;
                        continue;
                    }
                    try
                    {
                        if (localWorkspace)
                        {
                            string original = LocalPublicEvidencePath(systemId, effectiveSource), archived = StageLocalArchive(systemId, effectiveSource, null);
                            moved.Add(new Dictionary<string, object> { { "source", original }, { "archived", archived }, { "bucket", saar ? "Permanent SAAR" : insideSuperseded ? "Superseded" : today }, { "evidenceDate", evidenceDate.HasValue ? evidenceDate.Value.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) : "Permanent SAAR" } });continue;
                        }
                        Tuple<string, string> orgLocation = OrganizationStorageLocation(root, effectiveSource);
                        bool permanentSaar = disabledSaar || archivedSaar;string bucket = permanentSaar ? "Permanent SAAR" : evidenceDate.HasValue && evidenceDate.Value < DateTime.UtcNow.Date.AddYears(-retentionYears) ? "Superseded" : DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                        string directory = permanentSaar ? Path.Combine(orgLocation.Item1, SafePart(orgLocation.Item2, 60) + " SAAR Archive") : Path.Combine(orgLocation.Item1, SafePart(orgLocation.Item2, 60) + " Archive", bucket), destination;
                        Directory.CreateDirectory(directory);destination = UniqueDestination(directory, filename);
                        string sourceHash = Sha256Bytes(File.ReadAllBytes(effectiveSource)), transaction = BeginTransaction(root, "retention-preflight", effectiveSource, destination, sourceHash, "");
                        File.Move(effectiveSource, destination);FailAfter("rework-retention-move");
                        if (!MoveKeepsContents(root, effectiveSource, destination) && !String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The Archive preflight evidence failed its SHA-256 integrity check.");
                        CompleteTransaction(transaction);
                        moved.Add(new Dictionary<string, object> { { "source", Relative(root, effectiveSource).Replace(Path.DirectorySeparatorChar, '/') }, { "archived", Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/') }, { "bucket", bucket }, { "evidenceDate", evidenceDate.HasValue ? evidenceDate.Value.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) : permanentSaar ? "Permanent SAAR" : "Recognized Filename Year" } });
                    }
                    catch (Exception error) { errors.Add(RetentionError(root, effectiveSource, CleanLine(error.Message, 300))); }
                }
                foreach (DirectoryScanEntry directoryEntry in PrioritizedDirectories(directoryEntries))
                {
                    string directory = directoryEntry.Path;
                    string name = Path.GetFileName(directory);
                    if (localWorkspace && IsCompleteStorageDirectory(name)) continue;
                    bool isSaarArchive = name.EndsWith(" SAAR Archive", StringComparison.OrdinalIgnoreCase);
                    bool isIncoming = IsIncomingStorageDirectory(name);
                    bool reparsePoint = directoryEntry.IsReparsePoint || !directoryEntry.HasAttributes && IsScanReparsePoint(root, directory);
                    if (current.Item3 || name.EndsWith(" Archive", StringComparison.OrdinalIgnoreCase)) { if (!fastDaily && !reparsePoint) pending.Push(Tuple.Create(directory, current.Item2 + 1, true, current.Item4 || isSaarArchive, false, false));continue; }
                    if (IsReworkStorageDirectory(name)) continue;
                    if (isIncoming) { pending.Push(Tuple.Create(directory, current.Item2 + 1, false, false, false, true));continue; }
                    if (IsManagedStorageDirectory(name) || IsArtifactStorageDirectory(directory) || reparsePoint) continue;
                    pending.Push(Tuple.Create(directory, current.Item2 + 1, false, false, false, false));
                }
            }
            if (!fastDaily) { Directory.CreateDirectory(systemDirectory);AtomicWrite(markerPath, Encoding.ASCII.GetBytes(today + Environment.NewLine)); }
            return json.Serialize(new Dictionary<string, object> { { "moved", moved.ToArray() }, { "compressed", compressed.ToArray() }, { "deleted", deleted.ToArray() }, { "preserved", preserved.ToArray() }, { "errors", errors.ToArray() }, { "scanned", scanned }, { "skippedSaar", skippedSaar }, { "current", currentFiles }, { "undated", undated }, { "dailyFullSweep", dailyFullSweep }, { "unchangedSkipped", unchangedSkipped } });
        }
    }

    public string RunSyncPipeline(string systemId, string ruleSetVersion, bool forceFull, string organization, bool legacyImport)
    {
        lock (RootLock(systemId))
        {
            string root = SyncOperationRoot(systemId, forceFull, legacyImport), requestedOrganization = organization, suggestedOrganization = null;bool noHintChanges = false;int dirtyHintCount = 0;bool hintAvailable = false;
            if (!forceFull && !legacyImport && String.IsNullOrWhiteSpace(organization)) { suggestedOrganization = SuggestedChangeHintOrganization(systemId, out noHintChanges, out dirtyHintCount);hintAvailable = noHintChanges || !String.IsNullOrWhiteSpace(suggestedOrganization); }
            threadPriorityOrganization = suggestedOrganization;
            PruneEvidenceValidationCache(root, false);var total = Stopwatch.StartNew();BeginEnumerationSnapshot();
            try
            {
                var retentionTimer = Stopwatch.StartNew();Dictionary<string, object> retention = ObjectDictionary(json.DeserializeObject(ProcessReworkRetention(systemId, ruleSetVersion, forceFull, organization, legacyImport)));retentionTimer.Stop();
                int mutations = ObjectArray(retention["moved"]).Length + ObjectArray(retention["compressed"]).Length + ObjectArray(retention["deleted"]).Length;bool snapshotInvalidated = mutations > 0;
                if (snapshotInvalidated) ResetEnumerationSnapshot();
                var scanTimer = Stopwatch.StartNew();Dictionary<string, object> scan = ObjectDictionary(json.DeserializeObject(ScanWithJournal(systemId, ruleSetVersion, forceFull, organization, legacyImport))), scanDiagnostics = scan.ContainsKey("diagnostics") ? ObjectDictionary(scan["diagnostics"]) : new Dictionary<string, object>();scanTimer.Stop();total.Stop();
                var diagnostics = new Dictionary<string, object> { { "totalDurationMs", total.ElapsedMilliseconds }, { "retentionDurationMs", retentionTimer.ElapsedMilliseconds }, { "scanDurationMs", scanTimer.ElapsedMilliseconds }, { "enumerationCacheHits", threadEnumerationSnapshotHits }, { "enumerationCacheMisses", threadEnumerationSnapshotMisses }, { "singlePassReused", threadEnumerationSnapshotHits > 0 && !snapshotInvalidated }, { "snapshotInvalidatedByMutations", snapshotInvalidated }, { "mutations", mutations }, { "scope", String.IsNullOrWhiteSpace(organization) ? "system" : CleanLine(organization, 100) }, { "requestedScope", String.IsNullOrWhiteSpace(requestedOrganization) ? "system" : CleanLine(requestedOrganization, 100) }, { "mode", legacyImport ? "legacy" : forceFull ? "full" : "daily" }, { "changeHintAvailable", hintAvailable }, { "changeHintNoChanges", noHintChanges }, { "changeHintOrganization", suggestedOrganization ?? "" }, { "dirtyHintCount", dirtyHintCount } };
                foreach (string metric in new[] { "enumerationDurationMs", "validationDurationMs", "discoveredFiles", "changedFiles", "unchangedFiles", "stagedBytes", "validationConcurrency", "slowValidationFiles", "maxValidationDurationMs", "networkRoot" }) if (scanDiagnostics.ContainsKey(metric)) diagnostics[metric] = scanDiagnostics[metric];
                CompleteChangeHintScan(systemId, organization, String.IsNullOrWhiteSpace(requestedOrganization));
                return json.Serialize(new Dictionary<string, object> { { "retention", retention }, { "scan", scan }, { "diagnostics", diagnostics } });
            }
            finally { threadPriorityOrganization = null;EndEnumerationSnapshot(); }
        }
    }

    private static bool IsCompleteStorageDirectory(string name) { return String.Equals(name, "Complete", StringComparison.OrdinalIgnoreCase) || name.EndsWith(" Complete", StringComparison.OrdinalIgnoreCase); }

    private static bool IsReworkStorageDirectory(string name) { return String.Equals(name, "Rework", StringComparison.OrdinalIgnoreCase) || name.EndsWith(" Rework", StringComparison.OrdinalIgnoreCase); }
    private static bool IsSupersededDirectory(string root, string directory) { return Relative(root, directory).Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries).Any(part => String.Equals(part, "Superseded", StringComparison.OrdinalIgnoreCase)); }
    private static bool IsSaarFilename(string filename) { return (filename ?? "").IndexOf("SAAR", StringComparison.OrdinalIgnoreCase) >= 0; }
    private static bool IsDisabledSaarFilename(string filename) { return IsSaarFilename(filename) && Regex.IsMatch(filename ?? "", @"(?:^|[^A-Za-z0-9])DISABLED(?:[^A-Za-z0-9]|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant); }
    private static bool IsOperatorMarkedIncomplete(string filename) { return Regex.IsMatch(filename ?? "", @"(?:^|[^A-Za-z0-9])INCOMPLETE(?:[^A-Za-z0-9]|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant); }
    private static bool IsRootControlFile(string root, string path)
    {
        if (!String.Equals(Path.GetDirectoryName(path).TrimEnd(Path.DirectorySeparatorChar), root.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) return false;
        string name = Path.GetFileName(path);
        return String.Equals(name, "tracker-active-session.json", StringComparison.OrdinalIgnoreCase) || String.Equals(name, "tracker-exclusive-session.lock", StringComparison.OrdinalIgnoreCase) || String.Equals(name, ManifestFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(name, ManifestChecksumFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(name, SyncIndexFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(name, SyncIndexChecksumFilename, StringComparison.OrdinalIgnoreCase) || String.Equals(name, RenamerQueueFilename, StringComparison.OrdinalIgnoreCase);
    }
    private static Dictionary<string, object> RetentionError(string root, string path, string message) { return new Dictionary<string, object> { { "path", Relative(root, path).Replace(Path.DirectorySeparatorChar, '/') }, { "message", message } }; }
    private static string UniqueDestination(string directory, string filename)
    {
        string safeName = Path.GetFileName(filename), extension = Path.GetExtension(safeName), stem = Path.GetFileNameWithoutExtension(safeName), destination = Path.Combine(directory, safeName);
        for (int index = 1; File.Exists(destination); index++) destination = Path.Combine(directory, stem + "_" + index.ToString(CultureInfo.InvariantCulture) + extension);
        return destination;
    }

    public string MoveEvidenceToRework(string systemId, string relative)
    {
        lock (RootLock(systemId))
        {
            string root, source = ResolveEvidencePath(systemId, relative, out root);RecoverTransactions(root);string normalized = Relative(root, source);
            if (ContainsManagedStorageDirectory(normalized)) throw new InvalidDataException("Only active correction evidence can be marked REWORK.");
            bool sourceIsPdf = source.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase), sourceIsZip = source.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
            if (!sourceIsPdf && !sourceIsZip) throw new InvalidDataException("Only a PDF or a ZIP containing one PDF can be marked REWORK.");
            if (!File.Exists(source)) throw new FileNotFoundException("The selected correction evidence no longer exists.");
            Tuple<string, string> organization = OrganizationStorageLocation(root, source);
            string directory = organization.Item1, filename = WithReworkMarker(Path.GetFileName(source));
            Directory.CreateDirectory(directory);
            if (sourceIsZip)
            {
                string extractedDestination = ExtractEvidenceZip(root, source, directory, "rework-extract", "Rework", ReworkMarker);
                if (IsLocalWorkspaceRoot(systemId, root)) ForgetLocalEvidence(systemId, source);
                string extracted = Relative(root, extractedDestination).Replace(Path.DirectorySeparatorChar, '/');
                return json.Serialize(new Dictionary<string, object> { { "reworked", extracted }, { "extracted", true }, { "sourceRemoved", false }, { "sourcePreserved", true } });
            }
            string extension = Path.GetExtension(filename), stem = Path.GetFileNameWithoutExtension(filename), destination = Path.Combine(directory, filename);
            if (String.Equals(Path.GetFullPath(destination), Path.GetFullPath(source), StringComparison.OrdinalIgnoreCase)) return json.Serialize(new Dictionary<string, object> { { "reworked", Relative(root, source).Replace(Path.DirectorySeparatorChar, '/') }, { "extracted", false }, { "sourceRemoved", false }, { "alreadyCompleted", true } });
            for (int index = 1; File.Exists(destination); index++) destination = Path.Combine(directory, stem + "_" + index.ToString(CultureInfo.InvariantCulture) + extension);
            string sourceHash = Sha256Bytes(File.ReadAllBytes(source)), transaction = BeginTransaction(root, "rework", source, destination, sourceHash, "");
            File.Move(source, destination);FailAfter("rework-move");
            if (!MoveKeepsContents(root, source, destination) && !String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The REWORK rename failed its SHA-256 integrity check.");
            CompleteTransaction(transaction);
            if (IsLocalWorkspaceRoot(systemId, root)) ForgetLocalEvidence(systemId, source);
            string reworked = Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/');
            return json.Serialize(new Dictionary<string, object> { { "reworked", reworked }, { "extracted", false }, { "sourceRemoved", true } });
        }
    }

    public string ListUnarchiveCandidates(string systemId, string[] selectedPaths, bool recursive)
    {
        lock (RootLock(systemId))
        {
            string root = Root(systemId);RecoverTransactions(root);
            if (selectedPaths == null || selectedPaths.Length == 0 || selectedPaths.Length > 10000) throw new InvalidDataException("Select between one and 10,000 ZIP files or one folder beneath the mapped system folder.");
            var candidates = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
            foreach (string selectedPath in selectedPaths)
            {
                string selected = SafeSelectedPath(root, selectedPath);
                if (File.Exists(selected))
                {
                    AddUnarchiveCandidate(root, selected, candidates);
                    continue;
                }
                if (!Directory.Exists(selected)) throw new FileNotFoundException("The selected Unarchive folder or ZIP file no longer exists.");
                if (!recursive) throw new InvalidDataException("Select ZIP files when file-selection mode is used.");
                var pending = new Stack<Tuple<string, int>>();pending.Push(Tuple.Create(selected, 0));
                while (pending.Count > 0)
                {
                    Tuple<string, int> current = pending.Pop();
                    if (current.Item2 > 25) throw new InvalidDataException("Folder nesting exceeds the Unarchive selection limit.");
                    foreach (string file in EnumerateScanFiles(root, current.Item1))
                    {
                        AddUnarchiveCandidate(root, file, candidates);
                        if (candidates.Count > 10000) throw new InvalidDataException("More than 10,000 ZIP files were found. Select a smaller folder.");
                    }
                    foreach (string directory in EnumerateScanDirectories(root, current.Item1)) if (!IsScanReparsePoint(root, directory)) pending.Push(Tuple.Create(directory, current.Item2 + 1));
                }
            }
            object[] items = candidates.Values.OrderBy(item => Convert.ToString(item["path"], CultureInfo.InvariantCulture), StringComparer.OrdinalIgnoreCase).Cast<object>().ToArray();
            return json.Serialize(new Dictionary<string, object> { { "cancelled", false }, { "items", items } });
        }
    }

    public string UnarchiveEvidence(string systemId, string relative)
    {
        lock (RootLock(systemId))
        {
            string root, source = ResolveEvidencePath(systemId, relative, out root);RecoverTransactions(root);
            if (!File.Exists(source)) throw new FileNotFoundException("The selected ZIP evidence no longer exists.");
            if (!source.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Only a ZIP containing exactly one PDF can be unarchived.");
            string destination = ExtractEvidenceZip(root, source, Path.GetDirectoryName(source), "unarchive-extract", "Unarchive"), unarchived = Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/');
            return json.Serialize(new Dictionary<string, object> { { "unarchived", unarchived }, { "sourceRemoved", false }, { "sourcePreserved", true } });
        }
    }

    private static void AddUnarchiveCandidate(string root, string path, Dictionary<string, Dictionary<string, object>> candidates)
    {
        if (!path.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) return;
        string relative = Relative(root, path).Replace(Path.DirectorySeparatorChar, '/'), folder = Path.GetDirectoryName(relative) ?? "";
        candidates[relative] = new Dictionary<string, object> { { "path", relative }, { "filename", Path.GetFileName(path) }, { "folder", folder.Replace(Path.DirectorySeparatorChar, '/') }, { "size", new FileInfo(path).Length } };
    }

    private string ExtractEvidenceZip(string root, string source, string directory, string operation, string label, string marker = null)
    {
        string validationError;if (!TryValidateEvidenceFile(source, out validationError)) throw new InvalidDataException(String.IsNullOrWhiteSpace(validationError) ? "The selected ZIP evidence is invalid." : validationError);
        string embeddedName, sourceName = SafePart(Path.GetFileName(source), 180);
        using (Stream input = File.Open(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        using (var archive = new ZipArchive(input, ZipArchiveMode.Read, false)) embeddedName = Path.GetFileName(archive.Entries.Single(entry => !entry.FullName.EndsWith("/", StringComparison.Ordinal)).FullName);
        string filename = sourceName.EndsWith(".pdf.zip", StringComparison.OrdinalIgnoreCase) ? sourceName.Substring(0, sourceName.Length - 4) : SafePart(embeddedName, 180);
        if (!filename.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) filename = SafePart(Path.GetFileNameWithoutExtension(filename), 175) + ".pdf";if (marker != null) filename = WithReworkMarker(filename);
        string exactDestination = Path.Combine(directory, filename), sourcePdfHash = EvidencePdfSha256(source);
        if (File.Exists(exactDestination))
        {
            string existingError;
            if (TryValidateEvidenceFile(exactDestination, out existingError) && String.Equals(sourcePdfHash, EvidencePdfSha256(exactDestination), StringComparison.OrdinalIgnoreCase)) return exactDestination;
        }
        string destination = UniqueDestination(directory, filename), temporary = Path.Combine(directory, ".isut-" + Guid.NewGuid().ToString("N") + ".tmp"), sourceHash = Sha256Bytes(File.ReadAllBytes(source)), destinationHash = "", transaction = null;
        try
        {
            using (Stream input = File.Open(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var archive = new ZipArchive(input, ZipArchiveMode.Read, false))
            using (Stream entry = archive.Entries.Single(item => !item.FullName.EndsWith("/", StringComparison.Ordinal)).Open())
            using (var output = OpenCompatibleFileStream(temporary, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 81920)) { entry.CopyTo(output);FlushCompatible(output);output.Position = 0;ValidatePdfStream(output, filename, output.Length); }
            destinationHash = Sha256Bytes(File.ReadAllBytes(temporary));transaction = BeginTransaction(root, operation, source, destination, sourceHash, destinationHash);
            File.Move(temporary, destination);FailAfter(operation + "-move");
            if (!String.Equals(destinationHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The extracted " + label + " PDF failed its SHA-256 integrity check.");
            CompleteTransaction(transaction);
            return destination;
        }
        catch { TryDelete(temporary);throw; }
    }

    public string OrganizeEvidence(string systemId, string relative, string folder)
    {
        lock (RootLock(systemId))
        {
            string root, source = ResolveEvidencePath(systemId, relative, out root);RecoverTransactions(root);string normalized = Relative(root, source), safeFolder = SafePart(folder, 60);
            if (!AllArtifactDirectoryNames().Any(item => String.Equals(item, safeFolder, StringComparison.OrdinalIgnoreCase)) || !String.Equals(safeFolder, folder, StringComparison.Ordinal)) throw new InvalidDataException("The evidence document-type folder is invalid.");
            if (ContainsManagedStorageDirectory(normalized) && !IsOrganizationReworkEvidencePath(normalized)) throw new InvalidDataException("Only active evidence or corrected REWORK-marked evidence can be organized by document type.");
            if (!File.Exists(source)) throw new FileNotFoundException("The selected evidence file no longer exists.");
            byte[] sourceBytes = ReadAllBytesWithRetry(source, EvidenceLimit);string validationError;if (!TryValidateEvidenceBytes(sourceBytes, source, out validationError)) throw new InvalidDataException(String.IsNullOrWhiteSpace(validationError) ? "The selected evidence file is invalid." : validationError);
            Tuple<string, string> organization = OrganizationStorageLocation(root, source);bool local = IsLocalWorkspaceRoot(systemId, root);string canonicalFolder = OrganizationArtifactStorageFolder(safeFolder, organization.Item2), directory = local ? LocalIntakeDirectory(systemId, organization.Item2) : Path.Combine(organization.Item1, canonicalFolder);Directory.CreateDirectory(directory);
            string canonical = Path.Combine("Organizations", organization.Item2, canonicalFolder, Path.GetFileName(source)).Replace(Path.DirectorySeparatorChar, '/'), previous = local ? LocalPublicEvidencePath(systemId, source) : relative;
            string destination = Path.Combine(directory, Path.GetFileName(source));
            if (String.Equals(source, destination, StringComparison.OrdinalIgnoreCase)) { if (local) RegisterLocalEvidence(systemId, source, canonical, previous);return json.Serialize(new Dictionary<string, object> { { "organized", local ? canonical : Relative(root, source).Replace(Path.DirectorySeparatorChar, '/') }, { "alreadyCompleted", true } }); }
            if (File.Exists(destination)) return json.Serialize(new Dictionary<string, object> { { "organized", local ? previous : Relative(root, source).Replace(Path.DirectorySeparatorChar, '/') }, { "collision", true }, { "existing", local ? canonical : Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/') } });
            string sourceHash = Sha256Bytes(sourceBytes), transaction = BeginTransaction(root, "organize", source, destination, sourceHash, "");
            File.Move(source, destination);FailAfter("organize-move");
            try { if (!MoveKeepsContents(root, source, destination) && !String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The organized evidence failed its SHA-256 integrity check."); }
            catch { if (!File.Exists(source) && File.Exists(destination)) File.Move(destination, source);throw; }
            CompleteTransaction(transaction);
            if (local) RegisterLocalEvidence(systemId, destination, canonical, previous);
            return json.Serialize(new Dictionary<string, object> { { "organized", local ? canonical : Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/') } });
        }
    }

    public string NormalizeEvidenceFilename(string systemId, string relative, string filename)
    {
        lock (RootLock(systemId))
        {
            string root, source = ResolveEvidencePath(systemId, relative, out root);RecoverTransactions(root);string normalized = Relative(root, source);
            if (ContainsManagedStorageDirectory(normalized) && !IsOrganizationReworkEvidencePath(normalized)) throw new InvalidDataException("Only active evidence or REWORK-marked evidence can be normalized.");
            if (!File.Exists(source)) throw new FileNotFoundException("The selected evidence file no longer exists.");
            string safeName = SafePart(filename, 180);
            if (!String.Equals(safeName, filename, StringComparison.Ordinal) || !String.Equals(Path.GetFileName(filename), filename, StringComparison.Ordinal)) throw new InvalidDataException("The normalized evidence filename is invalid or too long.");
            string sourceExtension = Path.GetExtension(source), targetExtension = Path.GetExtension(safeName);
            if ((!sourceExtension.Equals(".pdf", StringComparison.OrdinalIgnoreCase) && !sourceExtension.Equals(".zip", StringComparison.OrdinalIgnoreCase)) || !sourceExtension.Equals(targetExtension, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The normalized filename must preserve the PDF or ZIP extension.");
            bool local = IsLocalWorkspaceRoot(systemId, root);string previous = local ? LocalPublicEvidencePath(systemId, source) : relative, canonical = previous.Substring(0, previous.LastIndexOf('/') + 1) + safeName;
            string destination = Path.Combine(Path.GetDirectoryName(source), safeName);
            if (String.Equals(source, destination, StringComparison.Ordinal)) return json.Serialize(new Dictionary<string, object> { { "renamed", local ? previous : Relative(root, source).Replace(Path.DirectorySeparatorChar, '/') }, { "alreadyCompleted", true } });
            if (File.Exists(destination)) return json.Serialize(new Dictionary<string, object> { { "renamed", local ? previous : Relative(root, source).Replace(Path.DirectorySeparatorChar, '/') }, { "collision", true }, { "existing", local ? canonical : Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/') } });
            string sourceHash = Sha256Bytes(File.ReadAllBytes(source));
            string transaction = BeginTransaction(root, "rename", source, destination, sourceHash, "");
            File.Move(source, destination);FailAfter("rename-move");
            try
            {
                if (!MoveKeepsContents(root, source, destination) && !String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The renamed PDF failed its content-integrity check.");
            }
            catch
            {
                if (!File.Exists(source) && File.Exists(destination)) File.Move(destination, source);
                throw;
            }
            CompleteTransaction(transaction);
            if (local && !String.Equals(previous, Relative(root, source).Replace(Path.DirectorySeparatorChar, '/'), StringComparison.OrdinalIgnoreCase)) RegisterLocalEvidence(systemId, destination, canonical, previous);
            return json.Serialize(new Dictionary<string, object> { { "renamed", local && !String.Equals(previous, Relative(root, source).Replace(Path.DirectorySeparatorChar, '/'), StringComparison.OrdinalIgnoreCase) ? canonical : Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/') } });
        }
    }

    public string RelabelUserEvidence(string systemId, string relative, string organization, string kind, string filename, string expectedSha256 = null)
    {
        lock (RootLock(systemId))
        {
            string root, source;try { source = ResolveRelabelEvidencePath(systemId, relative, expectedSha256, out root); } catch (FileNotFoundException) { return json.Serialize(new Dictionary<string, object> { { "path", relative }, { "missing", true } }); }RecoverTransactions(root);string normalized = Relative(root, source);
            if (!File.Exists(source)) throw new FileNotFoundException("The selected evidence file no longer exists.");
            string safeOrganization = ValidOrganizationName(organization), folder = ArtifactStorageFolder(kind), safeName = SafePart(filename, 180);
            if (!String.Equals(safeName, filename, StringComparison.Ordinal) || !String.Equals(Path.GetFileName(filename), filename, StringComparison.Ordinal)) throw new InvalidDataException("The relabeled evidence filename is invalid or too long.");
            string sourceExtension = Path.GetExtension(source), targetExtension = Path.GetExtension(safeName);
            if ((!sourceExtension.Equals(".pdf", StringComparison.OrdinalIgnoreCase) && !sourceExtension.Equals(".zip", StringComparison.OrdinalIgnoreCase)) || !sourceExtension.Equals(targetExtension, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The relabeled evidence filename must preserve the PDF or ZIP extension.");
            bool local = IsLocalWorkspaceRoot(systemId, root);string sourceRelative = local ? LocalPublicEvidencePath(systemId, source) : normalized.Replace(Path.DirectorySeparatorChar, '/'), publicDirectory, directory = RelabelEvidenceDestinationDirectory(systemId, root, sourceRelative, safeOrganization, folder, local, out publicDirectory);if (!local) EnsureOrganizationDocumentFolders(Path.Combine(root, "Organizations", safeOrganization), safeOrganization, false);
            string destination = Path.Combine(directory, safeName), destinationRelative = publicDirectory + "/" + safeName;
            if (String.Equals(source, destination, StringComparison.OrdinalIgnoreCase)) return json.Serialize(new Dictionary<string, object> { { "path", sourceRelative }, { "filename", Path.GetFileName(source) }, { "alreadyCompleted", true } });
            if (File.Exists(destination)) return json.Serialize(new Dictionary<string, object> { { "path", sourceRelative }, { "filename", Path.GetFileName(source) }, { "collision", true }, { "existing", destinationRelative } });
            string recordedHash = CleanLine(expectedSha256, 64).ToLowerInvariant(), sourceHash = IsSha256(recordedHash) ? recordedHash : Sha256Bytes(File.ReadAllBytes(source)), transaction = BeginTransaction(root, "relabel-user-evidence", source, destination, sourceHash, "");
            File.Move(source, destination);FailAfter("relabel-user-evidence-move");
            try { if (!String.Equals(sourceHash, Sha256Bytes(File.ReadAllBytes(destination)), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The relabeled evidence failed its SHA-256 integrity check."); }
            catch { if (!File.Exists(source) && File.Exists(destination)) File.Move(destination, source);throw; }
            CompleteTransaction(transaction);
            if (local) RegisterLocalEvidence(systemId, destination, destinationRelative, sourceRelative);
            return json.Serialize(new Dictionary<string, object> { { "path", destinationRelative }, { "filename", safeName }, { "sha256", sourceHash } });
        }
    }

    public string CompressEvidence(string systemId, string relative)
    {
        lock (RootLock(systemId))
        {
            string root, source, localRoot = LocalEvidenceRoot(systemId), localSource = null;
            try { localSource = SafeRelativePath(localRoot, relative); } catch (PathTooLongException) { }
            if (!String.IsNullOrEmpty(localSource) && (File.Exists(localSource) || File.Exists(localSource + ".zip"))) { root = localRoot;source = localSource; }
            else { Dictionary<string, object> zipped;if (ReadLocalEvidenceMap(systemId).TryGetValue(relative.Replace('\\', '/') + ".zip", out zipped)) { root = localRoot;source = SafeRelativePath(root, Convert.ToString(zipped["localPath"], CultureInfo.InvariantCulture));source = source.Substring(0, source.Length - 4); } else source = ResolveEvidencePath(systemId, relative, out root); }
            RecoverTransactions(root);string normalized = Relative(root, source);
            if (!IsLocalWorkspaceRoot(systemId, root)) throw new InvalidOperationException("Loose PDFs are compressed only in the protected local workspace. Shared-drive evidence is never modified by the compression workflow.");
            if (ContainsManagedStorageDirectory(normalized)) throw new InvalidDataException("Only active evidence files can be compressed.");
            string previous = File.Exists(source) ? LocalPublicEvidencePath(systemId, source) : relative.Replace('\\', '/');
            bool alreadyCompleted;string destination = CompressEvidenceFile(systemId, root, source, false, out alreadyCompleted), compressed = Relative(root, destination).Replace(Path.DirectorySeparatorChar, '/');
            if (previous.StartsWith("Organizations/", StringComparison.OrdinalIgnoreCase) && !IsOrganizationIncomingEvidencePath(previous) && !IsOrganizationReworkEvidencePath(previous)) { compressed = previous + ".zip";RegisterLocalEvidence(systemId, destination, compressed, previous); }
            if (alreadyCompleted) return json.Serialize(new Dictionary<string, object> { { "compressed", compressed }, { "alreadyCompleted", true }, { "sourceRemoved", true }, { "sourcePreserved", false } });
            return json.Serialize(new Dictionary<string, object> { { "compressed", compressed }, { "sourceRemoved", true }, { "sourcePreserved", false } });
        }
    }

    private string CompressEvidenceFile(string systemId, string root, string source, bool allowManaged) { bool ignored;return CompressEvidenceFile(systemId, root, source, allowManaged, out ignored); }

    private string CompressEvidenceFile(string systemId, string root, string source, bool allowManaged, out bool alreadyCompleted)
    {
        alreadyCompleted = false;
        if (!allowManaged && ContainsManagedStorageDirectory(Relative(root, source))) throw new InvalidDataException("Only active evidence files can be compressed.");
        if (!source.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Only a loose PDF can be compressed.");
        string destination = source + ".zip";
        if (!File.Exists(source))
        {
            string existingError;
            if (File.Exists(destination) && TryValidateEvidenceFile(destination, out existingError)) { alreadyCompleted = true;return destination; }
            throw new FileNotFoundException("The selected PDF no longer exists.");
        }
        if (File.Exists(destination))
        {
            string validationError;
            if (!TryValidateEvidenceFile(source, out validationError)) throw new InvalidDataException(String.IsNullOrWhiteSpace(validationError) ? "The selected PDF is invalid." : validationError);
            string sourcePdfHash = EvidencePdfSha256(source);
            string existingError;
            if (!TryValidateEvidenceFile(destination, out existingError)) throw new IOException("A ZIP with the same filename already exists but is not valid evidence. Both files were preserved for collision review.");
            if (!String.Equals(sourcePdfHash, EvidencePdfSha256(destination), StringComparison.OrdinalIgnoreCase)) throw new IOException("A different PDF already occupies the ZIP compression destination. Both files were preserved for collision review.");
            string existingTransaction = BeginTransaction(root, "compression-delete-source", source, destination, sourcePdfHash, "");
            DeleteCompressedSource(systemId, root, source, destination, sourcePdfHash);CompleteTransaction(existingTransaction);alreadyCompleted = true;return destination;
        }
        string stagingDirectory = Path.Combine(LocalPerformanceCacheDirectory(root, "Compression Staging"), Guid.NewGuid().ToString("N")), stagedPdf = Path.Combine(stagingDirectory, "source.pdf"), stagedZip = Path.Combine(stagingDirectory, "source.pdf.zip"), networkTemporary = Path.Combine(Path.GetDirectoryName(destination), ".isut-" + Guid.NewGuid().ToString("N") + ".tmp.zip");
        try
        {
            Directory.CreateDirectory(stagingDirectory);
            var before = new FileInfo(source);before.Refresh();
            using (Stream input = File.Open(source, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var staged = OpenCompatibleFileStream(stagedPdf, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920)) { input.CopyTo(staged);FlushCompatible(staged); }
            var after = new FileInfo(source);after.Refresh();
            if (!after.Exists || before.Length != after.Length || before.LastWriteTimeUtc != after.LastWriteTimeUtc) throw new IOException("The source PDF changed while it was being staged. Both files were preserved; run Sync again.");
            string validationError;
            if (!TryValidateEvidenceFile(stagedPdf, out validationError)) throw new InvalidDataException(String.IsNullOrWhiteSpace(validationError) ? "The selected PDF is invalid." : validationError);
            string sourcePdfHash = EvidencePdfSha256(stagedPdf);
            using (var output = new FileStream(stagedZip, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                using (var archive = new ZipArchive(output, ZipArchiveMode.Create, true))
                {
                    ZipArchiveEntry entry = archive.CreateEntry(Path.GetFileName(source), CompressionLevel.Optimal);
                    using (Stream input = File.Open(stagedPdf, FileMode.Open, FileAccess.Read, FileShare.Read))
                    using (Stream target = entry.Open()) input.CopyTo(target);
                }
                output.Position = 0;
                ValidateEvidenceZip(output, Path.GetFileName(destination));
                FlushCompatible(output);
            }
            using (Stream input = File.Open(stagedZip, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var output = OpenCompatibleFileStream(networkTemporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920)) { input.CopyTo(output);FlushCompatible(output); }
            string uploadedError;
            if (!TryValidateEvidenceFile(networkTemporary, out uploadedError) || !String.Equals(sourcePdfHash, EvidencePdfSha256(networkTemporary), StringComparison.OrdinalIgnoreCase)) throw new IOException("The locally compressed evidence failed verification after transfer to the shared folder. The source PDF was preserved.");
            string transaction = BeginTransaction(root, "compression-delete-source", source, destination, sourcePdfHash, "");
            File.Move(networkTemporary, destination);FailAfter("compression-move");
            try { DeleteCompressedSource(systemId, root, source, destination, sourcePdfHash);CompleteTransaction(transaction); }
            catch { if (File.Exists(source)) TryDelete(destination);throw; }
        }
        catch { TryDelete(networkTemporary);throw; }
        finally
        {
            TryDelete(stagedZip);TryDelete(stagedPdf);
            try { if (Directory.Exists(stagingDirectory)) Directory.Delete(stagingDirectory, false); } catch { }
        }
        return destination;
    }

    private void DeleteCompressedSource(string systemId, string root, string source, string destination, string expectedPdfHash)
    {
        if (!File.Exists(source)) return;
        string workspaceRoot = LocalWorkspaceRoot(systemId);
        if (!String.Equals(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar), Path.GetFullPath(workspaceRoot).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Compressed source PDFs may be removed only from the protected local workspace.");
        string validationError;
        if (!TryValidateEvidenceFile(destination, out validationError) || !String.Equals(expectedPdfHash, EvidencePdfSha256(destination), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The verified ZIP no longer matches its source PDF. The original PDF was retained.");
        File.Delete(source);
        if (File.Exists(source)) throw new IOException("The original PDF could not be removed after ZIP verification.");
        FailAfter("compression-source-delete");
    }

    private bool IsLocalWorkspaceRoot(string systemId, string root)
    {
        return String.Equals(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar), Path.GetFullPath(LocalWorkspaceRoot(systemId)).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase);
    }

    public string StoreEvidence(string systemId, string organization, string kind, string filename, byte[] bytes)
    {
        if (bytes.Length > EvidenceLimit) throw new InvalidDataException("The compressed evidence exceeds the size limit.");
        string entry = SafePart(filename, 180), zipName = entry.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) ? entry : entry + ".zip";
        if (!entry.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Stored evidence must be a ZIP containing exactly one PDF.");
        try { using (var memory = new MemoryStream(bytes, false)) ValidateEvidenceZip(memory, zipName); }
        catch (InvalidDataException) { throw; }
        catch (Exception) { throw new InvalidDataException("The evidence ZIP is invalid or unreadable."); }
        lock (RootLock(systemId))
        {
            string safeOrganization = ValidOrganizationName(organization), directory = LocalIntakeDirectory(systemId, safeOrganization), destination = Path.Combine(directory, zipName), canonical = Path.Combine("Organizations", safeOrganization, OrganizationArtifactStorageFolder(ArtifactStorageFolder(kind), safeOrganization), zipName).Replace(Path.DirectorySeparatorChar, '/');
            AtomicWrite(destination, bytes);RegisterLocalEvidence(systemId, destination, canonical);
        }
        return zipName;
    }

    public string StoreEvidencePdf(string systemId, string organization, string kind, string filename, byte[] pdfBytes)
    {
        if (pdfBytes == null || pdfBytes.Length == 0) throw new InvalidDataException("The evidence PDF is empty.");
        if (pdfBytes.Length > EvidenceLimit) throw new InvalidDataException("The evidence PDF exceeds the size limit.");
        string zipName = SafePart(filename, 180);
        if (!zipName.EndsWith(".pdf.zip", StringComparison.OrdinalIgnoreCase) || !String.Equals(zipName, filename, StringComparison.Ordinal)) throw new InvalidDataException("The stored evidence filename must end with .pdf.zip.");
        string pdfName = zipName.Substring(0, zipName.Length - 4), root = LocalEvidenceRoot(systemId), stagingDirectory = Path.Combine(LocalPerformanceCacheDirectory(Root(systemId), "Manual Evidence Staging"), Guid.NewGuid().ToString("N")), stagedPdf = Path.Combine(stagingDirectory, "source.pdf"), stagedZip = Path.Combine(stagingDirectory, "source.pdf.zip");
        try
        {
            Directory.CreateDirectory(stagingDirectory);
            using (var output = OpenCompatibleFileStream(stagedPdf, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920)) { output.Write(pdfBytes, 0, pdfBytes.Length);FlushCompatible(output); }
            string validationError;
            if (!TryValidateEvidenceFile(stagedPdf, out validationError)) throw new InvalidDataException(String.IsNullOrWhiteSpace(validationError) ? "The evidence PDF is invalid." : validationError);
            using (var output = new FileStream(stagedZip, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                using (var archive = new ZipArchive(output, ZipArchiveMode.Create, true))
                {
                    ZipArchiveEntry entry = archive.CreateEntry(pdfName, CompressionLevel.Optimal);
                    using (Stream input = File.Open(stagedPdf, FileMode.Open, FileAccess.Read, FileShare.Read))
                    using (Stream target = entry.Open()) input.CopyTo(target);
                }
                output.Position = 0;ValidateEvidenceZip(output, zipName);FlushCompatible(output);
            }
            byte[] zipBytes = File.ReadAllBytes(stagedZip);
            if (zipBytes.Length > EvidenceLimit) throw new InvalidDataException("The compressed evidence exceeds the size limit.");
            lock (RootLock(systemId))
            {
                string safeOrganization = ValidOrganizationName(organization), directory = LocalIntakeDirectory(systemId, safeOrganization), destination = Path.Combine(directory, zipName);
                Directory.CreateDirectory(directory);AtomicWrite(destination, zipBytes);
                string storedError;
                if (!TryValidateEvidenceFile(destination, out storedError)) throw new IOException(String.IsNullOrWhiteSpace(storedError) ? "The stored evidence failed verification." : storedError);
                string sha256 = TryFileHash(destination), relative = Path.Combine("Organizations", safeOrganization, OrganizationArtifactStorageFolder(ArtifactStorageFolder(kind), safeOrganization), zipName).Replace(Path.DirectorySeparatorChar, '/');
                RegisterLocalEvidence(systemId, destination, relative);
                if (!IsSha256(sha256)) throw new IOException("The stored evidence failed SHA-256 verification.");
                return json.Serialize(new Dictionary<string, object> { { "filename", zipName }, { "path", relative }, { "sha256", sha256 } });
            }
        }
        finally
        {
            TryDelete(stagedZip);TryDelete(stagedPdf);
            try { if (Directory.Exists(stagingDirectory)) Directory.Delete(stagingDirectory, false); } catch { }
        }
    }

    public string VerifyStoredEvidence(string systemId, string organization, string kind, string filename, string expectedSha256)
    {
        string expected = CleanLine(expectedSha256, 64).ToLowerInvariant();
        if (!IsSha256(expected)) throw new InvalidDataException("The expected evidence SHA-256 value is invalid.");
        string safeName = SafePart(filename, 180);
        if (!safeName.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) || !String.Equals(safeName, filename, StringComparison.Ordinal)) throw new InvalidDataException("The stored evidence filename is invalid.");
        string root, safeOrganization = ValidOrganizationName(organization), relative = Path.Combine("Organizations", safeOrganization, OrganizationArtifactStorageFolder(ArtifactStorageFolder(kind), safeOrganization), safeName).Replace(Path.DirectorySeparatorChar, '/'), path = ResolveEvidencePath(systemId, relative, out root), actual = TryFileHash(path);
        bool stored = String.Equals(actual, expected, StringComparison.OrdinalIgnoreCase);
        return json.Serialize(new Dictionary<string, object> { { "stored", stored }, { "filename", safeName }, { "path", relative }, { "sha256", actual } });
    }

    public string VerifyStoredEvidencePdf(string systemId, string organization, string kind, string filename, string expectedPdfSha256)
    {
        string expected = CleanLine(expectedPdfSha256, 64).ToLowerInvariant();
        if (!IsSha256(expected)) throw new InvalidDataException("The expected evidence PDF SHA-256 value is invalid.");
        string safeName = SafePart(filename, 180);
        if (!safeName.EndsWith(".pdf.zip", StringComparison.OrdinalIgnoreCase) || !String.Equals(safeName, filename, StringComparison.Ordinal)) throw new InvalidDataException("The stored evidence filename is invalid.");
        string root, safeOrganization = ValidOrganizationName(organization), relative = Path.Combine("Organizations", safeOrganization, OrganizationArtifactStorageFolder(ArtifactStorageFolder(kind), safeOrganization), safeName).Replace(Path.DirectorySeparatorChar, '/'), path = ResolveEvidencePath(systemId, relative, out root), containerSha256 = TryFileHash(path), pdfSha256 = "";
        if (IsSha256(containerSha256)) try { pdfSha256 = EvidencePdfSha256(path); } catch { }
        bool stored = String.Equals(pdfSha256, expected, StringComparison.OrdinalIgnoreCase);
        return json.Serialize(new Dictionary<string, object> { { "stored", stored }, { "filename", safeName }, { "path", relative }, { "sha256", containerSha256 }, { "pdfSha256", pdfSha256 } });
    }

    private readonly Dictionary<string, Tuple<string, HashSet<string>>> organizationFolderStamps = new Dictionary<string, Tuple<string, HashSet<string>>>(StringComparer.Ordinal);
    private readonly object organizationFolderGate = new object();

    public string ListOrganizations(string systemId)
    {
        lock (RootLock(systemId))
        {
            string localRoot = LocalEvidenceRoot(systemId), localDirectory = Path.Combine(localRoot, "Organizations");Directory.CreateDirectory(localDirectory);
            // Making sure every organization in the database has its folders means reading and validating the whole working
            // database, which took seconds for thousands of users on every Outlook Needs Attention request. While the working
            // database file is unchanged, the organizations it named last time are reused and only missing folders recreated.
            // The working database is the local workspace copy when there is one, otherwise the protected local cache of the shared one.
            string manifest = LocalWorkspaceManifestPath(localRoot), source = File.Exists(manifest) ? manifest : Path.Combine(LocalPerformanceCacheDirectory(Root(systemId), "Manifest"), LocalManifestCacheFilename);
            string stamp = File.Exists(source) ? source + "|" + new FileInfo(source).Length.ToString(CultureInfo.InvariantCulture) + "|" + File.GetLastWriteTimeUtc(source).Ticks.ToString(CultureInfo.InvariantCulture) : null;
            Tuple<string, HashSet<string>> known;lock (organizationFolderGate) organizationFolderStamps.TryGetValue(systemId, out known);
            if (stamp != null && known != null && known.Item1 == stamp) CreateOrganizationFolders(localRoot, known.Item2);
            else
            {
                string working = ReadWorkingManifest(systemId);
                HashSet<string> named = String.IsNullOrWhiteSpace(working) ? null : EnsureLocalWorkspaceOrganizationFolders(localRoot, ValidateDatabase(working));
                lock (organizationFolderGate) { if (stamp != null && named != null) organizationFolderStamps[systemId] = Tuple.Create(stamp, named);else organizationFolderStamps.Remove(systemId); }
            }
            string[] localNames = Directory.EnumerateDirectories(localDirectory, "*", SearchOption.TopDirectoryOnly).Select(path => new DirectoryInfo(path).Name).Where(name => !ReservedOrganizationName(name)).ToArray();
            string[] names = localNames.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(name => name, StringComparer.OrdinalIgnoreCase).ToArray();
            foreach (string name in names) { string localOrganization = Path.Combine(localDirectory, name);Directory.CreateDirectory(localOrganization);Directory.CreateDirectory(Path.Combine(localOrganization, SafePart(name, 80) + " Complete")); }
            return json.Serialize(names);
        }
    }

    public string CreateOrganization(string systemId, string requested)
    {
        string organization = ValidOrganizationName(requested);
        lock (RootLock(systemId))
        {
            string directory = Path.Combine(LocalEvidenceRoot(systemId), "Organizations", organization);Directory.CreateDirectory(directory);Directory.CreateDirectory(Path.Combine(directory, SafePart(organization, 80) + " Complete"));
            return json.Serialize(new Dictionary<string, object> { { "organization", organization } });
        }
    }

    public string StoreReport(string systemId, string filename, byte[] bytes)
    {
        if (bytes == null || bytes.Length == 0 || bytes.Length > 25L * 1024 * 1024) throw new InvalidDataException("The compliance report is empty or exceeds the 25 MB limit.");
        string safeName = SafePart(filename, 180);
        if (!safeName.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Compliance reports must use the PDF format.");
        using (var memory = new MemoryStream(bytes, false)) ValidatePdfStream(memory, safeName, bytes.Length);
        lock (RootLock(systemId))
        {
            string directory = SupportDirectory(Root(systemId), "Reports"), path = Path.Combine(directory, safeName), hash = Sha256Bytes(bytes), saved = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            AtomicWrite(path, bytes);
            try { AtomicWrite(path + ".sha256", Encoding.ASCII.GetBytes(hash + "  " + safeName + "\n")); }
            catch { TryDelete(path); throw; }
            return json.Serialize(new Dictionary<string, object> { { "filename", safeName }, { "saved", saved }, { "sha256", hash } });
        }
    }

    public string StoreErrorReport(string systemId, string filename, string text) {
        string safeName = SafePart(filename, 180);if (!safeName.EndsWith(".txt", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Error reports must use the TXT format.");
        string entry = (text ?? "").TrimEnd('\r', '\n') + "\r\n";byte[] bytes = Encoding.UTF8.GetBytes(entry);if (bytes.Length <= 2 || bytes.Length > 1024 * 1024) throw new InvalidDataException("The error report entry is empty or exceeds the 1 MB limit.");
        lock (errorReportGate) { string dailyName = "error-report-" + DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) + ".txt";try {
                string root = Root(systemId), path = Path.Combine(SupportDirectory(root, ErrorReportsDirectoryName), dailyName);AppendErrorReportBytes(path, bytes);
                return json.Serialize(new Dictionary<string, object> { { "saved", Relative(root, path).Replace(Path.DirectorySeparatorChar, '/') }, { "localFallback", false } });
            } catch (Exception sharedError) {
                string workspace = LocalWorkspaceRoot(systemId), path = Path.Combine(SupportDirectory(workspace, ErrorReportsDirectoryName), dailyName), warning = "Error-report shared-folder fallback: " + CleanLine(sharedError.Message, 500) + "\r\n";
                AppendErrorReportBytes(path, Encoding.UTF8.GetBytes(warning + entry));
                return json.Serialize(new Dictionary<string, object> { { "saved", "Protected Local Workspace/System/" + ErrorReportsDirectoryName + "/" + dailyName }, { "localFallback", true } });
            } }
    }

    private static void AppendErrorReportBytes(string path, byte[] entry)
    {
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                long existingLength = File.Exists(path) ? new FileInfo(path).Length : 0L;
                byte[] separator = existingLength > 0 ? Encoding.UTF8.GetBytes("\r\n") : new byte[0];
                if (existingLength + separator.Length + entry.Length > ErrorReportFileLimit) throw new InvalidDataException(Path.GetFileName(path) + " exceeds the daily error-report size limit.");
                using (var stream = OpenCompatibleFileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read, 4096))
                {
                    if (separator.Length > 0) stream.Write(separator, 0, separator.Length);
                    stream.Write(entry, 0, entry.Length);FlushCompatible(stream);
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
}
