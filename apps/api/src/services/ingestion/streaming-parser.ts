import { Readable } from 'node:stream';
import csvParser from 'csv-parser';
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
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
    super(`Unsupported upload file format for "${filename}". Expected .csv, .xlsx, or .xls`);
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

async function readStreamWithinCap(source: NodeJS.ReadableStream | Buffer, maxBytes: number): Promise<Buffer> {
  const { stream } = createByteCappedStream(source, maxBytes);
  const chunks: Buffer[] = [];

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    stream.on('error', fail);
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
  });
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

  return new Promise<StreamingParseResult>((resolve, reject) => {
    let settled = false;
    let streamError: unknown = null;

    const fail = (err: unknown) => {
      if (!streamError) {
        streamError = err;
      }
      if (!stream.destroyed) {
        stream.destroy();
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    stream.on('error', fail);

    void (async () => {
      try {
        const workbookReader = new ExcelJS.stream.xlsx.WorkbookReader(stream as unknown as Readable, {
          worksheets: 'emit',
          entries: 'emit',
        });

        let headers: string[] = [];
        let totalRowsRead = 0;

        for await (const worksheet of workbookReader) {
          for await (const row of worksheet) {
            if (streamError) {
              fail(streamError);
              return;
            }

            const rowValues = Array.isArray(row.values) ? row.values.slice(1) : [];

            if (row.number === 1) {
              headers = rowValues.map((val) =>
                normalizeHeaderKey(val === null || val === undefined ? '' : String(val)),
              );
              continue;
            }

            if (headers.length === 0) continue;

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

            processRawRecord(row.number, record, validRows, invalidRows, seenEmails);
          }
          // Only parse the first worksheet in batch recipient uploads
          break;
        }

        if (streamError) {
          fail(streamError);
          return;
        }

        if (!settled) {
          settled = true;
          resolve({
            validRows,
            invalidRows,
            totalRowsRead,
            bytesRead: getBytesRead(),
          });
        }
      } catch (err) {
        fail(err ?? streamError);
      }
    })();
  });
}

export async function parseXlsStream(
  source: NodeJS.ReadableStream | Buffer,
  maxBytes: number = MAX_UPLOAD_BYTES,
): Promise<StreamingParseResult> {
  const buffer = await readStreamWithinCap(source, maxBytes);
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const firstSheetName = workbook.SheetNames[0];

  const validRows: ParsedRecipientRow[] = [];
  const invalidRows: InvalidRecipientRow[] = [];
  const seenEmails = new Set<string>();

  if (!firstSheetName) {
    return {
      validRows,
      invalidRows,
      totalRowsRead: 0,
      bytesRead: buffer.byteLength,
    };
  }

  const sheet = workbook.Sheets[firstSheetName];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: false,
    defval: '',
  });

  let headers: string[] = [];
  let totalRowsRead = 0;

  for (let idx = 0; idx < matrix.length; idx += 1) {
    const rowNumber = idx + 1;
    const rowValues = Array.isArray(matrix[idx]) ? matrix[idx] : [];

    if (rowNumber === 1) {
      headers = rowValues.map((val) =>
        normalizeHeaderKey(val === null || val === undefined ? '' : String(val)),
      );
      continue;
    }

    if (headers.length === 0) continue;

    totalRowsRead += 1;
    const record: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i += 1) {
      const key = headers[i];
      if (!key) continue;
      record[key] = rowValues[i] ?? '';
    }

    processRawRecord(rowNumber, record, validRows, invalidRows, seenEmails);
  }

  return {
    validRows,
    invalidRows,
    totalRowsRead,
    bytesRead: buffer.byteLength,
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
  if (lower.endsWith('.xls')) {
    return parseXlsStream(source, maxBytes);
  }
  throw new UnsupportedUploadFormatError(filename);
}