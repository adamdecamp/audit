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


// Full Access leases: acquiring, renewing, releasing, expiring, and writing lease metadata.
// Part of PortableStorage, split out of PortableStorage.cs unchanged.
internal sealed partial class PortableStorage
{
    public bool AcquireLease(string systemId, string sessionId)
    {
        ValidateSessionId(sessionId);
        lock (LeaseLock(systemId))
        {
            HeldLease held;
            lock (mapGate) heldLeases.TryGetValue(systemId, out held);
            if (held != null)
            {
                if (!String.Equals(held.SessionId, sessionId, StringComparison.Ordinal)) return false;
                bool refreshed = RefreshLease(systemId, held, false);
                if (refreshed) RememberLastSystem(systemId);
                return refreshed;
            }
            string path = Path.Combine(Root(systemId), "tracker-exclusive-session.lock");
            FileStream stream;
            try { stream = OpenCompatibleFileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 4096); }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
            held = new HeldLease { SessionId = sessionId, Stream = stream };
            try
            {
                InitializeLeaseFence(systemId, held);
                WriteLeaseMetadata(held, false);
                lock (mapGate) heldLeases[systemId] = held;
                RememberLastSystem(systemId);
                return true;
            }
            catch { DisposeLease(held, false); return false; }
        }
    }

    public bool RenewLease(string systemId, string sessionId)
    {
        ValidateSessionId(sessionId);
        // The open FileStream is the authoritative Windows/SMB exclusive lock.
        // A periodic browser heartbeat must never turn into a second synchronous
        // network write while a long Session Commit is already using the share.
        // Actual storage mutations still call OwnsLease before they start (and
        // again after queueing), which validates the shared fencing metadata.
        lock (mapGate)
        {
            HeldLease held;
            if (!heldLeases.TryGetValue(systemId, out held) || !String.Equals(held.SessionId, sessionId, StringComparison.Ordinal)) return false;
            held.LastRenewedUtc = DateTime.UtcNow;
            return true;
        }
    }

    public bool OwnsLease(string systemId, string sessionId)
    {
        if (String.IsNullOrWhiteSpace(sessionId)) return false;
        try { ValidateSessionId(sessionId); }
        catch { return false; }
        lock (LeaseLock(systemId))
        {
            HeldLease held;
            lock (mapGate) heldLeases.TryGetValue(systemId, out held);
            bool owns = held != null && String.Equals(held.SessionId, sessionId, StringComparison.Ordinal) && LeaseFenceMatches(systemId, held);
            if (owns) lock (mapGate) held.LastRenewedUtc = DateTime.UtcNow;
            return owns;
        }
    }

    public void ReleaseLease(string systemId, string sessionId)
    {
        ValidateSessionId(sessionId);
        lock (LeaseLock(systemId))
        {
            HeldLease held;
            lock (mapGate)
            {
                if (!heldLeases.TryGetValue(systemId, out held) || !String.Equals(held.SessionId, sessionId, StringComparison.Ordinal)) return;
                heldLeases.Remove(systemId);
            }
            DisposeLease(held, true);
        }
    }

    public void ReleaseAllLeases()
    {
        HeldLease[] leases;
        lock (mapGate) { leases = heldLeases.Values.ToArray();heldLeases.Clear(); }
        foreach (HeldLease held in leases) DisposeLease(held, true);
    }

    public void Dispose() { Dispose(true); }

    public void Dispose(bool flushBackups)
    {
        try { backupTimer.Dispose(); } catch { }
        DisposeWorkspaceStatusWatchers();
        // The launcher normally finalizes backups before disposal. Forced shutdown
        // deliberately skips a second network flush so a stalled share cannot hold
        // the Windows process open indefinitely; the protected local workspace is
        // retained for recovery on the next launch.
        if (flushBackups) try { FlushDueBackups(true); } catch { }
        HeldLease[] leases;string[] mappedRoots;
        FileSystemWatcher[] watchers;
        lock (mapGate) { leases = heldLeases.Values.ToArray();heldLeases.Clear();mappedRoots = roots.Values.Concat(cachedRoots.Values).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();watchers = changeWatchers.Values.ToArray();changeWatchers.Clear(); }
        foreach (FileSystemWatcher watcher in watchers) try { watcher.Dispose(); } catch { }
        foreach (HeldLease held in leases) DisposeLease(held, true);
        foreach (string root in mappedRoots) PruneEvidenceValidationCache(root, true);
    }

    public void ExpireLeases(TimeSpan maximumAge)
    {
        string[] ids;
        lock (mapGate) ids = heldLeases.Keys.ToArray();
        foreach (string id in ids)
        {
            lock (LeaseLock(id))
            {
                HeldLease expired = null;
                lock (mapGate)
                {
                    HeldLease held;
                    if (heldLeases.TryGetValue(id, out held) && DateTime.UtcNow - held.LastRenewedUtc >= maximumAge) { expired = held; heldLeases.Remove(id); }
                }
                if (expired != null) DisposeLease(expired, true);
            }
        }
    }

    private bool RefreshLease(string systemId, HeldLease held, bool released)
    {
        for (int attempt = 0; attempt < 2; attempt++)
        {
            try { if (!LeaseFenceMatches(systemId, held)) throw new InvalidDataException("The exclusive editor lease was superseded by a newer fenced session.");WriteLeaseMetadata(held, released); return true; }
            catch { if (attempt == 0) Thread.Sleep(50); }
        }
        lock (mapGate) { HeldLease current; if (heldLeases.TryGetValue(systemId, out current) && Object.ReferenceEquals(current, held)) heldLeases.Remove(systemId); }
        DisposeLease(held, false);
        return false;
    }

    private void WriteLeaseMetadata(HeldLease held, bool released)
    {
        var value = new Dictionary<string, object> { { "sessionId", held.SessionId }, { "generation", held.Generation }, { "actor", actor }, { "computer", Environment.MachineName }, { "processId", System.Diagnostics.Process.GetCurrentProcess().Id }, { "updated", DateTime.UtcNow.ToString("o") }, { "released", released }, { "lockType", "exclusive-windows-file-lock-with-fencing" } };
        byte[] bytes = Encoding.UTF8.GetBytes(json.Serialize(value));
        held.Stream.Position = 0;
        held.Stream.Write(bytes, 0, bytes.Length);
        held.Stream.SetLength(bytes.Length);
        FlushCompatible(held.Stream);
        held.LastRenewedUtc = DateTime.UtcNow;
    }

    private void DisposeLease(HeldLease held, bool markReleased)
    {
        if (held == null) return;
        try { if (markReleased) WriteLeaseMetadata(held, true); } catch { }
        try { held.Stream.Dispose(); } catch { }
    }
}
