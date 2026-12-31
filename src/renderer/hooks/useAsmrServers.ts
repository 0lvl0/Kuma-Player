import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { channels } from "../../main/ipc/channels";
import { asmrAutoSelectSettingKey, type AsmrServerLatency } from "../../shared/asmrServers";
import { api } from "../api/client";

const preferenceKey = ["asmr-auto-select"];

export function useAsmrServers(enabled = true) {
  const queryClient = useQueryClient();
  const preference = useQuery({
    queryKey: preferenceKey, networkMode: "always",
    enabled,
    queryFn: async () => (await api.invoke(channels.settingsGet, asmrAutoSelectSettingKey)) === true,
    staleTime: 0,
    retry: false,
  });
  const updatePreference = useMutation({
    networkMode: "always",
    mutationFn: async (nextEnabled: boolean) => {
      if (!enabled) return;
      await api.invoke(channels.settingsUpdate, { key: asmrAutoSelectSettingKey, value: nextEnabled });
      // A focus refetch started before the write can still contain the old preference.
      await queryClient.cancelQueries({ queryKey: preferenceKey, exact: true });
      queryClient.setQueryData(preferenceKey, nextEnabled);
    },
  });
  const probe = useMutation({
    networkMode: "always",
    mutationFn: (force: boolean) => enabled
      ? api.invoke<AsmrServerLatency[]>(channels.kikoeruAsmrProbe, { force }) : Promise.resolve([]),
  });
  const { mutateAsync: runProbe } = probe;
  const measure = useCallback((force = true) => { void runProbe(force).catch(() => {}); }, [runProbe]);
  return {
    autoSelect: preference.data === true,
    preferencePending: preference.isPending || updatePreference.isPending,
    preferenceError: preference.isError || updatePreference.isError ? "自动选线偏好保存或读取失败，请重试。" : null,
    setAutoSelect: updatePreference.mutateAsync,
    latencies: Array.isArray(probe.data) ? probe.data : [],
    isMeasuring: probe.isPending,
    probeError: probe.isError ? "暂时无法测速，请重新测速。" : null,
    measure,
  };
}
