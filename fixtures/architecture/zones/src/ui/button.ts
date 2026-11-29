import { query } from "../data/db";

export function renderButton() {
  return query("select 1");
}
