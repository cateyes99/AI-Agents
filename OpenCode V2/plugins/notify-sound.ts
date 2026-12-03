
// Play a sound when a response is complete. Place it in the `plugins` folder of your OpenCode CLI configuration directory (e.g., `~/.config/opencode/plugins/notify-sound.ts` on Linux/macOS or `%USERPROFILE%\.config\opencode\plugins\notify-sound.ts` on Windows).

import { Plugin } from "@opencode/plugin";
import { spawn } from "node:child_process";

export default Plugin.define({
  id: "notify-sound",

  setup(ctx) {
    const controller = new AbortController();

    void (async () => {
      for await (const event of ctx.event.subscribe({
        signal: controller.signal,
        types: [
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
        ],
      })) {
        if (process.platform === "win32") {
          // spawn("powershell.exe", [
          //   "-NoProfile",
          //   "-Command",
          //   "[System.Media.SystemSounds]::Asterisk.Play()",
          // ], { stdio: "ignore" });

          spawn("powershell.exe", [
            "-NoProfile",
            "-Command",
            "[console]::Beep(800, 900)",
          ], { stdio: "ignore" });
        } else if (process.platform === "darwin") {
          spawn("afplay", [
            "/System/Library/Sounds/Hero.aiff",
          ], { stdio: "ignore" });
        } else {
          spawn("paplay", [
            "/usr/share/sounds/freedesktop/stereo/complete.oga",
          ], { stdio: "ignore" });
        }
      }
    })();

    return () => controller.abort();
  },
});
