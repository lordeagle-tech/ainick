// PM2 config for ainick — use this instead of `pm2 start supervisor.js`
// or `pm2 start src/index.js`, so there is only one supervisor and the
// working directory is always the repo root (where sessions/ and .env live).
//
// Usage on the VPS:
//   pm2 delete ainick   # remove any old duplicate entries first
//   pm2 start ecosystem.config.cjs
//   pm2 save
//
// If the bot needs a fresh pairing under PM2, set WHATSAPP_PAIRING_NUMBER
// in .env (digits only, with country code) before restarting.
module.exports = {
  apps: [
    {
      name: 'ainick',
      script: 'supervisor.js',
      cwd: __dirname,
      env: {
        NODE_ENV: 'production',
      },
      autorestart: true,
      restart_delay: 3000,
      kill_timeout: 10000,
      max_memory_restart: '1G',
      watch: false,
    },
  ],
};
