import { exec } from "node:child_process";

export function runClientCommand(command: string) {
  return exec(command);
}
