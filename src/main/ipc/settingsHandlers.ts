import { voiceComicEnabledSettingKey } from "../../shared/voiceComics.js";
import { appearanceSettingKey, isAppearance } from "../../shared/appearance.js";
import type { AppDatabase } from "../db/database.js";
import { SettingsRepository } from "../db/repositories/settingsRepository.js";

export interface UpdateSettingPayload {
  key: string;
  value: unknown;
}

export function createSettingsHandlers(db: AppDatabase) {
  const settings = new SettingsRepository(db);

  return {
    getSetting: (key: string) => settings.get(key),
    updateSetting: (payload: UpdateSettingPayload) => {
      if (payload.key === appearanceSettingKey && !isAppearance(payload.value)) {
        throw new Error("请选择跟随系统、奶油白或深蓝灰。");
      }
      if (payload.key === voiceComicEnabledSettingKey && typeof payload.value !== "boolean") {
        throw new Error("音声漫画开关必须为布尔值。");
      }
      settings.set(payload.key, payload.value);
      return { ok: true };
    },
  };
}
