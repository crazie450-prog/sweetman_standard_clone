// PM2 process file for the production VPS. deploy.sh starts it from
// /srv/nexus/current after the symlink points at the new release.
// One instance each: the document worker runs inside the API process, and two
// API processes would both take jobs from the queue. Both bind to loopback;
// Nginx is the public entry point.
const fs = require('node:fs')

const CURRENT_DIR = '/srv/nexus/current'

function releaseSha() {
  try {
    const sha = fs.readFileSync(`${CURRENT_DIR}/.release-sha`, 'utf8').trim()
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined
  } catch {
    return undefined
  }
}
const SHA = releaseSha()

const SHARED = {
  exec_mode: 'fork',
  instances: 1,
  max_memory_restart: '1G',
  kill_timeout: 10000,
  time: true,
}

module.exports = {
  apps: [
    {
      ...SHARED,
      name: 'nexus-api',
      cwd: `${CURRENT_DIR}/backend`,
      script: 'dist/main.js',
      node_args: '--enable-source-maps --env-file=/etc/nexus/api.env',
      env: { NODE_ENV: 'production', PORT: 8000, ...(SHA && { APP_VERSION: SHA }) },
    },
    {
      ...SHARED,
      name: 'nexus-web',
      cwd: `${CURRENT_DIR}/frontend/.next/standalone`,
      script: 'server.js',
      node_args: '--env-file=/etc/nexus/web.env',
      env: { NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: 3000 },
    },
  ],
}
