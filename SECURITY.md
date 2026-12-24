# Security

## Reporting a vulnerability

Please don't open a public issue. Use **Security > Report a vulnerability** on the GitHub repository (private
vulnerability reporting). Say which version (`/status` or the startup log), how to reproduce it and what an
attacker gains.

Only the latest release gets fixes.

## Running it safely

knx-actions switches real devices and knows who is home.

- Set `http.token` when others share your network. Which endpoint needs what, and which may be reachable from
  the internet: [docs/operations.md, HTTP](docs/operations.md#http).
- Never expose the whole port or KNX port 3671 to the internet. Publish single paths through a reverse proxy with HTTPS.
- Keep secrets out of the config file: `${VAR}` reads them from the environment.
