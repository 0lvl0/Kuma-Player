import { describe, expect, it, vi } from "vitest";
import {
  NetworkVolumeManager,
  normalizeSmbMountUrl,
  parseSystemProfilerNetworkVolumes,
  parseWindowsNetUseOutput,
} from "../../../src/main/library/networkVolumeManager";

describe("NetworkVolumeManager", () => {
  it("parses mounted SMB volumes without exposing a password", () => {
    const volumes = parseSystemProfilerNetworkVolumes(JSON.stringify({
      SPNetworkVolumeDataType: [
        {
          spnetworkvolume_fsmtnonname: "/Volumes/示例共享",
          spnetworkvolume_fstypename: "smbfs",
          spnetworkvolume_mntfromname: "//fixture-user@FILESERVER._smb._tcp.local./%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB",
        },
        {
          spnetworkvolume_fsmtnonname: "/System/Volumes/Data/home",
          spnetworkvolume_fstypename: "autofs",
          spnetworkvolume_mntfromname: "map auto_home",
        },
      ],
    }));

    expect(volumes).toEqual([{
      mountPath: "/Volumes/示例共享",
      mountUrl: "smb://fixture-user@fileserver._smb._tcp.local/%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB",
    }]);
  });

  it("captures the share and relative folder when the NAS is already mounted", async () => {
    const openMountUrl = vi.fn();
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([{
        mountPath: "/Volumes/示例共享",
        mountUrl: "smb://nas.local/示例共享",
      }]),
      openMountUrl,
      platform: "darwin",
    });

    await expect(manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: null,
    })).resolves.toEqual(expect.objectContaining({
      connected: true,
      profile: {
        mountPath: "/Volumes/示例共享",
        mountUrl: "smb://nas.local/%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB",
        relativePath: "音声漫画",
      },
    }));
    expect(openMountUrl).not.toHaveBeenCalled();
  });

  it("asks for one in-app confirmation for a legacy source without reading unrelated server history", async () => {
    const openMountUrl = vi.fn();
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" })),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      openMountUrl,
      platform: "darwin",
    });

    await expect(manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: null,
    })).resolves.toEqual(expect.objectContaining({
      connected: false,
      needsConfiguration: true,
      suggestedMountUrl: null,
    }));
    expect(openMountUrl).not.toHaveBeenCalled();
  });

  it("reconnects through macOS and follows the actual mount point when the volume name changes", async () => {
    const accessPath = vi.fn(async (targetPath: string) => {
      if (targetPath === "/Volumes/示例共享 1/音声漫画") return;
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    const listMountedVolumes = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{
        mountPath: "/Volumes/示例共享 1",
        mountUrl: "smb://nas.local/示例共享",
      }]);
    const openMountUrl = vi.fn().mockResolvedValue(undefined);
    const manager = new NetworkVolumeManager({
      accessPath,
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes,
      openMountUrl,
      platform: "darwin",
    });

    const result = await manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: {
        mountPath: "/Volumes/示例共享",
        mountUrl: "smb://nas.local/示例共享",
        relativePath: "音声漫画",
      },
    });

    expect(result).toEqual(expect.objectContaining({
      connected: true,
      resolvedRootPath: "/Volumes/示例共享 1/音声漫画",
      profile: expect.objectContaining({ mountPath: "/Volumes/示例共享 1" }),
    }));
    expect(openMountUrl).toHaveBeenCalledOnce();
  });

  it("uses an already mounted matching share at its new mount point without opening Finder again", async () => {
    const openMountUrl = vi.fn();
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn(async (targetPath: string) => {
        if (targetPath === "/Volumes/示例共享 1/音声漫画") return;
        throw new Error("missing");
      }),
      listMountedVolumes: vi.fn().mockResolvedValue([{
        mountPath: "/Volumes/示例共享 1",
        mountUrl: "smb://user@NAS.LOCAL./示例共享",
      }]),
      openMountUrl,
      platform: "darwin",
    });

    const result = await manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: {
        mountPath: "/Volumes/示例共享",
        mountUrl: "smb://user@nas.local/示例共享",
        relativePath: "音声漫画",
      },
    });

    expect(result).toEqual(expect.objectContaining({
      connected: true,
      resolvedRootPath: "/Volumes/示例共享 1/音声漫画",
    }));
    expect(openMountUrl).not.toHaveBeenCalled();
  });

  it("never trusts a different SMB share or a residual local directory for a configured NAS", async () => {
    const openMountUrl = vi.fn().mockResolvedValue(undefined);
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockResolvedValue(undefined),
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([{
        mountPath: "/Volumes/示例共享",
        mountUrl: "smb://other-nas.local/示例共享",
      }]),
      openMountUrl,
      platform: "darwin",
      pollAttempts: 1,
    });

    const result = await manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: {
        mountPath: "/Volumes/示例共享",
        mountUrl: "smb://nas.local/示例共享",
        relativePath: "音声漫画",
      },
    });

    expect(result.connected).toBe(false);
    expect(result.needsConfiguration).toBe(true);
    expect(openMountUrl).toHaveBeenCalledWith("smb://nas.local/%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB");
  });

  it("keeps the sanitized profile when a configured NAS is offline", async () => {
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockRejectedValue(new Error("missing")),
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      openMountUrl: vi.fn().mockResolvedValue(undefined),
      platform: "darwin",
      pollAttempts: 2,
    });

    const result = await manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: null,
      mountUrl: "smb://fixture-user@nas.local/示例共享",
    });

    expect(result.connected).toBe(false);
    expect(result.message).toMatch(/超时/);
    expect(result.profile).toEqual({
      mountPath: "/Volumes/示例共享",
      mountUrl: "smb://fixture-user@nas.local/%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB",
      relativePath: "音声漫画",
    });
  });

  it("deduplicates concurrent reconnect attempts for the same source", async () => {
    let releaseMount!: () => void;
    const mountStarted = new Promise<void>((resolve) => { releaseMount = resolve; });
    const openMountUrl = vi.fn(() => mountStarted);
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockRejectedValue(new Error("missing")),
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      openMountUrl,
      platform: "darwin",
      pollAttempts: 1,
    });
    const request = {
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: {
        mountPath: "/Volumes/示例共享",
        mountUrl: "smb://nas.local/示例共享",
        relativePath: "音声漫画",
      },
    };

    const first = manager.ensureAvailable(request);
    const second = manager.ensureAvailable(request);
    expect(second).toBe(first);
    releaseMount();
    await Promise.all([first, second]);
    expect(openMountUrl).toHaveBeenCalledOnce();
  });

  it("does not swallow a user-supplied corrected URL behind an older automatic attempt", async () => {
    let releaseOldMount!: () => void;
    const oldMountPending = new Promise<void>((resolve) => { releaseOldMount = resolve; });
    const openMountUrl = vi.fn((mountUrl: string) => mountUrl.includes("old-nas")
      ? oldMountPending
      : Promise.resolve());
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockRejectedValue(new Error("missing")),
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      openMountUrl,
      platform: "darwin",
      pollAttempts: 1,
    });
    const profile = {
      mountPath: "/Volumes/示例共享",
      mountUrl: "smb://old-nas.local/示例共享",
      relativePath: "音声漫画",
    };

    const automatic = manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile,
    });
    await vi.waitFor(() => expect(openMountUrl).toHaveBeenCalledTimes(1));
    const corrected = manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile,
      mountUrl: "smb://new-nas.local/示例共享",
      force: true,
    });

    await corrected;
    expect(openMountUrl).toHaveBeenCalledWith("smb://new-nas.local/%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB");
    releaseOldMount();
    await automatic;
  });

  it("rejects passwords in SMB URLs before invoking macOS", async () => {
    expect(() => normalizeSmbMountUrl("smb://user:secret@nas.local/share")).toThrow(/不要填写密码/);

    const openMountUrl = vi.fn();
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockRejectedValue(new Error("missing")),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      openMountUrl,
      platform: "darwin",
    });
    const result = await manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: null,
      mountUrl: "smb://user:secret@nas.local/示例共享",
    });

    expect(result.connected).toBe(false);
    expect(result.message).toMatch(/不要填写密码/);
    expect(openMountUrl).not.toHaveBeenCalled();
  });

  it("rejects a stored relative path that escapes the mounted share", async () => {
    const openMountUrl = vi.fn();
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      openMountUrl,
      platform: "darwin",
    });

    const result = await manager.ensureAvailable({
      rootId: 8,
      rootPath: "/Volumes/示例共享/音声漫画",
      profile: {
        mountPath: "/Volumes/示例共享",
        mountUrl: "smb://nas.local/示例共享",
        relativePath: "../别的共享",
      },
    });

    expect(result.connected).toBe(false);
    expect(result.needsConfiguration).toBe(true);
    expect(openMountUrl).not.toHaveBeenCalled();
  });

  it("parses net use mappings for Windows drive letters", () => {
    const mappings = parseWindowsNetUseOutput([
      "会记录新的网络连接。",
      "",
      "状态       本地        远程                      网络",
      "-------------------------------------------------------------------------------",
      "OK           Z:        \\\\NAS-01\\media             Microsoft Windows Network",
      "不可用       X:        \\\\NAS-01\\backup            Microsoft Windows Network",
      "",
      "命令成功完成。",
    ].join("\r\n"));

    expect(mappings.get("z:")).toBe("\\\\NAS-01\\media");
    expect(mappings.get("x:")).toBe("\\\\NAS-01\\backup");
    expect(mappings.size).toBe(2);
  });

  it("reconnects a Windows UNC root by polling without opening macOS flows", async () => {
    const openMountUrl = vi.fn();
    let accessCalls = 0;
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockImplementation(async () => {
        accessCalls += 1;
        if (accessCalls < 3) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }),
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      openMountUrl,
      platform: "win32",
      pollAttempts: 5,
    });

    const result = await manager.ensureAvailable({
      rootId: 21,
      rootPath: "\\\\NAS-01\\media\\音声",
      profile: null,
    });

    expect(result).toEqual(expect.objectContaining({
      connected: true,
      resolvedRootPath: expect.stringContaining("音声"),
    }));
    expect(openMountUrl).not.toHaveBeenCalled();
  });

  it("keeps a Windows UNC root offline with a Windows-specific hint after a failed poll", async () => {
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" })),
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      listWindowsNetworkDrives: vi.fn().mockResolvedValue(new Map()),
      now: () => 0,
      openMountUrl: vi.fn(),
      platform: "win32",
      pollAttempts: 2,
    });

    const result = await manager.ensureAvailable({
      rootId: 22,
      rootPath: "\\\\NAS-01\\media\\音声",
      profile: null,
    });

    expect(result.connected).toBe(false);
    expect(result.message).toMatch(/网络路径/);
    expect(result.message).toMatch(/凭据/);
  });

  it("uses the net use share description for an offline mapped drive", async () => {
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" })),
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      listWindowsNetworkDrives: vi.fn().mockResolvedValue(new Map([["e:", "\\\\NAS-01\\media"]])),
      now: () => 0,
      openMountUrl: vi.fn(),
      platform: "win32",
      pollAttempts: 2,
    });

    const result = await manager.ensureAvailable({
      rootId: 23,
      rootPath: "E:\\音声",
      profile: null,
    });

    expect(result.connected).toBe(false);
    expect(result.message).toContain("\\\\NAS-01\\media");
    expect(result.message).toMatch(/映射盘/);
  });

  it("treats a plain Windows local path as unavailable without a network hint", async () => {
    const manager = new NetworkVolumeManager({
      accessPath: vi.fn().mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" })),
      delay: vi.fn().mockResolvedValue(undefined),
      listMountedVolumes: vi.fn().mockResolvedValue([]),
      listWindowsNetworkDrives: vi.fn().mockResolvedValue(new Map()),
      openMountUrl: vi.fn(),
      platform: "win32",
    });

    const result = await manager.ensureAvailable({
      rootId: 24,
      rootPath: "D:\\本地音声",
      profile: null,
    });

    expect(result.connected).toBe(false);
    expect(result.needsConfiguration).toBe(false);
    expect(result.message).toMatch(/保留原有索引/);
  });
});
