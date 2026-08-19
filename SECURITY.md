# Security Policy

## Supported versions

The project is currently experimental. Security fixes are applied to the latest `main` branch.

## Reporting a vulnerability

Please do not include credentials, private Figma links, screenshots, company designs, database files or signed Bundle URLs in a public Issue.

Report vulnerabilities privately through GitHub's **Report a vulnerability** / private security advisory feature for this repository. Include:

- affected commit or version;
- reproduction steps using non-sensitive test data;
- expected and actual behavior;
- potential impact;
- suggested mitigation, if available.

## Sensitive local data

The following files and directories must never be committed:

- `config/local.json`;
- `storage/`;
- `logs/`;
- macOS Keychain exports;
- Figma PATs, passwords and browser cookies;
- Caddy CA private keys and client certificates;
- generated ZIP/TAR migration packages.

Before publishing a branch, verify the staged file list and scan for tokens or private keys.

## Deployment guidance

- Keep the Node.js services bound to `127.0.0.1`.
- Expose the site through a maintained reverse proxy with HTTPS.
- Do not expose CIDR-only mode to the public internet.
- Treat generated design Bundles as confidential company data.
- Rotate credentials immediately if they appear in chat, logs, screenshots or Git history.
