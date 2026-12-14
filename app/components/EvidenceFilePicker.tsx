'use client';

import { useRef, useState, type DragEvent } from 'react';
import { acceptsEvidenceExtension } from '../application/evidence-validation.ts';
import { notify } from './NotificationCenter.tsx';

const evidenceAccept = '.pdf,.zip,application/pdf,application/zip,application/x-zip-compressed';

export function EvidenceFilePicker({
  kind,
  label = kind,
  file,
  onFile,
  disabled = false,
  required = true,
  canonicalName,
  nameUnavailable = false,
  nameWarning,
  unreadable = false
}: {
  kind: string;
  /** What the system calls this type; the stored type name by default. */ label?: string;
  file?: File | null;
  onFile: (file: File) => void | Promise<void>;
  disabled?: boolean;
  required?: boolean;
  canonicalName?: string;
  /** The chosen file cannot be given a stored name from the details entered as they stand now. */
  nameUnavailable?: boolean;
  /** Shown when the stored name differs from what the chosen file says about itself. */
  nameWarning?: string;
  /** The chosen file was opened but could not be read, so it cannot be stored as it is. */
  unreadable?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null),
    [dragging, setDragging] = useState(false);
  function select(fileToSelect?: File) {
    if (!fileToSelect || disabled) return;
    if (!acceptsEvidenceExtension(fileToSelect.name)) {
      notify(
        `${label}: select a PDF or a ZIP containing exactly one PDF.`,
        'warning',
        'Unsupported Evidence File'
      );
      return;
    }
    void onFile(fileToSelect);
  }
  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    select(event.dataTransfer.files?.[0]);
  }
  // Read-only and archived records cannot take uploads, so show no upload box at all.
  if (disabled) return null;
  return (
    <div
      className={`evidence-picker${dragging ? ' dragging' : ''}${disabled ? ' disabled' : ''}`}
      role="group"
      aria-label={`${label} Upload`}
      onDragEnter={event => {
        event.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragOver={event => {
        event.preventDefault();
        if (!disabled) {
          event.dataTransfer.dropEffect = 'copy';
          setDragging(true);
        }
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={drop}
    >
      <div className="evidence-picker-head">
        <strong>{label}</strong>
        {(file || required) && (
          <b className={file && unreadable ? 'unreadable' : undefined}>
            {file ? (unreadable ? "Can't Read" : 'Ready') : 'Required'}
          </b>
        )}
      </div>
      <p>
        {file?.name || 'Drag and drop a PDF or one-PDF ZIP here, or browse with File Explorer.'}
        {canonicalName && !unreadable && (
          <small>
            Document Renamer validated this upload. It will be stored as {canonicalName}.
          </small>
        )}
        {file && nameUnavailable && (
          <small>
            No stored name can be made for this file from the details entered. Check the name,
            organization, and Access Roles.
          </small>
        )}
        {nameWarning && (
          <small className="evidence-name-warning" role="alert">
            {nameWarning}
          </small>
        )}
      </p>
      <button type="button" disabled={disabled} onClick={() => input.current?.click()}>
        {file ? 'Replace File' : 'Browse Files'}
      </button>
      <input
        ref={input}
        hidden
        type="file"
        accept={evidenceAccept}
        disabled={disabled}
        onChange={event => {
          select(event.target.files?.[0]);
          event.currentTarget.value = '';
        }}
      />
    </div>
  );
}
