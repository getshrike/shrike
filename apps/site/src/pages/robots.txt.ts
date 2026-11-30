import type { APIRoute } from "astro";
import { SITE_ORIGIN } from "../consts";

export const GET: APIRoute = ({ site }) => {
  const base = site ?? new URL(SITE_ORIGIN);
  const sitemap = new URL("/sitemap-index.xml", base).href;

  return new Response(
    ["User-agent: *", "Allow: /", "", `Sitemap: ${sitemap}`, ""].join("\n"),
    {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
      },
    },
  );
};
