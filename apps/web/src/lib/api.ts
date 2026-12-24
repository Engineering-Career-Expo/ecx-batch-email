import type { ApiErrorBody } from "@/types/api";
import { clearSession, getSession } from "./session";

const BASE = "/api/v1";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== "object" || value === null || !("error" in value)) return false;
  const error = (value as { error: unknown }).error;
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string" &&
    typeof (error as { message?: unknown }).message === "string"
  );
}

function signOut(): void {
  clearSession();
  if (window.location.pathname !== "/login") window.location.replace("/login");
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const session = getSession();
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (session) headers.set("Authorization", `Bearer ${session.accessToken}`);
  if (init.body !== undefined && !(init.body instanceof FormData))
    headers.set("Content-Type", "application/json");

  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "Could not reach the server. Check your connection.");
  }

  if (response.status === 401 && path !== "/auth/login") {
    signOut();
    throw new ApiError(401, "UNAUTHORIZED", "Your session has ended. Please log in again.");
  }

  if (response.status === 204) return undefined as T;

  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    if (isErrorBody(body))
      throw new ApiError(
        response.status,
        body.error.code,
        body.error.message,
        body.error.details,
        body.requestId,
      );
    throw new ApiError(response.status, "UNKNOWN_ERROR", "Something went wrong. Please try again.");
  }
  return body as T;
}

export function getErrorReason(error: unknown): string | undefined {
  if (!(error instanceof ApiError) || typeof error.details !== "object" || error.details === null) return undefined;
  const { reason } = error.details as { reason?: unknown };
  return typeof reason === "string" ? reason : undefined;
}

export function getFieldErrors(error: unknown): Record<string, string[] | undefined> {
  if (!(error instanceof ApiError) || typeof error.details !== "object" || error.details === null) return {};
  const { fieldErrors } = error.details as { fieldErrors?: unknown };
  return typeof fieldErrors === "object" && fieldErrors !== null ? (fieldErrors as Record<string, string[] | undefined>) : {};
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: "POST",
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
    }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};

export function getErrorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "Something went wrong. Please try again.";
}
