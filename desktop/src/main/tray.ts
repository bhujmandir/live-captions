// The tray: the signal that captions are up when the window is hidden, which
// on the hall PC is most of the time.
//
// macOS gets monochrome Template images (the menu bar tints them); Windows and
// Linux get coloured ones, because a tray icon there is drawn as-is.

import { Menu, Tray, nativeImage, type NativeImage } from "electron";
import { assetPath } from "./paths";
import { trayPortLine } from "./portstatus";

export type TrayState = "capturing" | "idle" | "down";

export interface TrayActions {
  open(): void;
  copyOverlayUrl(): void;
  startCaptions(): void;
  stopCaptions(): void;
  preferences(): void;
  /** Move the engine back to the preferred port (asks first if captions are on). */
  moveBack(): void;
  checkForUpdates(): void;
  installUpdate(): void;
  quit(): void;
}

export interface TrayModel {
  state: TrayState;
  engineMessage?: string;
  updateReady?: string; // version
  /** The port the engine runs on, when it runs. */
  port?: number;
  /** The port pref (8765 unless changed): where vMix looks. */
  preferredPort?: number;
  /** Whether the preferred port could be used now (watched while running elsewhere). */
  preferredFree?: boolean | null;
}

const STATUS_LABEL: Record<TrayState, string> = {
  capturing: "Capturing",
  idle: "Idle",
  down: "Engine down",
};

function icon(state: TrayState): NativeImage {
  if (process.platform === "darwin") {
    // Electron picks up name@2x.png beside it; "Template" in the name makes it a template image.
    const img = nativeImage.createFromPath(assetPath("tray", `tray-${state}Template.png`));
    img.setTemplateImage(true);
    return img;
  }
  const size = process.platform === "win32" ? 16 : 24;
  return nativeImage.createFromPath(assetPath("tray", `tray-${state}-${size}.png`));
}

export class AppTray {
  private tray: Tray;
  private model: TrayModel = { state: "down" };

  constructor(private actions: TrayActions) {
    this.tray = new Tray(icon("down"));
    this.tray.setToolTip("Live Captions");
    // Windows/Linux convention: a click on the tray icon opens the window.
    // macOS convention: a click opens the menu (the default).
    if (process.platform !== "darwin") this.tray.on("click", () => this.actions.open());
    this.render();
  }

  update(patch: Partial<TrayModel>): void {
    const prev = this.model;
    this.model = { ...this.model, ...patch };
    if (prev.state !== this.model.state) this.tray.setImage(icon(this.model.state));
    this.render();
  }

  private render(): void {
    const m = this.model;
    const a = this.actions;
    const offPort =
      m.state !== "down" && m.port !== undefined && m.preferredPort !== undefined && m.port !== m.preferredPort;
    this.tray.setToolTip(
      `Live Captions — ${STATUS_LABEL[m.state]}${offPort ? ` — port ${m.port}, not ${m.preferredPort}` : ""}`,
    );
    const template: Electron.MenuItemConstructorOptions[] = [
      { label: STATUS_LABEL[m.state], enabled: false },
    ];
    if (offPort) {
      // Impossible to miss: vMix reads the overlay from 8765 unless changed.
      template.push({ label: `⚠ ${trayPortLine(m.preferredPort!, m.port!)}`, enabled: false });
    }
    if (m.state === "down" && m.engineMessage) {
      template.push({ label: m.engineMessage.slice(0, 70), enabled: false });
    }
    template.push(
      { type: "separator" },
      { label: "Open Live Captions", click: () => a.open() },
      { label: "Copy overlay URL", click: () => a.copyOverlayUrl() },
      { type: "separator" },
      m.state === "capturing"
        ? { label: "Stop captions…", click: () => a.stopCaptions() }
        : { label: "Start captions…", enabled: m.state === "idle", click: () => a.startCaptions() },
      { type: "separator" },
      ...(offPort
        ? [
            {
              label: m.preferredFree
                ? `Move back to port ${m.preferredPort}`
                : `Move back to port ${m.preferredPort} (still in use)`,
              enabled: m.preferredFree === true,
              click: () => a.moveBack(),
            },
          ]
        : []),
      { label: "Preferences…", click: () => a.preferences() },
      m.updateReady
        ? { label: `Restart to update to ${m.updateReady}`, enabled: m.state !== "capturing", click: () => a.installUpdate() }
        : { label: "Check for updates", click: () => a.checkForUpdates() },
      { type: "separator" },
      { label: "Quit Live Captions", click: () => a.quit() },
    );
    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  destroy(): void {
    this.tray.destroy();
  }
}
