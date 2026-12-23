function unusedBanner() {
  return "banner";
}

const handlers = require("./handlers");
const pages = import.meta.glob("./pages/*.js");

export async function start(name) {
  const locale = await import(`./locales/${name}.js`);
  handlers.run(pages, locale);
}

start("en");
