# Security policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |

## Report a vulnerability

Please report security vulnerabilities privately. Use **Report a vulnerability** under the repository's **Security** tab to open a private advisory. Do not open a public issue for a vulnerability.

Include the affected version and platform, the steps to reproduce, and the impact you observed. A minimal project or trace that demonstrates the problem helps. Leave real credentials, private source and customer data out of the report.

You will receive an acknowledgement, and we will keep you informed while we investigate and prepare a fix. We will credit you in the release notes unless you prefer to remain anonymous.

## Scope

TraceCode runs on your computer. The workbench and Studio listen on loopback and validate request origins. Projects run in a local sandbox with networking restricted, and source is scanned before its code runs. Reports about any of these boundaries are especially welcome, including:

- a way for project code or a preview page to reach the host outside its sandbox,
- source, credentials or private values reaching an assistant or the archive when they should have been withheld,
- an edit or command running without the approval TraceCode says it requires,
- a remote page or another local process controlling the workbench, Studio or the desktop bridge.

The Codex and Claude Code clients, model providers, container engines and operating-system components have their own security processes. Report issues in those products to their maintainers.
