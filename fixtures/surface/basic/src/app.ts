import config from "../config/app.json";
import { t } from "./i18n.ts";

export function main() {
  const used = process.env.USED;
  const logo = "/used.svg";
  return `${t("greeting")} ${used} ${logo} ${config.used}`;
}
