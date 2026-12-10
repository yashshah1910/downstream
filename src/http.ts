// Rate-limited JSON fetch with retry/backoff. One limiter per upstream host.
export class RateLimiter {
  private readonly intervalMs: number;
  private next = 0;
  calls = 0;
  constructor(rpm: number) {
    this.intervalMs = Math.ceil(60_000 / Math.max(1, rpm));
  }
  async take(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.intervalMs;
    this.calls++;
    if (at > now) await sleep(at - now);
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function getJson<T = unknown>(
  url: string,
  limiter: RateLimiter,
  headers: Record<string, string> = {},
  retries = 4,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    await limiter.take();
    let res: Response;
    try {
      res = await fetch(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      if (attempt++ >= retries) throw err;
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return (await res.json()) as T;
    // Never echo the URL's headers; the URL itself carries no secrets (key goes in a header).
    const body = (await res.text()).slice(0, 300);
    if ((res.status === 429 || res.status >= 500) && attempt++ < retries) {
      const retryAfter = Number(res.headers.get("retry-after")) || 0;
      await sleep(Math.max(retryAfter * 1000, 2000 * 2 ** attempt));
      continue;
    }
    throw new HttpError(res.status, `${res.status} for ${redact(url)}: ${body}`);
  }
}

export const redact = (url: string): string => url.replace(/(x_cg_[a-z]+_api_key=)[^&]+/gi, "$1***");
