import { exec } from "node:child_process";

export function runServerCommand(command: string) {
  return exec(command);
}
