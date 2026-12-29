export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };
export interface RecordIdentity {
  id: string;
  tenantId?: string;
  updatedAt?: string;
}

/** The JSON body exposed by console/API error handlers; it is not an Error instance. */
export interface ApiError {
  error: string;
  code?: string;
  details?: JsonObject;
}

export interface ServiceError extends Error {
  class?:
    | 'transient'
    | 'rate-limited'
    | 'upstream-content'
    | 'decision'
    | 'configuration'
    | 'unclassified';
  httpStatus?: number;
  retryAfterMs?: number;
  retryAfterSeconds?: number;
  host?: string;
  upstreamHost?: string;
  candidateCount?: number;
  retryable?: boolean;
  status?: number;
  code?: string;
  details?: JsonObject;
  uploadAttempted?: boolean;
}
