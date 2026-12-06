// The shell's native confirmations, as data. No Electron imports: their
// wording is tested under `node --test` (test/dialogs.test.ts), and main.ts
// shows them with dialog.showMessageBox.
//
// Test hook: LIVE_CAPTIONS_TEST_CONFIRM=accept|reject answers every one of
// them without showing it (and logs what it would have shown). It is honoured
// only together with LIVE_CAPTIONS_USER_DATA, the test-run switch, so an
// installed app on someone's machine can never be made to skip a confirmation.

export interface ConfirmSpec {
  type: "warning" | "info" | "question";
  title: string;
  message: string;
  detail?: string;
  buttons: string[];
  /** The button that goes ahead. Every other button is "no". */
  acceptIndex: number;
  cancelIndex: number;
}

export function quitWhileCapturing(capturing: boolean | null): ConfirmSpec {
  return {
    type: "warning",
    title: "Quit Live Captions?",
    message:
      capturing === true
        ? "Captions are on. Quitting stops them in the hall."
        : "Live Captions cannot tell whether captions are on. Quitting stops them in the hall if they are.",
    detail: "To hide this window and keep captions running, close the window instead.",
    buttons: ["Keep captions running", "Quit and stop captions"],
    acceptIndex: 1,
    cancelIndex: 0,
  };
}

export function stopCaptions(): ConfirmSpec {
  return {
    type: "warning",
    title: "Stop captions?",
    message: "Stop captions?",
    detail: "The hall screen stops showing captions until they are started again.",
    buttons: ["Cancel", "Stop captions"],
    acceptIndex: 1,
    cancelIndex: 0,
  };
}

/** From the tray: move back to the preferred port while captions are (or may be) on. */
export function moveBackWhileCapturing(preferred: number, actual: number, capturing: boolean | null): ConfirmSpec {
  return {
    type: "warning",
    title: `Move back to port ${preferred}?`,
    message:
      capturing === true
        ? `Captions are on. Moving from port ${actual} to ${preferred} restarts the engine and stops them.`
        : `Live Captions cannot tell whether captions are on. Moving from port ${actual} to ${preferred} restarts the engine and stops them if they are.`,
    detail: "Start captions again from the window once it is back.",
    buttons: ["Cancel", `Restart on ${preferred}`],
    acceptIndex: 1,
    cancelIndex: 0,
  };
}

export type TestAnswer = "accept" | "reject";

/** The test hook's answer, or null to show the dialog. */
export function testConfirmAnswer(env: Record<string, string | undefined>): TestAnswer | null {
  if (!env.LIVE_CAPTIONS_USER_DATA) return null;
  const v = (env.LIVE_CAPTIONS_TEST_CONFIRM ?? "").trim().toLowerCase();
  return v === "accept" || v === "reject" ? v : null;
}
