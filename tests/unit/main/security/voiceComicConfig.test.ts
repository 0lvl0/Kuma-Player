// @vitest-environment node
import { describe, expect, it } from "vitest";
import { normalizeVoiceComicServiceUrl } from "../../../../src/main/security/voiceComicConfig";

describe("comic service URLs", () => {
  it.each(["http://127.0.0.1:8080", "http://localhost:8090/", "http://nas.local/comics", "http://nas:8080",
    "http://[fc00::1]:8090", "http://[fdff::1]:8090", "http://[fe80::1]:8090", "http://169.254.1.2",
    "http://[::1]:8090", "http://[fd00::1]:8090", "https://comics.example.org:8443/library/"])("preserves the selected host and prefix: %s", (url) => {
    expect(normalizeVoiceComicServiceUrl(url)).toBe(url.replace(/\/$/, ""));
  });
  it.each(["http://comics.example.org", "ftp://nas.local", "file:///tmp/comics", "https://user@example.org",
    "http://[fd::1]", "http://[fc0::1]", "http://[fe00::1]",
    "https://example.org/?q=1", "https://example.org/#hash", "https://example.org/?", "http://"])("rejects unsafe input: %s", (url) => {
    expect(() => normalizeVoiceComicServiceUrl(url)).toThrow();
  });
});
