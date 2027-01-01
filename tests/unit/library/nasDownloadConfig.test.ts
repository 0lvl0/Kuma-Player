// @vitest-environment node
import { describe, expect, expectTypeOf, it } from "vitest";
import type { NasDownloadClient } from "../../../src/main/library/nasDownloadClient";
import { isNasDownloadConfigured, type NasDownloadNativeConfig, type NasDownloadStatus } from "../../../src/shared/nasDownload";

describe("download status contracts", () => {
  it("exposes only the values reported by the native Kikoeru check", () => {
    expectTypeOf<Extract<NasDownloadStatus, { native: true }>>().toEqualTypeOf<{
      native: true; watcherEnabled: boolean; version: "Kikoeru"; kikoeruOnline: true; message: null;
    }>();
  });

  it("keeps legacy independent status responses without a native flag", () => {
    type LegacyStatus = {
      version: string; proxyConfigured: boolean; proxyOnline: boolean; sourceOnline: boolean;
      kikoeruOnline: boolean; libraryWritable: boolean; freeBytes: number; message: string | null;
    };
    type IndependentStatus = Awaited<ReturnType<NasDownloadClient["status"]>>;
    expectTypeOf<LegacyStatus>().toExtend<IndependentStatus>();
    expectTypeOf<IndependentStatus>().toEqualTypeOf<Extract<NasDownloadStatus, { native?: false }>>();
  });
});

describe("download target selection", () => {
  const native: NasDownloadNativeConfig = {
    mode: "native", serviceUrl: "http://127.0.0.1:8888", hasToken: false,
    kikoeruRootId: 4, rootFolderName: "音声", watcherEnabled: false,
    independentServiceUrl: "", independentHasToken: false,
  };

  it("requires the URL and token for existing independent connections without a mode", () => {
    const serviceUrl = "http://127.0.0.1:8092";
    expect(isNasDownloadConfigured(null)).toBe(false);
    expect(isNasDownloadConfigured({ serviceUrl: "", hasToken: true })).toBe(false);
    expect(isNasDownloadConfigured({ serviceUrl, hasToken: false })).toBe(false);
    expect(isNasDownloadConfigured({ serviceUrl, hasToken: true })).toBe(true);
  });

  it("uses the selected Kikoeru library without a download token or a directory watcher", () => {
    expect(isNasDownloadConfigured(native)).toBe(true);
    expect(isNasDownloadConfigured({ ...native, watcherEnabled: true })).toBe(true);
  });

  it("does not activate an incomplete native target via a retained independent connection", () => {
    const retained = { ...native, independentServiceUrl: "http://127.0.0.1:8092", independentHasToken: true };
    expect(isNasDownloadConfigured({ ...retained, serviceUrl: "" })).toBe(false);
    expect(isNasDownloadConfigured({ ...retained, kikoeruRootId: 0 })).toBe(false);
    expect(isNasDownloadConfigured({ ...retained, rootFolderName: " " })).toBe(false);
  });
});
