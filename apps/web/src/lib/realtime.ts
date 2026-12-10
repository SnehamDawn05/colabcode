let cachedRealtimeUrlPromise: Promise<string> | null = null;

function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

/**
 * Resolves the Socket.IO realtime server URL at runtime.
 * Falls back to `/api/realtime-config` when `NEXT_PUBLIC_REALTIME_URL` was not
 * baked into the client bundle at build time (e.g. Docker / Render runtime envs).
 */
export function getRealtimeUrl(): Promise<string> {
  const buildTimeUrl = process.env.NEXT_PUBLIC_REALTIME_URL;
  const isBrowserLocalhost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1");

  if (buildTimeUrl && (isBrowserLocalhost || !isLocalhostUrl(buildTimeUrl))) {
    return Promise.resolve(buildTimeUrl);
  }

  if (!cachedRealtimeUrlPromise) {
    cachedRealtimeUrlPromise = fetch("/api/realtime-config", {
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Failed to load realtime config: ${res.status}`);
        }
        const data = (await res.json()) as { realtimeUrl?: string };
        return data.realtimeUrl || buildTimeUrl || "http://localhost:3001";
      })
      .catch(() => buildTimeUrl || "http://localhost:3001");
  }

  return cachedRealtimeUrlPromise;
}
