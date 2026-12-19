# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

- Use **"Report a vulnerability"** on the repository's Security tab:
  https://github.com/teknikii/teknik-ai/security
  The report is visible only to the maintainers.

Include what you found, where (file, endpoint or app), how to reproduce it, and what an attacker could
do with it. If you have a fix in mind, describe it in the report rather than opening a public pull request.

We aim to acknowledge reports within a few days, keep you updated while we work on a fix, and credit you
in the release notes unless you prefer otherwise.

## Scope

Everything in this repository: Teknik Core, the app, the browser extension, the desktop and Android apps,
Teknik Code and Teknik Code CLI, Teknik Core on the computer (teknik-engine, formerly teknik-node) and the installers, plus the official sites teknik.sh and chat.teknik.sh.
Self-hosted instances are run by their owners; report problems in the software here, and problems with
someone's own server to that server's owner.

## Supported versions

Fixes go into the latest release. Self-hosters should stay on the newest version
(`install/self-host.sh` upgrades in place).

The threat model and security design live in `docs/security.md`.
