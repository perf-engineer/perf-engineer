# Security Policy

## Security & Read-Only Boundaries

Perf Engineer is designed around strict read-only diagnostic boundaries:

- **No source modification during diagnosis**: MCP tools (`perf_*`) expose strictly read-only capabilities (`readOnlyHint: true`, `destructiveHint: false`) and never modify the diagnosed repository or run shell/Git/build/deploy commands against it.
- **Repository containment**: Source anchor reads (`perf_read_anchor`) and Claim Gate checks validate canonical `realpath` containment inside the user-approved repository root and reject symlink escapes.
- **Credential & session isolation**: Authenticated diagnostics open a Core-managed visible browser window with an isolated `0o700` profile directory for manual user login. Perf Engineer never reads or logs host model credentials, cookies, `localStorage`/`sessionStorage`, passwords, or auth tokens, and redacts sensitive URL query parameters and HTTP headers before storage or reporting.
- **Artifact isolation**: Published artifacts (`report.md`, `perf-tasks.md`, `evidence/`, `manifest.json`) are never written inside the diagnosed repository.

## Reporting a Vulnerability

If you discover a security vulnerability (such as repository boundary bypass, credential leakage, command injection, or read-only guard bypass), please **do not** open a public GitHub issue.

Instead, report it privately via GitHub Security Advisories on the repository, or contact the maintainers directly with:
- A clear description of the issue and affected files/packages
- Steps to reproduce or a minimal proof of concept
- Any suggested mitigation

We will acknowledge receipt promptly and coordinate a fix before public disclosure.
