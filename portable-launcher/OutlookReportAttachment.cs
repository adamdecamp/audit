using System;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

/// <summary>
/// Attaches a Compliance Snapshot that was already stored in this system's
/// Reports folder to an Outlook draft. The browser names the stored report and
/// its SHA-256 instead of uploading the PDF again, so the attachment is the
/// exact audited copy and nothing outside the Reports folder can be attached.
/// </summary>
internal sealed partial class PortableStorage
{
    private static readonly Regex ComplianceReportFilenamePattern = new Regex(@"^(Compliance-Snapshot|Organization-Notice)_[A-Za-z0-9_-]{1,160}\.pdf$", RegexOptions.CultureInvariant);

    /// <summary>True for an Organization Notice stored in Reports (a Compliance Snapshot otherwise).</summary>
    internal static bool IsOrganizationNoticeReport(string filename) { return filename != null && filename.StartsWith("Organization-Notice_", StringComparison.Ordinal); }

    /// <summary>
    /// A draft carries one kind of attachment, except an Organization Notice: for an organization whose users are not
    /// emailed directly, its stored report, the organization's compliance spreadsheet and the templates its users need
    /// go to the group email together.
    /// </summary>
    internal static void ValidateOutlookAttachmentKinds(bool templates, bool snapshot, bool spreadsheet, bool report, string reportFilename, bool evidence)
    {
        if (report && IsOrganizationNoticeReport(reportFilename))
        {
            if (!snapshot || !spreadsheet || evidence) throw new InvalidDataException("An Organization Notice draft attaches its report and the organization's compliance spreadsheet, and only managed templates besides.");
            return;
        }
        if ((templates ? 1 : 0) + (snapshot ? 1 : 0) + (report ? 1 : 0) + (evidence ? 1 : 0) > 1) throw new InvalidDataException("Only one kind of attachment (template documents, an organization snapshot, a Compliance Snapshot, or a completed SAAR) can be added to an Outlook draft.");
    }

    internal static void ValidateOutlookReportReference(string filename, string expectedSha256)
    {
        if (String.IsNullOrEmpty(filename) || filename.Length > 180 || !ComplianceReportFilenamePattern.IsMatch(filename) || !String.Equals(Path.GetFileName(filename), filename, StringComparison.Ordinal)) throw new InvalidDataException("The report attachment name is invalid.");
        if (!IsSha256(expectedSha256)) throw new InvalidDataException("The report attachment checksum is invalid.");
    }

    /// <summary>Copies the stored report to a private temporary folder after checking its checksum and PDF structure.</summary>
    public string StageOutlookReportAttachment(string systemId, string filename, string expectedSha256)
    {
        ValidateOutlookReportReference(filename, expectedSha256);
        string source = Path.Combine(Root(systemId), SystemDirectoryName, "Reports", filename);
        if (!File.Exists(source)) throw new FileNotFoundException("The report is no longer in this system's Reports folder, so it was not attached.");
        byte[] bytes = ReadAllBytesWithRetry(source, 25L * 1024 * 1024);
        if (!String.Equals(Sha256Bytes(bytes), expectedSha256, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The stored report changed after it was generated, so it was not attached.");
        string directory = Path.Combine(Path.GetTempPath(), "AUDIT", "Outlook Attachments", Guid.NewGuid().ToString("N")), destination = Path.Combine(directory, filename);
        try
        {
            Directory.CreateDirectory(directory);
            File.WriteAllBytes(destination, bytes);
            string validationError;
            if (!TryValidateEvidenceFile(destination, out validationError)) throw new InvalidDataException("The report did not pass PDF validation. " + validationError);
            return destination;
        }
        catch
        {
            try { if (File.Exists(destination)) File.Delete(destination); } catch { }
            try { if (Directory.Exists(directory)) Directory.Delete(directory, false); } catch { }
            throw;
        }
    }
    /// <summary>
    /// Checks the evidence reference a completed-SAAR email names: a relative evidence path outside the managed
    /// storage folders, ending in .pdf or .zip, and the SHA-256 the browser saw when Sync checked the file.
    /// </summary>
    internal static void ValidateOutlookEvidenceReference(string relative, string expectedSha256)
    {
        string normalized = (relative ?? "").Replace('\\', '/');
        string[] parts = normalized.Split(new[] { '/' }, StringSplitOptions.None);
        if (normalized.Length == 0 || normalized.Length > 2000 || normalized.StartsWith("/", StringComparison.Ordinal) || normalized.IndexOf(':') >= 0 || normalized.IndexOfAny(new[] { '\r', '\n', '\0' }) >= 0 || parts.Any(part => part.Length == 0 || part == "." || part == "..")) throw new InvalidDataException("The SAAR attachment path is invalid.");
        if (!(normalized.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) || normalized.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) || ContainsManagedStorageDirectory(normalized)) throw new InvalidDataException("Only an evidence PDF can be attached to a SAAR email.");
        if (!IsSha256(expectedSha256)) throw new InvalidDataException("The SAAR attachment checksum is invalid.");
    }

    /// <summary>
    /// True when an Outlook draft request names a completed SAAR to attach, after checking its reference. A completed
    /// SAAR goes to one organization contact as the only To recipient, never to a BCC list.
    /// </summary>
    internal static bool OutlookEvidenceRequested(string evidencePath, string evidenceSha256, string to, int bccCount)
    {
        if (String.IsNullOrEmpty(evidencePath) && String.IsNullOrEmpty(evidenceSha256)) return false;
        ValidateOutlookEvidenceReference(evidencePath, evidenceSha256);
        if (bccCount > 0 || String.IsNullOrWhiteSpace(to) || to.Split(';').Length != 1) throw new InvalidDataException("A completed SAAR can be emailed to one To recipient only.");
        return true;
    }

    /// <summary>
    /// Copies a stored evidence file (a completed SAAR) to a private temporary folder for an Outlook draft, after
    /// checking that it is still the exact file Sync checked and that it passes evidence validation.
    /// </summary>
    public string StageOutlookEvidenceAttachment(string systemId, string relative, string expectedSha256)
    {
        ValidateOutlookEvidenceReference(relative, expectedSha256);
        byte[] bytes;
        try { bytes = ReadRelativeFile(systemId, relative.Replace('\\', '/')); }
        catch (FileNotFoundException) { throw new FileNotFoundException("The SAAR is no longer where Sync found it, so it was not attached. Run Sync again to email it."); }
        if (!String.Equals(Sha256Bytes(bytes), expectedSha256, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("The SAAR changed after Sync checked it, so it was not attached. Run Sync again to email it.");
        string filename = SafePart(Path.GetFileName(relative.Replace('\\', '/').Split('/').Last()), 180);
        string directory = Path.Combine(Path.GetTempPath(), "AUDIT", "Outlook Attachments", Guid.NewGuid().ToString("N")), destination = Path.Combine(directory, filename);
        try
        {
            Directory.CreateDirectory(directory);
            File.WriteAllBytes(destination, bytes);
            string validationError;
            if (!TryValidateEvidenceFile(destination, out validationError)) throw new InvalidDataException("The SAAR did not pass evidence validation, so it was not attached. " + validationError);
            return destination;
        }
        catch
        {
            try { if (File.Exists(destination)) File.Delete(destination); } catch { }
            try { if (Directory.Exists(directory)) Directory.Delete(directory, false); } catch { }
            throw;
        }
    }
}
