const TOKEN_KEY = "ecx.accessToken";
const EXPIRES_KEY = "ecx.expiresAt";

export interface Session {
  accessToken: string;
  expiresAt: string;
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function getSession(): Session | null {
  const accessToken = read(TOKEN_KEY);
  const expiresAt = read(EXPIRES_KEY);
  if (!accessToken || !expiresAt) return null;
  if (!(new Date(expiresAt).getTime() > Date.now())) {
    clearSession();
    return null;
  }
  return { accessToken, expiresAt };
}

export function saveSession(session: Session): void {
  try {
    localStorage.setItem(TOKEN_KEY, session.accessToken);
    localStorage.setItem(EXPIRES_KEY, session.expiresAt);
  } catch {
    return;
  }
}

export function clearSession(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(EXPIRES_KEY);
  } catch {
    return;
  }
}

export function onSessionEnded(listener: () => void): () => void {
  function handleStorage(event: StorageEvent) {
    if ((event.key === TOKEN_KEY || event.key === null) && !getSession()) listener();
  }
  window.addEventListener("storage", handleStorage);
  return () => window.removeEventListener("storage", handleStorage);
}
