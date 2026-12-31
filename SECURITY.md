# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch and the latest published release of `@rewrite-almost-anything/raa`.

## Reporting a Vulnerability

Please do not open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/jafreck/RewriteAlmostAnything/security/advisories/new) with:

- A description of the issue and potential impact
- Steps to reproduce or a minimal proof of concept
- Affected version or commit SHA

## Security Model Notes

- Agent invocations and target verification checks run inside OS-level confinement via Cadre's `SandboxService` (unless an oracle explicitly opts into `confinement: "none"`).
- The local workbench server (`raa ui`) binds to `127.0.0.1`, validates `Host` and `Origin` headers, and requires a per-session `x-raa-token` for mutating endpoints.
- Migration runs never modify your checked-out Git branch; outputs are written to `refs/raa/<runId>/*` until explicitly exported with `raa export`.
