# Security Policy

## Reporting a vulnerability

Please open a private security advisory on the repository (or contact the maintainer) rather than filing a public issue for credential leaks, IPC auth bypass, or profile/cookie exposure.

## Handling credentials & private data

- Browser profiles contain live session cookies. They must live outside the repository in `stateDir/profiles/<channel>/chrome-profile` (default `~/.channel-loop`), with directory permissions `0700`.
- `.gitignore` excludes `profiles/`, `chrome-profile/`, `state/`, `logs/`, `media/`, `runtime/`, `locks/`, `.env*`, `*.log`, `*.png`, `*.sqlite`, cookies files and lock files. Verify with `git status` before every commit.
- The daemon IPC listens on `127.0.0.1` only and requires a random bearer token stored in `runtime/daemon.json` (mode 0600).
- Logs redact secret-looking keys and truncate message previews; set `security.redactSecrets: false` / `security.logMessageText: false` deliberately if you change defaults.
- Never share screenshots (`media/`) or `state/*.json` publicly — they may contain chat contents.
- `hc` / `command` endpoints execute local processes; treat your config file as executable code and keep it writable only by you.
