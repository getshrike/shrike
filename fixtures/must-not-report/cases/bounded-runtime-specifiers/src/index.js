const path = require("path");

const messages = require(`./messages/${process.env.LANG}.json`);
const job = require(path.join(__dirname, "jobs", process.argv[2]));
const worker = require(path.join(__dirname, "worker.js"));

module.exports = { messages, job, worker };
