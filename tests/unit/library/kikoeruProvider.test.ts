import { describe, expect, it } from "vitest";
import { isAllowedKikoeruResourceUrl, isAsmrServerUrl, normalizeAsmrServerUrl, normalizeKikoeruBaseUrl } from "../../../src/shared/kikoeruProvider";

const api = "https://api.asmr-200.com";
const cdn = "https://raw.kiko-play-niptan.one/track.mp3";

describe("Kikoeru transport", () => {
  it.each(["http://library.example.test", "library.example.test:8888", "http://nas.local:8888",
    "http://192.0.2.24", "http://[2001:db8::1]", "http://100.128.1.2", "http://172.32.0.1",
    "http://[fbff::1]", "http://[fe00::1]", "http://[fe80::1]", "http://[fd::1]", "http://fd00.example.org"])(
    "requires HTTPS outside the private IP ranges for %s", address => {
      expect(() => normalizeKikoeruBaseUrl(address)).toThrow("HTTPS");
    },
  );
  it.each([
    ["192.168.1.5:8888/works", "http://192.168.1.5:8888"],
    ["[::1]:8888", "http://[::1]:8888"],
    ["[FC00:0:0:0:0:0:0:1]:41695/k/works", "http://[fc00::1]:41695/k"],
    ["http://[fdff::2]/kikoeru", "http://[fdff::2]/kikoeru"],
    ["http://100.127.1.2/kikoeru/", "http://100.127.1.2/kikoeru"],
    ["https://library.example.test/kikoeru", "https://library.example.test/kikoeru"],
    ["http://www.asmr.one/works", api],
  ])("preserves supported routes for %s", (address, expected) => {
    expect(normalizeKikoeruBaseUrl(address)).toBe(expected);
  });
});

describe("ASMR Online resource policy", () => {
  it.each(["https://asmr.one", "http://www.asmr.one/works/", "https://asmr-300.com/", "https://www.asmr-200.com"])(
    "maps a known website root to its API: %s", (url) => expect(normalizeAsmrServerUrl(url)).toBe(api),
  );

  it("preserves an explicitly selected API mirror and leaves NAS addresses alone", () => {
    expect(normalizeAsmrServerUrl("http://api.asmr-300.com/")).toBe("https://api.asmr-300.com");
    expect(normalizeAsmrServerUrl("http://library.example.test:8080/kikoeru")).toBe("http://library.example.test:8080/kikoeru");
    expect(normalizeAsmrServerUrl("https://asmr.one.example.test")).toBe("https://asmr.one.example.test");
  });

  it.each(["https://asmr.one:8443", "https://user:password@asmr.one", "https://asmr.one/work/42", "https://api.asmr-200.com/api", "https://asmr.one?token=secret", "https://asmr.one/#work"])(
    "rejects ambiguous or credential-bearing ASMR server addresses: %s", (url) => {
      expect(() => normalizeAsmrServerUrl(url)).toThrow("根地址");
    },
  );

  it.each(["http://api.asmr-200.com", "https://api.asmr-200.com:8443", "https://api.asmr-200.com/nested", "https://api.asmr-200.com.example.test", "https://asmr.one"])(
    "does not grant ASMR provider permissions to %s", (url) => {
      expect(isAsmrServerUrl(url)).toBe(false);
      expect(isAllowedKikoeruResourceUrl(url, cdn)).toBe(false);
    },
  );

  it("allows the verified CDN and API mirrors only for an ASMR API source", () => {
    expect(isAsmrServerUrl(api)).toBe(true);
    expect(isAllowedKikoeruResourceUrl(api, cdn)).toBe(true);
    expect(isAllowedKikoeruResourceUrl(api, "https://api.asmr-300.com/api/cover/42")).toBe(true);
    expect(isAllowedKikoeruResourceUrl("http://library.example.test:8080", cdn)).toBe(false);
    expect(isAllowedKikoeruResourceUrl("http://library.example.test:8080", "http://library.example.test:8080/api/media/42")).toBe(false);
    expect(isAllowedKikoeruResourceUrl("http://192.168.0.2:8080", "http://192.168.0.2:8080/api/media/42")).toBe(true);
  });

  it.each(["http://raw.kiko-play-niptan.one/track.mp3", "https://raw.kiko-play-niptan.one:8443/track.mp3", "https://raw.kiko-play-niptan.one.example.test/track.mp3", "https://other.kiko-play-niptan.one/track.mp3", "https://user@raw.kiko-play-niptan.one/track.mp3", "file:///tmp/track.mp3", "https://api.asmr-200.com@evil.test/track.mp3"])(
    "rejects untrusted media destinations: %s", (url) => expect(isAllowedKikoeruResourceUrl(api, url)).toBe(false),
  );
});
