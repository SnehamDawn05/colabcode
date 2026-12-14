export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NODE_ENV === "production"
  ) {
    const nextPublicApiKey = ["NEXT_PUBLIC", "API_URL"].join("_");
    const nextPublicRealtimeKey = ["NEXT_PUBLIC", "REALTIME_URL"].join("_");

    const webBaseUrl = (
      process.env.RENDER_EXTERNAL_URL ||
      process.env[nextPublicApiKey] ||
      "https://colab-code-web.onrender.com"
    ).replace(/\/+$/, "");

    const realtimeBaseUrl = (
      process.env.REALTIME_URL ||
      process.env[nextPublicRealtimeKey] ||
      "https://colab-code-realtime.onrender.com"
    ).replace(/\/+$/, "");

    const pingServices = async () => {
      for (const url of [`${webBaseUrl}/api/health`, `${realtimeBaseUrl}/health`]) {
        try {
          await fetch(url, { signal: AbortSignal.timeout(15000) });
        } catch (err) {
          console.warn(`Keepalive ping failed for ${url}:`, err);
        }
      }
    };

    setInterval(pingServices, 10 * 60 * 1000).unref();
  }
}
