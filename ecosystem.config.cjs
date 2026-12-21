// PM2 process file for the production server (Ubuntu). See
// docs/PARTIAL_COD_IMPLEMENTATION_AND_DEPLOYMENT_GUIDE.md §21.
//
//   pm2 start ecosystem.config.cjs            # first start
//   pm2 reload ecosystem.config.cjs --update-env  # after a deploy or .env change
//
// Runs the same server as `npm run start` (react-router-serve). Environment
// variables are read from .env.production in this directory (not committed).
// One instance only: the database is SQLite (prisma/dev.sqlite) and the
// Partial COD sweep throttle is per process.
const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");

const envFile = path.join(__dirname, ".env.production");
const fileEnv = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {};

module.exports = {
  apps: [
    {
      name: "shopify-partial-cod-app",
      cwd: __dirname,
      script: "node_modules/@react-router/serve/bin.js",
      args: "./build/server/index.js",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      max_memory_restart: "512M",
      kill_timeout: 10000,
      time: true,
      env: {
        PORT: "3000",
        HOST: "127.0.0.1", // only reachable through the reverse proxy
        ...fileEnv,
        NODE_ENV: "production",
      },
    },
  ],
};
