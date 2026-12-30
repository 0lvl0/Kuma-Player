/** Tracks injected headers across redirects without ever exposing tokens in URLs. */
export class KikoeruRequestHeaders {
  private readonly managed = new Set<number>();
  private readonly crossOriginRedirects = new Set<number>();

  constructor(private readonly tokenForRequest: (url: string) => string | undefined) {}

  authorize(id: number, url: string, trusted: boolean, original: Record<string, string>): Record<string, string> {
    const headers = { ...original };
    if (this.managed.has(id)) {
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === "authorization") delete headers[name];
      }
    }
    if (!trusted || this.crossOriginRedirects.has(id)) return headers;
    const token = this.tokenForRequest(url);
    if (token) {
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === "authorization") delete headers[name];
      }
      headers.Authorization = `Bearer ${token}`;
      this.managed.add(id);
    }
    return headers;
  }

  redirect(id: number, from: string, to: string): void {
    if (this.managed.has(id) && new URL(from).origin !== new URL(to).origin) {
      this.crossOriginRedirects.add(id);
    }
  }

  complete(id: number): void {
    this.managed.delete(id);
    this.crossOriginRedirects.delete(id);
  }
}
