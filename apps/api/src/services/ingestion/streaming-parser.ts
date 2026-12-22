import { Readable } from 'node:stream';
import csvParser from 'csv-parser';
import ExcelJS from 'exceljs';
import { normalizeWhitespace, sanitizeAndValidateEmail } from './sanitization.js';

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export interface ParsedRecipientRow {
  rowNumber: number;
  email: string;
  rawEmail: string;
  fullName?: string;
  metadata: Record<string, string>;
}

export interface InvalidRecipientRow {
  rowNumber: number;
  rawEmail: string;
  reason: string;
}

export interface StreamingParseResult {
  validRows: ParsedRecipientRow[];
  invalidRows: InvalidRecipientRow[];
  totalRowsRead: number;
  bytesRead: number;
}

export class UploadSizeExceededError extends Error {
  readonly code = 'UPLOAD_SIZE_EXCEEDED';
  readonly maxBytes: number;

  constructor(maxBytes: number = MAX_UPLOAD_BYTES) {
    super(`Upload exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = 'UploadSizeExceededError';
    this.maxBytes = maxBytes;
  }
}

export class UnsupportedUploadFormatError extends Error {
  readonly code = 'UNSUPPORTED_UPLOAD_FORMAT';
  readonly filename: string;

  constructor(filename: string) {
    super(`Unsupported upload file format for "${filename}". Expected .csv or .xlsx`);
    this.name = 'UnsupportedUploadFormatError';
    this.filename = filename;
  }
}

function normalizeHeaderKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function extractField(record: Record<string, string>, keys: string[]): string {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== '') {
      return record[key];
    }
  }
  return '';
}

function processRawRecord(
  rowNumber: number,
  rawRecord: Record<string, unknown>,
  validRows: ParsedRecipientRow[],
  invalidRows: InvalidRecipientRow[],
  seenEmails: Set<string>,
): void {
  const normalizedRecord: Record<string, string> = {};

  for (const [rawKey, rawVal] of Object.entries(rawRecord)) {
    const key = normalizeHeaderKey(rawKey);
    if (!key) continue;
    normalizedRecord[key] = rawVal === null || rawVal === undefined ? '' : normalizeWhitespace(String(rawVal));
  }

  const emailCandidate = extractField(normalizedRecord, ['email', 'e_mail', 'email_address', 'mail']);
  const fullNameCandidate = extractField(normalizedRecord, ['full_name', 'fullname', 'name', 'recipient_name']);

  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(normalizedRecord)) {
    if (
      value !== '' &&
      !['email', 'e_mail', 'email_address', 'mail', 'full_name', 'fullname', 'name', 'recipient_name'].includes(key)
    ) {
      metadata[key] = value;
    }
  }

  const sanitized = sanitizeAndValidateEmail(emailCandidate);
  if (!sanitized.isValid || !sanitized.normalizedEmail) {
    invalidRows.push({
      rowNumber,
      rawEmail: sanitized.rawEmail,
      reason: sanitized.reason ?? 'INVALID_FORMAT',
    });
    return;
  }

  const dedupeKey = sanitized.normalizedEmail.toLowerCase();
  if (seenEmails.has(dedupeKey)) {
    invalidRows.push({
      rowNumber,
      rawEmail: sanitized.rawEmail,
      reason: 'DUPLICATE_EMAIL',
    });
    return;
  }

  seenEmails.add(dedupeKey);
  validRows.push({
    rowNumber,
    email: sanitized.normalizedEmail,
    rawEmail: sanitized.rawEmail,
    fullName: fullNameCandidate || undefined,
    metadata,
  });
}

function createByteCappedStream(source: NodeJS.ReadableStream | Buffer, maxBytes: number): {
  stream: Readable;
  getBytesRead: () => number;
} {
  let bytesRead = 0;
  const inputStream = Buffer.isBuffer(source) ? Readable.from(source) : source;

  const capped = new Readable({
    read() {},
  });

  inputStream.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytesRead += buf.length;

    if (bytesRead > maxBytes) {
      const sizeErr = new UploadSizeExceededError(maxBytes);
      if (!capped.destroyed) {
        capped.destroy(sizeErr);
      }
      if ('destroy' in inputStream && typeof inputStream.destroy === 'function') {
        inputStream.destroy();
      }
      return;
    }

    if (!capped.destroyed) {
      capped.push(buf);
    }
  });

  inputStream.on('end', () => {
    if (!capped.destroyed) {
      capped.push(null);
    }
  });

  inputStream.on('error', (err) => {
    if (!capped.destroyed) {
      capped.destroy(err);
    }
  });

  return {
    stream: capped,
    getBytesRead: () => bytesRead,
  };
}

export async function parseCsvStream(
  source: NodeJS.ReadableStream | Buffer,
  maxBytes: number = MAX_UPLOAD_BYTES,
): Promise<StreamingParseResult> {
  const { stream, getBytesRead } = createByteCappedStream(source, maxBytes);
  const validRows: ParsedRecipientRow[] = [];
  const invalidRows: InvalidRecipientRow[] = [];
  const seenEmails = new Set<string>();
  let rowNumber = 1;

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const parser = csvParser({
      mapHeaders: ({ header }) => normalizeHeaderKey(header),
    });

    stream.on('error', fail);
    parser.on('error', fail);

    parser.on('data', (row: Record<string, string>) => {
      rowNumber += 1;
      processRawRecord(rowNumber, row, validRows, invalidRows, seenEmails);
    });

    parser.on('end', () => {
      if (!settled) {
        settled = true;
        resolve({
          validRows,
          invalidRows,
          totalRowsRead: rowNumber - 1,
          bytesRead: getBytesRead(),
        });
      }
    });

    stream.pipe(parser);
  });
}

export async function parseXlsxStream(
  source: NodeJS.ReadableStream | Buffer,
  maxBytes: number = MAX_UPLOAD_BYTES,
): Promise<StreamingParseResult> {
  const { stream, getBytesRead } = createByteCappedStream(source, maxBytes);
  const validRows: ParsedRecipientRow[] = [];
  const invalidRows: InvalidRecipientRow[] = [];
  const seenEmails = new Set<string>();

  const buffer = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);

  const worksheet = workbook.worksheets[0];
  let headers: string[] = [];
  let totalRowsRead = 0;

  if (worksheet) {
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const rowValues = Array.isArray(row.values) ? row.values.slice(1) : [];

      if (rowNumber === 1) {
        headers = rowValues.map((val) =>
          normalizeHeaderKey(val === null || val === undefined ? '' : String(val)),
        );
        return;
      }

      if (headers.length === 0) return;

      totalRowsRead += 1;
      const record: Record<string, unknown> = {};
      for (let i = 0; i < headers.length; i += 1) {
        const key = headers[i];
        if (!key) continue;
        const cellVal = rowValues[i];
        record[key] =
          cellVal && typeof cellVal === 'object' && 'text' in cellVal
            ? (cellVal as { text?: string }).text ?? ''
            : cellVal;
      }

      processRawRecord(rowNumber, record, validRows, invalidRows, seenEmails);
    });
  }

  return {
    validRows,
    invalidRows,
    totalRowsRead,
    bytesRead: getBytesRead(),
  };
}

export async function parseRecipientUploadStream(
  filename: string,
  source: NodeJS.ReadableStream | Buffer,
  maxBytes: number = MAX_UPLOAD_BYTES,
): Promise<StreamingParseResult> {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.csv')) {
    return parseCsvStream(source, maxBytes);
  }
  if (lower.endsWith('.xlsx')) {
    return parseXlsxStream(source, maxBytes);
  }
  throw new UnsupportedUploadFormatError(filename);
}