import { runClientCommand } from "./panel";

export function renderPanel() {
  return runClientCommand("echo panel");
}
