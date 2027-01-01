import http from "node:http";

// Node fetch forces Connection: close for HEAD. On Windows loopback the
// socket can reset before fetch observes the headers. Use the keep-alive
// HTTP client and check the actual response stream as well as its headers.
export function requestHead(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number | undefined; headers: http.IncomingHttpHeaders; bytes: number }>((resolve, reject) => {
    const request = http.request(url, { method: "HEAD", headers }, response => {
      let bytes = 0;
      response.on("data", chunk => { bytes += chunk.length; });
      response.once("error", reject);
      response.once("end", () => resolve({ status: response.statusCode, headers: response.headers, bytes }));
    });
    request.once("error", reject);
    request.end();
  });
}
