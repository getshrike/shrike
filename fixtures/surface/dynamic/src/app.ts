import config from "../config/app.json";

const env = process.env;
const key = "greeting";
const asset = "logo.svg";
const image = new URL(asset, import.meta.url);

export function main(translate: (key: string) => string) {
  return `${env.DYNAMIC} ${translate(key)} ${config[key as "enabled"]} ${image}`;
}
