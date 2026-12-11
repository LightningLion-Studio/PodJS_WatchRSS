import { kv } from "@podjs/framework/watch";
import { readTeenMode, SETTINGS_KEY } from "./teen-mode-policy.ts";

export function teenModeEnabled(): boolean {
  return readTeenMode(kv.get<unknown>(SETTINGS_KEY));
}
