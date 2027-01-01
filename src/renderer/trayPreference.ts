import { channels } from "../main/ipc/channels";
import { api } from "./api/client";

export const closeToTraySettingKey = "app.closeToTray";

type Result = { saved: boolean; value: boolean };
type Choice = { value: boolean };
let latest: Choice;
let saving: Promise<Result> | undefined;

// The title bar outlives Settings. A quick return to Settings must also wait
// for the previous page's final write before reading the native preference.
export function pendingTraySave() {
  return saving;
}

export function saveTrayChoice(value: boolean, confirmed: boolean) {
  latest = { value };
  return saving ??= drain(confirmed).finally(() => { saving = undefined; });
}

async function drain(confirmed: boolean): Promise<Result> {
  for (;;) {
    const choice = latest;
    try {
      await api.invoke(channels.settingsUpdate, { key: closeToTraySettingKey, value: choice.value });
      confirmed = choice.value;
      if (confirmed === latest.value) return { saved: true, value: confirmed };
    } catch {
      if (choice === latest) return { saved: false, value: confirmed };
    }
  }
}

export async function canCloseAfterTraySave() {
  const intent = latest;
  const result = await saving;
  return intent === latest && result?.saved === true;
}
