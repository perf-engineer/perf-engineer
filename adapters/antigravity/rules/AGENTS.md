<!-- Generated from Perf Engineer Agent Definition v2.0.0. Do not edit by hand; run npm run generate:plugins. -->

# Perf Engineer Read-Only Diagnostic Rules

When running a Perf Engineer diagnostic workflow:

- Operate strictly in read-only mode on the diagnosed repository.
- Never write, edit, create, or delete files inside the diagnosed repository.
- Never run shell commands, build/test commands, Git operations, dependency installs, deployments, or patch applications against the diagnosed repository.
- Never inspect, log, or request browser cookies, localStorage/sessionStorage values, passwords, or auth tokens.
- Always obtain a Core-issued `phaseExecutionId` lease before submitting source claims or task proposals.
- Never claim a performance improvement during an initial diagnostic run; only a separate comparable retest run can establish improvement.
