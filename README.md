---
description: "Gate the Web GUI behind self-service registration and login, backed by a built-in local account store, with automatic first-run deployment and a fallback that serves the app when the administrator login cannot work."
kind: "package-bundle"
---

# @deepseek-ai/dsh-login

English | [中文](README.zh.md)

## Summary

Put a register/login gate in front of the Web GUI. Requests and WebSocket upgrades are admitted first: loopback, an allowlisted IPv4 address, then a valid session; a successful login also mints the GUI's browser-session cookie. The account store is a SQLite file created on first use, or a configured MySQL table. A missing config file is not an error: the first run deploys the store, and the first registration becomes the administrator (recorded in `adminUsers`) and enters the hub directly. When the administrator login cannot work, the gate disables itself instead. Experimental.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Dev Note](#dev-note)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

```sh
pnpm dsh plugin --profile web add @deepseek-ai/dsh-login
pnpm dsh web --no-open
```

Open the printed URL. On a fresh deployment the register page says the local account store was just created and asks for the administrator account; register a name and password (8-128 characters) and the first account becomes the administrator and signs into the hub immediately. Later accounts wait for that administrator's approval when `requireApproval` is on.

<a id="configuration"></a>
### Configuration

`$DSH_HOME/dsh-login.json` (0600) holds the deployment's settings. The first run writes:

```json
{
  "db": { "table": "dsh_login" },
  "allowCidrs": ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"],
  "rejectProxyHeaders": true,
  "sessionTtlSec": 604800,
  "register": "open",
  "requireApproval": true,
  "adminUsers": [],
  "instances": { "root": "/srv/dsh-users", "portBase": 3100, "checkout": "/deepseek-harness", "isolation": "uid" }
}
```

| Field | Meaning |
| --- | --- |
| `db` | The account store. No MySQL fields → the SQLite file in the Harness home; `db.host` + `db.user` + `db.database` → that MySQL table (needs the optional `mysql2` package); `db.driver` pins either backend, `db.file` names an absolute SQLite path. A half-configured MySQL block fails loud. |
| `adminUsers` | Administrator names. An account with one of these names signs in to the hub itself; anybody else is handed off to a personal instance. The first registration writes its name here. |
| `allowCidrs` | IPv4 networks allowed to reach the gate; loopback is always admitted. |
| `rejectProxyHeaders` | Refuse requests that carry forwarding-proxy headers, so no proxy can spoof a source address. |
| `register` | `open` or `disabled`. With administrators missing, registration still opens so the deployment can be set up. |
| `disableFallback` | `true` keeps the gate even when the administrator login cannot work. |

An administrator adds more administrators by editing `adminUsers` and registering the name. The first registration of an empty store always becomes the administrator and records its name in `adminUsers`, so later sign-ins take the hub path. A store that already holds accounts but no configured administrator adopts its earliest approved account at startup, which recovers a deployment that registered before the name was recorded.

<a id="what-you-get"></a>
### What you get

- `/dsh-login/login`, `/dsh-login/register`, `/dsh-login/logout`, `/dsh-login/account`, `/dsh-login/users`, `/dsh-login/users/models`, `/dsh-login/enter`, `/dsh-login/state` and `/dsh-login/health` on the hub, plus `/dsh-login/models` and `/dsh-login/account` on each regular user's instance. A regular user's page request continues through `/dsh-login/enter`, which ensures the instance and mints a fresh handoff instead of redirecting to a bare instance port.
- A right-Sidebar user-management console for administrators: approve pending registrations, reject or remove accounts, allow or deny each account's self-service model configuration, and manage a user's models directly. Removing an account also revokes its gate sessions and deletes its personal instance.
- A gated「我的模型」page on each regular user's instance. The native Settings → Models section is disabled there, so model changes follow the administrator's per-user switch; without approval the page and its write routes answer 403 (fail-closed), and an administrator can still manage that user's models from the console.
- A per-user `dsh web` instance for each regular user, provisioned on their first sign-in.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

[`cordis.patch.yml`](cordis.patch.yml) inserts one row over `webServer` and `credentials`. [`src/index.ts`](src/index.ts) installs the gate by wrapping the HTTP server the web bundle serves (`request` and `upgrade`), registers the gate's own prefix route, and mints the GUI's signed browser-session cookie with the credential the client connection uses. [`src/store.ts`](src/store.ts) is the built-in account store, [`src/store-mysql.ts`](src/store-mysql.ts) the shared table, and [`src/bootstrap.ts`](src/bootstrap.ts) answers what the administrator login looks like right now.

The gate starts in one of two modes. With an administrator account present it serves normally. Otherwise it checks once at startup and on every login attempt: an unreachable store, or a failed password for a configured administrator, switches the gate off for the whole server until the next successful administrator sign-in. `disableFallback` turns that switch off.

Per-user instances live under `instances.root`, each owned by its own Linux account derived from the user name; the instance's `dsh-login.json` is instance mode (no store, no session file) and accepts only handoff tokens minted with the shared browser-session secret. See [`src/instances.ts`](src/instances.ts).

-----


<a id="dev-note"></a>
### Dev Note

`src/index.ts` wraps the HTTP server the Web bundle serves (`request` and `upgrade`), so the gate reaches the app only through the listener the web server already bound; removing the fiber restores the original listeners. `src/config.ts` owns the deployment file and its defaults, `src/bootstrap.ts` the first-run and health decisions, `src/store.ts` and `src/store-mysql.ts` the two account stores. The per-user instance profile installs this package under its local bundle name `dsh-login` (`src/instances.ts`), the same name a profile uses.

<a id="model-experience"></a>
## Model Experience

### Login gate

#### What the model sees

No model-facing contribution: the gate admits or refuses an HTTP request before the application sees it, and it registers no tool, prompt section, or session event. The login, register, and account pages under `/dsh-login` are served to a human browser only, and a per-user instance's own gate runs as an ordinary plugin tree in that instance's process.

#### Token effect

No model-input tokens from the gate itself. A per-user handoff to a personal instance starts that instance's own sessions, whose context belongs to the composed preset.

#### KV Cache effect

None: admission changes no message. A new instance holds its own cache, and a hub restart leaves every existing session's cached prefix untouched.

## Known Limitations and Deferred Work

- The per-user instance isolation (`instances.isolation: "uid"`) needs the hub to run as root and an instances root that the tenant accounts can traverse; `instances.isolation: "none"` keeps the legacy single-identity instances and is for development only.
- Per-user instances are POSIX-only while `instances.isolation` is `"uid"`: the isolation it relies on is a Linux or macOS account and process model, and the hub must run as root. On Windows, or for a single-identity development deployment, set `instances.isolation: "none"`; every user instance then runs under the hub's own OS account, so the users are separated by process and `DSH_HOME` only, not by an OS identity. The uid refusal happens before any profile install, so the sign-in reports it instead of waiting for provisioning.
- Provisioning installs the tenant profile with the `pnpm` found on PATH; on Windows that shim is run through `cmd.exe`, and a source-plane instance launches through tsx's file URL.
- Provisioning starts a tenant's `pnpm install` on first sign-in; that first sign-in waits for it.
- A user's personal instance inherits only the shared browser-session secret, no provider credentials; each user configures their own model access.
- The per-user model switch gates this plugin's model pages and their write routes, and the native Settings → Models section is disabled in regular-user instances. It is a policy switch, not a hard sandbox: an instance owner can still reach their own instance's settings/credentials API.
- A personal instance binds the hub's own listen address and the handoff redirect names it, so the two always agree. Point the hub at loopback (`webserver.host: 127.0.0.1`) to keep user sessions on this machine, or at one concrete LAN address to serve them to the network; an instance cannot be reached at an address the hub does not bind.
- The fallback keeps a broken gate from locking a deployment out, so a store that stays unreachable leaves the app open to the allowlisted network until it is fixed.
- The fallback removes this gate, not the GUI's own browser-session check: a deployment reached over the network keeps answering 401 to a browser that never held a launch-token cookie, so reopen the URL `dsh web` prints.
