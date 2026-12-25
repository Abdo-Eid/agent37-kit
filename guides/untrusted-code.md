# Untrusted code and platform tokens

A coding agent runs code nobody reviewed: packages it installed, scripts it wrote, a project a user uploaded. Agent37 puts some credentials inside every instance, and you should know what that code can reach.

## What is in the instance

Every instance's environment has variables Agent37 adds (25 on `agent37-base`), among them three tokens: `AGENT37_MANAGED_TOKEN`, `AGENT37_STARTER_TOKEN` and `OPENCLAW_STARTER_TOKEN`. We measured what the managed token reaches:

| Endpoint | Result |
| --- | --- |
| `/v1/instances`, `/v1/billing`, exec | 401 |
| Agent37's LLM proxy, `/models` | 200 |
| Agent37's LLM proxy, a completion | `402 instance_budget_exhausted` at the default budget |

The proxy spends from the instance's own [budget](https://www.agent37.com/docs/agents-api/budgets.md), and that budget is $0 by default. So with default settings, code in the instance can't spend your money and can't control instances. Raise an instance's budget only when the app being built needs the managed LLM itself. Your API key is never in the instance unless you put it there; this repo never does.

## The simplest fix: override the tokens at create

Variables you pass at create replace Agent37's own, in every process including process 1. Measured on `agent37-base`: with the three tokens set to `none`, a command and `/proc/1/environ` both showed `none`.

```ts
const instanceEnv = { AGENT37_MANAGED_TOKEN: 'none', AGENT37_STARTER_TOKEN: 'none', OPENCLAW_STARTER_TOKEN: 'none' };
await Agent37Instance.create({ instanceEnv });
new Agent37Sandbox({ instanceEnv });
```

Agent37 reserves six other names (instance env with one of those returns 400); the three tokens aren't among them. Override each token: setting one leaves the others. Agent37's own services in the instance (the managed LLM, search) stop working for it, which is what you want for a builder whose model runs on your server.

## Stripping the variables is hygiene, not a wall

`stripPlatformEnv: true` on `Agent37Instance` or `Agent37Sandbox` removes `AGENT37_*` and `OPENCLAW_*` from commands and from processes started with `startProcess`, including when the boot hook starts them. That keeps them out of build logs, crash reports and the command output a model reads.

It does not stop a program that looks for them. On `agent37-base`, process 1 is `tini` running as the same `node` user that runs your commands, and its environment is readable:

```sh
tr '\0' '\n' < /proc/1/environ | grep TOKEN   # works as the default user
```

## Agent37's model: the instance is the boundary

Agent37 treats each instance as the security boundary, and everything inside one instance as trusted together (Agent37, December 2026): run untrusted code in an instance of its own and keep your secrets out of it. So the first rules are about what you put in the instance, not about users inside it:

- One instance per project, never shared between your customers.
- Your API key and your model's keys stay on your server; the instance gets neither.
- The platform tokens overridden (above) and the budget at $0, so there is nothing in the instance worth stealing.

Everything below about a second Linux user is hardening on top of that, for platforms that want the code they run to also be kept from their own tools inside the instance (the boot hooks, the kit's file server). It is not a boundary Agent37 supports, and a weakness in it is not a platform bug: for example, every user can read the text of a running exec (below), which Agent37 accepts under this model.

## Code you don't trust at all

- Override the tokens at create (above), and leave the instance budget at $0.
- As hardening, run the code as a second, unprivileged user. Linux lets a process read another's `/proc/<pid>/environ` only under the same user (or with ptrace rights): a second user gets `Permission denied` on process 1 (measured). Exec only offers the default user or root, so create the user in your own template (see [custom templates](custom-templates.md#the-builder-template-templatesbuilder)), exec as root, and start a clean environment, because `runuser` passes the root exec's whole environment on (25 platform variables measured, 0 with `env -i`):

  ```sh
  runuser -u runner -- env -i HOME=/home/runner PATH=/usr/local/bin:/usr/bin:/bin <command>
  ```
- Keep secrets out of exec. A second user can't read your environment, but it can read the text of any running command: Agent37 runs an exec as `sh -c` with the text split across several arguments (so Linux's 128 KB limit on one argument doesn't stop an exec), but the text is still in the process's arguments while it runs, and `/proc/<pid>/cmdline` is readable by every user (measured: a second user found a marker in the default user's running exec, eight processes deep). That includes file contents written through exec (`writeFile` over exec sends base64 in the command), so never write a `.env` or a key that way while untrusted code runs. Use the instance's `env` at create, or the kit's file server, which takes its own secret over HTTPS for exactly this reason ([files without a file API](files-without-a-file-api.md#when-files-outgrow-exec-the-kits-file-server), and [DECISIONS.md](../DECISIONS.md), "The file API").
- Create the instance with `network: 'deny-all'` when the work doesn't need the internet, or allow a list of domains (`PATCH` the instance's network, up to 100). Previews still work: inbound traffic through the edge isn't affected.
- The default instance type runs under gVisor; `type: 'vm'` is a full VM at a higher price.

## Preview links and terminals

A signed link opens whatever runs on its port, so if your users or your agent can choose a port, allow only the ports your app serves ([link only your app's ports](preview-links.md#link-only-your-apps-ports)).
