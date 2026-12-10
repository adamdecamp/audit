using System;
using System.IO;
using System.Reflection;
using System.Text;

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
        }
        finally { context.StopE2E(); }
    }

    private static void RunQueueWaits()
    {
        Assert(LauncherPolicy.StorageQueueWaitMilliseconds("workspace-publish", "POST") == 4 * 60 * 60 * 1000, "Session Commit must be allowed to wait behind a legitimate long-running storage operation instead of failing after two minutes.");
        Assert(LauncherPolicy.StorageQueueWaitMilliseconds("audit-batch", "POST") == 10 * 60 * 1000, "Tamper-evident audit batches must tolerate a slow or already-running audit append without failing after the ordinary two-minute queue wait.");
        Assert(LauncherPolicy.StorageQueueWaitMilliseconds("manifest", "GET") == 30000 && LauncherPolicy.StorageQueueWaitMilliseconds("manifest", "HEAD") == 30000 && LauncherPolicy.StorageQueueWaitMilliseconds("manifest", "POST") == 120000, "Ordinary storage reads and writes must retain their bounded queue waits.");
        Assert(!LauncherPolicy.StorageActionRequiresSerialization("workspace-progress") && LauncherPolicy.StorageQueueWaitMilliseconds("workspace-progress", "GET") == 0, "Session Commit progress reads must not wait behind the publication they monitor.");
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
}
