import { describe, expect, it } from "vitest";
import {
  channels,
  isIpcEventChannel,
  isIpcInvokeChannel,
} from "../../../src/main/ipc/channels";

describe("IPC channel allowlists", () => {
  it("allows renderer requests only on declared invoke channels", () => {
    expect(isIpcInvokeChannel(channels.kikoeruListWorks)).toBe(true);
    expect(isIpcInvokeChannel(channels.kikoeruAccounts)).toBe(true);
    expect(channels.kikoeruRemoveConnection).toBe("kikoeru:removeConnection");
    expect(isIpcInvokeChannel(channels.kikoeruRemoveConnection)).toBe(true);
    expect(isIpcInvokeChannel("kikoeru:prepareDelete")).toBe(true);
    expect(isIpcInvokeChannel("kikoeru:deleteWork")).toBe(true);
    expect(isIpcInvokeChannel("kikoeru:deleteFiles")).toBe(false);
    for (const channel of [channels.voiceComicLocalRoots, channels.voiceComicLocalList, channels.voiceComicLocalRescan,
      channels.voiceComicLocalRemove, channels.voiceComicLocalEnrich]) {
      expect(isIpcInvokeChannel(channel)).toBe(true);
    }
    expect(isIpcInvokeChannel(channels.nasDownloadConfig)).toBe(true);
    expect(channels.nasDownloadNativeTargets).toBe("nasDownload:nativeTargets");
    expect(isIpcInvokeChannel(channels.nasDownloadNativeTargets)).toBe(true);
    expect(isIpcInvokeChannel(channels.nasDownloadConfigure)).toBe(true);
    expect(isIpcInvokeChannel(channels.nasDownloadStatus)).toBe(true);
    expect(isIpcInvokeChannel(channels.nasDownloadJobs)).toBe(true);
    expect(isIpcInvokeChannel(channels.nasDownloadEnqueue)).toBe(true);
    expect(isIpcInvokeChannel(channels.nasDownloadRetry)).toBe(true);
    expect(isIpcInvokeChannel(channels.nasDownloadPause)).toBe(true);
    expect(isIpcInvokeChannel(channels.playbackRememberWork)).toBe(true);
    expect(isIpcInvokeChannel(channels.subtitleParse)).toBe(true);
    expect(isIpcInvokeChannel(channels.collectionRename)).toBe(true);
    expect(isIpcInvokeChannel(channels.collectionDelete)).toBe(true);
    expect(isIpcEventChannel(channels.libraryMetadataUpdated)).toBe(true);
    for (const retired of ["library:getWork", "library:syncAllMetadata", "library:syncRemote", "library:syncKikoeru",
      "kikoeru:probe", "media:fileUrl", "subtitle:export"]) {
      expect(isIpcInvokeChannel(retired)).toBe(false);
    }
    expect(isIpcInvokeChannel(channels.libraryReconnectRoot)).toBe(true);
    expect(isIpcInvokeChannel(channels.libraryClearPendingMetadataWorks)).toBe(true);
    expect(isIpcInvokeChannel(channels.subtitleOverlayLayout)).toBe(false);
    expect(isIpcInvokeChannel(channels.libraryScanProgress)).toBe(false);
    expect(isIpcInvokeChannel("shell:exec")).toBe(false);
  });

  it("allows subscriptions only on declared main-to-renderer events", () => {
    expect(isIpcEventChannel(channels.libraryScanProgress)).toBe(true);
    expect(isIpcEventChannel(channels.subtitleOverlayUpdate)).toBe(true);
    expect(isIpcEventChannel(channels.subtitleOverlayLayout)).toBe(false);
    expect(isIpcEventChannel(channels.kikoeruConnect)).toBe(false);
    expect(isIpcEventChannel(channels.kikoeruPrepareDelete)).toBe(false);
    expect(isIpcEventChannel(channels.kikoeruDeleteWork)).toBe(false);
    expect(isIpcEventChannel(channels.voiceComicLocalRemove)).toBe(false);
    expect(isIpcEventChannel(channels.nasDownloadNativeTargets)).toBe(false);
    expect(isIpcEventChannel(channels.libraryReconnectRoot)).toBe(false);
    expect(isIpcEventChannel("arbitrary:event")).toBe(false);
  });
});
