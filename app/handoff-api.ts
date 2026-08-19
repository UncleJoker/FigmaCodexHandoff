// Centralizes browser access to the local or reverse-proxied handoff API.
export function handoffApiBase() {
  if (typeof window !== "undefined" && ["localhost", "127.0.0.1"].includes(window.location.hostname)) {
    return "http://127.0.0.1:8788";
  }
  return "";
}

export async function handoffApiRequest<T>(pathname: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${handoffApiBase()}${pathname}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `请求失败 ${response.status}`);
  return payload;
}
