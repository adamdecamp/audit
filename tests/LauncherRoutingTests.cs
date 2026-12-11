using System;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

// The test launcher has no window to show the folder picker, so a test names the folder it "chooses" (null cancels).
internal sealed partial class TrackerContext
{
    internal string E2EFolderChoice;
    partial void ChooseFolderForTests(ref Task<string> choice) { choice = Task.FromResult(E2EFolderChoice); }
}

// Runs the launcher's real loopback router (TrackerContext in its AUDIT_E2E form) to check how it authorizes
// storage requests: access modes, the exclusive lease, the operator identity, queue waits, and the long-operation
// heartbeat. None of these requests touch DPAPI, so they also run outside Windows.
internal static class LauncherRoutingTests
{
    private static void Assert(bool condition, string message) { if (!condition) throw new Exception(message); }

    private static string Body(string response)
    {
        int start = response.IndexOf("\r\n\r\n", StringComparison.Ordinal);
        return start < 0 ? "" : response.Substring(start + 4);
    }

    private static string Request(TrackerContext context, string method, string path, string body = null, string leaseSession = "e2e-session")
    {
        return PortableStorageTests.RawLauncherRequest(context, method, path, body == null ? null : Encoding.UTF8.GetBytes(body), true, true, null, leaseSession);
    }

    private static string Control(TrackerContext context) { return Body(Request(context, "GET", "/api/control")); }

    internal static void Run(string parent)
    {
        RunQueueWaits();
        string root = Path.Combine(parent, "launcher-routing");Directory.CreateDirectory(root);
        var context = new TrackerContext(root);
        try
        {
            RunLeaseOwnership(context);
            RunOperatorIdentity(context);
            RunLongOperationHeartbeat(context);
            RunAccessModeSwitch(context);
            RunFolderSelection(context, root);
            RunEvidenceReceipts(context);
            RunSyncAndCommitRoutes(context);
            RunFolderChoiceNotReplayed(context, root);
            RunPresence(context);
        }
        finally { context.StopE2E(); }
    }

    private static void RunQueueWaits()
    {
        Assert(LauncherPolicy.StorageQueueWaitMilliseconds("workspace-publish", "POST") == 4 * 60 * 60 * 1000, "Session Commit must be allowed to wait behind a legitimate long-running storage operation instead of failing after two minutes.");
        Assert(LauncherPolicy.StorageQueueWaitMilliseconds("audit-batch", "POST") == 10 * 60 * 1000, "Tamper-evident audit batches must tolerate a slow or already-running audit append without failing after the ordinary two-minute queue wait.");
        Assert(LauncherPolicy.StorageQueueWaitMilliseconds("manifest", "GET") == 30000 && LauncherPolicy.StorageQueueWaitMilliseconds("manifest", "HEAD") == 30000 && LauncherPolicy.StorageQueueWaitMilliseconds("manifest", "POST") == 120000, "Ordinary storage reads and writes must retain their bounded queue waits.");
        Assert(!LauncherPolicy.StorageActionRequiresSerialization("workspace-progress") && LauncherPolicy.StorageQueueWaitMilliseconds("workspace-progress", "GET") == 0, "Session Commit progress reads must not wait behind the publication they monitor.");
        Assert(!LauncherPolicy.StorageActionUsesOperationReceipt("select") && !LauncherPolicy.StorageActionUsesOperationReceipt("select-readonly") && !LauncherPolicy.StorageActionUsesOperationReceipt("select-confirm") && !LauncherPolicy.StorageActionUsesOperationReceipt("forget") && LauncherPolicy.StorageActionUsesOperationReceipt("manifest"), "Folder choice and forgetting a folder are never replayed from a receipt; other mutations are.");
        Assert(!LauncherPolicy.StorageActionRequiresSerialization("evidence-status") && !LauncherPolicy.StorageActionRequiresSerialization("evidence-pdf-status"), "Checking whether a slow evidence upload landed must not wait behind that upload.");
    }

    private static void RunLeaseOwnership(TrackerContext context)
    {
        const string missingLease = "The exclusive Full Access lease is missing or is owned by another session.";
        string foreign = Request(context, "POST", "/api/storage/e2e-system/manifest", "{}", "another-session");
        Assert(foreign.StartsWith("HTTP/1.1 403", StringComparison.Ordinal) && Body(foreign) == missingLease, "A mutation must be refused when another session holds the lease. Response: " + foreign);
        string unnamed = Request(context, "POST", "/api/storage/e2e-system/manifest", "{}", null);
        Assert(unnamed.StartsWith("HTTP/1.1 403", StringComparison.Ordinal) && Body(unnamed) == missingLease, "A mutation must be refused when it names no lease session. Response: " + unnamed);
        // The owner's empty manifest reaches the storage layer, which rejects it as invalid data, not as a lease failure.
        string owned = Request(context, "POST", "/api/storage/e2e-system/manifest", "{}");
        Assert(owned.StartsWith("HTTP/1.1 400", StringComparison.Ordinal) && Body(owned) != missingLease, "The lease owner's mutation must pass the lease check. Response: " + owned);
        string read = Request(context, "GET", "/api/storage/e2e-system/manifest", null, null);
        Assert(read.StartsWith("HTTP/1.1 200", StringComparison.Ordinal), "A read needs no lease. Response: " + read);
        string otherLease = Request(context, "POST", "/api/storage/e2e-system/lease-renew?session=another-session", null, "e2e-session");
        Assert(otherLease.StartsWith("HTTP/1.1 403", StringComparison.Ordinal) && Body(otherLease) == "The lease session identity is invalid.", "A lease request must name the session that sends it. Response: " + otherLease);
    }

    private static void RunOperatorIdentity(TrackerContext context)
    {
        string late = Request(context, "POST", "/api/operator-profile", "{\"fullName\":\"Late Change\"}");
        Assert(late.StartsWith("HTTP/1.1 409", StringComparison.Ordinal) && Body(late) == "The operator identity can be registered only before choosing an access mode.", "The operator identity must be fixed once an access mode is chosen. Response: " + late);
    }

    private static void RunLongOperationHeartbeat(TrackerContext context)
    {
        Assert(Control(context).Contains("\"activeStorageRequests\":0,\"longOperationActive\":false"), "An idle launcher reports no storage work.");
        Assert(Request(context, "POST", "/api/operation-active").StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Control(context).Contains("\"longOperationActive\":true"), "A long Sync or update marks the launcher busy so it is not shut down or disconnected.");
        Assert(Request(context, "POST", "/api/operation-idle").StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Control(context).Contains("\"longOperationActive\":false"), "Finishing the long operation clears the busy state.");
        Request(context, "POST", "/api/operation-active");
        FieldInfo heartbeat = typeof(TrackerContext).GetField("lastLongOperationHeartbeatUtc", BindingFlags.Instance | BindingFlags.NonPublic);
        MethodInfo evaluate = typeof(TrackerContext).GetMethod("EvaluateLifecycle", BindingFlags.Instance | BindingFlags.NonPublic);
        heartbeat.SetValue(context, DateTime.UtcNow - TimeSpan.FromMinutes(4));evaluate.Invoke(context, null);
        Assert(Control(context).Contains("\"longOperationActive\":true"), "A long operation stays active while its heartbeat is under five minutes old.");
        heartbeat.SetValue(context, DateTime.UtcNow - TimeSpan.FromMinutes(5));evaluate.Invoke(context, null);
        Assert(Control(context).Contains("\"longOperationActive\":false"), "A long operation whose browser stopped its heartbeat for five minutes no longer holds the launcher busy.");
        Assert(Control(context).Contains("\"shutdownRequested\":false"), "Expiring the heartbeat alone must not request a shutdown.");
    }

    private static void RunAccessModeSwitch(TrackerContext context)
    {
        Assert(Request(context, "POST", "/api/session-downgrade").StartsWith("HTTP/1.1 200", StringComparison.Ordinal), "Full Access can switch to Read-Only.");
        string refused = Request(context, "POST", "/api/storage/e2e-system/manifest", "{}");
        Assert(refused.StartsWith("HTTP/1.1 403", StringComparison.Ordinal) && Body(refused) == "Read-Only Access cannot modify the mapped information system.", "Read-Only must refuse a mutation and say why. Response: " + refused);
        Assert(Request(context, "GET", "/api/storage/e2e-system/manifest").StartsWith("HTTP/1.1 200", StringComparison.Ordinal), "Read-Only keeps reading the mapped system.");
        string lease = Request(context, "POST", "/api/storage/e2e-system/lease-acquire?session=e2e-session");
        Assert(lease.StartsWith("HTTP/1.1 403", StringComparison.Ordinal) && Body(lease) == "Read-Only Access cannot modify the mapped information system.", "Read-Only must not take the editor lease. Response: " + lease);
        string upgraded = Request(context, "POST", "/api/session-upgrade");
        Assert(upgraded.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(upgraded) == "{\"mode\":\"full\"}", "Read-Only can switch back to Full Access without restarting. Response: " + upgraded);
        Assert(Request(context, "POST", "/api/storage/e2e-system/lease-acquire?session=e2e-session").Contains("\"acquired\":true"), "Full Access takes the lease again after the switch.");
        string write = Request(context, "POST", "/api/storage/e2e-system/manifest", "{}");
        Assert(write.StartsWith("HTTP/1.1 400", StringComparison.Ordinal), "Full Access with its lease reaches storage again. Response: " + write);
    }

    private static string MappedFolder(TrackerContext context, string systemId)
    {
        object storage = typeof(TrackerContext).GetField("storage", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(context);
        try { return ((PortableStorage)storage).FolderPath(systemId); }
        catch (Exception) { return null; }
    }

    private static string Selection(string response)
    {
        Match match = Regex.Match(Body(response), "\"selection\":\"([^\"]+)\"");
        Assert(response.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && match.Success, "Choosing a folder should return a selection to confirm. Response: " + response);
        return match.Groups[1].Value;
    }

    // Choosing a folder only inspects it: nothing is mapped until the app confirms the choice, and only Full Access
    // can confirm a folder for editing. A choice can be confirmed once.
    private static void RunFolderSelection(TrackerContext context, string root)
    {
        string folder = Path.Combine(root, "chosen-folder");Directory.CreateDirectory(folder);
        context.E2EFolderChoice = null;
        Assert(Body(Request(context, "POST", "/api/storage/chosen/select")) == "{\"cancelled\":true}", "Cancelling the folder picker should map nothing.");
        context.E2EFolderChoice = folder;
        string forEditing = Selection(Request(context, "POST", "/api/storage/chosen/select"));
        Assert(MappedFolder(context, "chosen") == null, "Choosing a folder must not map it before the app confirms.");
        Assert(Request(context, "POST", "/api/session-downgrade").StartsWith("HTTP/1.1 200", StringComparison.Ordinal), "Full Access can switch to Read-Only.");
        string refused = Request(context, "POST", "/api/storage/chosen/select-confirm?selection=" + forEditing);
        Assert(refused.StartsWith("HTTP/1.1 403", StringComparison.Ordinal) && Body(refused) == "Full Access is required to map this folder for editing.", "Read-Only must not confirm a folder chosen for editing. Response: " + refused);
        Assert(MappedFolder(context, "chosen") == null, "A refused confirmation must map nothing.");
        string reused = Request(context, "POST", "/api/storage/chosen/select-confirm?selection=" + forEditing);
        Assert(reused.StartsWith("HTTP/1.1 409", StringComparison.Ordinal) && Body(reused) == "That folder choice expired or was already used. Choose the folder again.", "A folder choice can be confirmed only once. Response: " + reused);
        Assert(Request(context, "POST", "/api/session-upgrade").StartsWith("HTTP/1.1 200", StringComparison.Ordinal), "Read-Only can switch back to Full Access.");
        string again = Selection(Request(context, "POST", "/api/storage/chosen/select"));
        string edited = Request(context, "POST", "/api/storage/chosen/select-confirm?selection=" + again);
        Assert(edited.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(edited).Contains("\"folderName\":\"chosen-folder\""), "Full Access can confirm a folder chosen for editing. Response: " + edited);
        Assert(String.Equals(MappedFolder(context, "chosen"), folder, StringComparison.OrdinalIgnoreCase), "Confirming for editing maps the chosen folder.");
        string saved = Request(context, "POST", "/api/storage/chosen/manifest", PortableStorageTests.Database("chosen@example.mil"));
        Assert(saved.StartsWith("HTTP/1.1 200", StringComparison.Ordinal), "The confirmed folder takes a database. Response: " + saved);
        Assert(Request(context, "POST", "/api/session-downgrade").StartsWith("HTTP/1.1 200", StringComparison.Ordinal), "Full Access can switch to Read-Only.");
        string forViewing = Selection(Request(context, "POST", "/api/storage/viewed/select-readonly"));
        Assert(MappedFolder(context, "viewed") == null, "Choosing a folder to view must not map it before the app confirms.");
        string viewed = Request(context, "POST", "/api/storage/viewed/select-confirm?selection=" + forViewing);
        Assert(viewed.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(viewed).Contains("chosen@example.mil"), "Read-Only can confirm a folder chosen for viewing. Response: " + viewed);
        Assert(String.Equals(MappedFolder(context, "viewed"), folder, StringComparison.OrdinalIgnoreCase), "Confirming for viewing maps the chosen folder.");
        Assert(Request(context, "POST", "/api/session-upgrade").StartsWith("HTTP/1.1 200", StringComparison.Ordinal), "Read-Only can switch back to Full Access.");
    }

    // After an upload times out, the app asks whether the exact file landed. Both receipts are reads routed to storage.
    private static void RunEvidenceReceipts(TrackerContext context)
    {
        string zero = new string('0', 64);
        string zip = Request(context, "GET", "/api/storage/e2e-system/evidence-status?organization=GOV&kind=SAAR&filename=Shaw_Vivian_(GOV)_SAAR_24AUG2026.zip&sha256=" + zero, null, null);
        Assert(zip.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(zip).Contains("\"stored\":false"), "A ZIP upload receipt reports a file that is not stored. Response: " + zip);
        string pdf = Request(context, "GET", "/api/storage/e2e-system/evidence-pdf-status?organization=GOV&kind=User%20Agreement&filename=Shaw_Vivian_(GOV)_User_Agreement_24AUG2026.pdf.zip&sha256=" + zero, null, null);
        Assert(pdf.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(pdf).Contains("\"stored\":false"), "A PDF upload receipt reports a file that is not stored. Response: " + pdf);
        Assert(Request(context, "POST", "/api/storage/e2e-system/lease-acquire?session=e2e-session").Contains("\"acquired\":true"), "Full Access takes the lease back after the folder choice test.");
        string uploaded = PortableStorageTests.RawLauncherRequest(context, "POST", "/api/storage/e2e-system/evidence-pdf?organization=GOV&kind=User%20Agreement&filename=Shaw_Vivian_(GOV)_User_Agreement_24AUG2026.pdf.zip", PortableStorageTests.PdfBytes(), true, true);
        Assert(uploaded.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(uploaded).Contains("\"filename\":\"Shaw_Vivian_(GOV)_User_Agreement_24AUG2026.pdf.zip\""), "A manual PDF upload is zipped and stored by the launcher. Response: " + uploaded);
        string landed = Request(context, "GET", "/api/storage/e2e-system/evidence-pdf-status?organization=GOV&kind=User%20Agreement&filename=Shaw_Vivian_(GOV)_User_Agreement_24AUG2026.pdf.zip&sha256=" + PortableStorageTests.Sha256(PortableStorageTests.PdfBytes()), null, null);
        Assert(landed.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(landed).Contains("\"stored\":true"), "The PDF upload receipt confirms the stored PDF. Response: " + landed);
    }

    // Commit, Sync, and the Sync cache cleanup are routed to their storage operations.
    private static void RunSyncAndCommitRoutes(TrackerContext context)
    {
        string commit = Request(context, "POST", "/api/storage/e2e-system/state-commit", "not json");
        Assert(commit.StartsWith("HTTP/1.1 400", StringComparison.Ordinal) && Body(commit).Contains("The combined database commit is invalid JSON."), "A database commit reaches the combined database and CSV save. Response: " + commit);
        string sync = Request(context, "POST", "/api/storage/e2e-system/sync-pipeline?rules=1&full=1");
        Assert(sync.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(sync).Contains("\"enumerationCacheHits\""), "Sync runs the launcher's scan pipeline. Response: " + sync);
        string cleared = Request(context, "POST", "/api/storage/e2e-system/sync-cache-clear");
        Assert(cleared.StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Body(cleared) == "{\"cleared\":true}", "Sync clears its validation cache when it finishes. Response: " + cleared);
    }

    // A retried request with the same operation id normally replays its saved receipt, but a folder choice must show
    // the picker again: replaying it would not recreate the mapping.
    private static void RunFolderChoiceNotReplayed(TrackerContext context, string root)
    {
        string first = Path.Combine(root, "receipt-first"), second = Path.Combine(root, "receipt-second");Directory.CreateDirectory(first);Directory.CreateDirectory(second);
        context.E2EFolderChoice = first;
        string chosen = PortableStorageTests.RawLauncherRequest(context, "POST", "/api/storage/receipts/select", null, true, true, null, "e2e-session", "RECEIPT-OPERATION-1");
        Assert(Body(chosen).Contains("\"folderName\":\"receipt-first\""), "The first folder choice names the first folder. Response: " + chosen);
        context.E2EFolderChoice = second;
        string retried = PortableStorageTests.RawLauncherRequest(context, "POST", "/api/storage/receipts/select", null, true, true, null, "e2e-session", "RECEIPT-OPERATION-1");
        Assert(Body(retried).Contains("\"folderName\":\"receipt-second\""), "Retrying a folder choice must show the picker again, not replay the earlier choice. Response: " + retried);
    }

    // After 90 seconds without a page heartbeat the launcher starts a browser-closed shutdown, unless a storage request
    // or long operation is still running. A heartbeat that arrives in time cancels that shutdown, and only that one.
    private static void RunPresence(TrackerContext context)
    {
        FieldInfo presence = typeof(TrackerContext).GetField("lastPresenceUtc", BindingFlags.Instance | BindingFlags.NonPublic), reason = typeof(TrackerContext).GetField("shutdownReason", BindingFlags.Instance | BindingFlags.NonPublic), requested = typeof(TrackerContext).GetField("shutdownRequestedUtc", BindingFlags.Instance | BindingFlags.NonPublic);
        MethodInfo evaluate = typeof(TrackerContext).GetMethod("EvaluateLifecycle", BindingFlags.Instance | BindingFlags.NonPublic);
        Request(context, "POST", "/api/operation-active");
        presence.SetValue(context, DateTime.UtcNow - TimeSpan.FromMinutes(2));evaluate.Invoke(context, null);
        Assert(Control(context).Contains("\"shutdownRequested\":false"), "A long operation keeps the launcher open even when the page heartbeat is late.");
        Request(context, "POST", "/api/operation-idle");
        presence.SetValue(context, DateTime.UtcNow - TimeSpan.FromMinutes(2));evaluate.Invoke(context, null);
        Assert(Control(context).Contains("\"shutdownRequested\":true") && Convert.ToString(reason.GetValue(context)) == "browser-closed", "Without a heartbeat for 90 seconds the launcher starts a browser-closed shutdown.");
        Assert(Request(context, "POST", "/api/presence").StartsWith("HTTP/1.1 200", StringComparison.Ordinal) && Control(context).Contains("\"shutdownRequested\":false"), "A heartbeat cancels a pending browser-closed shutdown.");
        reason.SetValue(context, "idle");requested.SetValue(context, (DateTime?)DateTime.UtcNow);
        Request(context, "POST", "/api/presence");
        Assert(Convert.ToString(reason.GetValue(context)) == "idle", "A heartbeat must not cancel an idle shutdown.");
        reason.SetValue(context, null);requested.SetValue(context, null);
        Assert(!TrackerContext.ShutdownShouldExit("idle", TimeSpan.FromHours(8), false, false, true, false), "Even a long-overdue shutdown waits until pending backups are written.");
    }
}
