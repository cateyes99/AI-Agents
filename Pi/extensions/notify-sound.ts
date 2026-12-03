// Play a sound when a response is complete. Place it in the `extensions` folder of your Pi configuration directory (e.g., `~/.config/.pi/agent/extensions/notify-sound.ts` on Linux/macOS or `%USERPROFILE%\.config\.pi\agent\extensions\notify-sound.ts` on Windows).

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { exec } from "node:child_process";

export default function (pi: ExtensionAPI) {
  pi.on("agent_end", async () => {
    // 1. Terminal bell (works if your terminal app has audible bell enabled)
    process.stdout.write("\x07");

    // 2. OS-native sound (reliable even if terminal bell is muted)
    if (process.platform === "win32") {
      // exec('powershell -NoProfile -Command "[System.Media.SystemSounds]::Asterisk.Play()"');

      // 800 Hz tone for 900 ms (~3x standard chime length)
      exec('powershell -NoProfile -Command "[console]::beep(800, 900)"');
    } else if (process.platform === "darwin") {
      // exec("afplay /System/Library/Sounds/Glass.aiff");
      exec("afplay /System/Library/Sounds/Hero.aiff");
    } else {
      exec("paplay /usr/share/sounds/freedesktop/stereo/complete.oga || printf '\\a'");
    }
  });
}