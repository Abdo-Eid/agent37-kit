# Untrusted code and platform tokens

**In short.** A coding agent runs code nobody reviewed, and Agent37 puts some credentials inside every instance. With default settings, that code can't spend your money or control instances. Treat the whole instance as one trust zone: use one instance per project, and keep your keys on your server. You can also replace the platform tokens at create, and as extra hardening run the code as a second Linux user.

## What is in the instance

Untrusted code here means packages the agent installed, scripts it wrote, or a project a user uploaded. You should know what that code can reach.

Every instance's environment has variables Agent37 adds. Among them are three tokens: `AGENT37_MANAGED_TOKEN`, `AGENT37_STARTER_TOKEN` and `OPENCLAW_STARTER_TOKEN`. This is what the managed token reaches:

| Endpoint | Result |
| --- | --- |
| `/v1/instances`, `/v1/billing`, exec | 401 |
| Agent37's LLM proxy, `/models` | 200 |
| Agent37's LLM proxy, a completion | `402 instance_budget_exhausted` at the default budget |

The LLM proxy is Agent37's own route to a language model. It spends from the instance's own [budget](https://www.agent37.com/docs/agents-api/budgets.md), and that budget is $0 by default. So with default settings, code in the instance can't spend your money and can't control instances.

Raise an instance's budget only when the app being built needs that managed LLM itself. Your API key is never in the instance unless you put it there; this repo never does.

## The simplest fix: override the tokens at create

Variables you pass at create replace Agent37's own, in every process including process 1 (the first program started in the instance).

```ts
const instanceEnv = { AGENT37_MANAGED_TOKEN: 'none', AGENT37_STARTER_TOKEN: 'none', OPENCLAW_STARTER_TOKEN: 'none' };
await Agent37Instance.create({ instanceEnv });
new Agent37Sandbox({ instanceEnv });
```

Override each token: setting one leaves the others. Agent37 reserves six other names (instance env with one of those returns 400); the three tokens aren't among them.

Agent37's own services in the instance (the managed LLM, search) stop working for it. That is what you want for a builder whose model runs on your server.

## Stripping the variables is hygiene, not a wall

`stripPlatformEnv: true` on `Agent37Instance` or `Agent37Sandbox` removes `AGENT37_*` and `OPENCLAW_*` from commands and from processes started with `startProcess`, including when the boot hook starts them. That keeps them out of build logs, crash reports and the command output a model reads.

It does not stop a program that looks for them. On `agent37-base`, process 1 is `tini`, running as the same `node` user that runs your commands, and its environment is readable:

```sh
tr '\0' '\n' < /proc/1/environ | grep TOKEN   # works as the default user
```

## Agent37's model: the instance is the boundary

Agent37 treats each instance as the security boundary, and everything inside one instance as trusted together (Agent37, December 2026). Run untrusted code in an instance of its own, and keep your secrets out of it. So the first rules are about what you put in the instance, not about users inside it:

- One instance per project, never shared between your customers.
- Your API key and your model's keys stay on your server; the instance gets neither.
- [Override the platform tokens](#the-simplest-fix-override-the-tokens-at-create) and leave the budget at $0, so there is nothing in the instance worth stealing.

A second Linux user is hardening on top of that. It is for platforms that want the code they run to also be kept from their own tools inside the instance (the boot hooks, the kit's file server). It is not a boundary Agent37 supports, and a weakness in it is not a platform bug. For example, every user can read the text of a running exec, which Agent37 accepts under this model.

## Code you don't trust at all

Start with the basics: [override the tokens at create](#the-simplest-fix-override-the-tokens-at-create), and leave the instance budget at $0. Then add the layers below.

### Run the code as a second user

As hardening, run the code as a second, unprivileged user. Linux lets a process read another's environment (`/proc/<pid>/environ`) only under the same user, or with ptrace rights (the permission a debugger needs). A second user gets `Permission denied` on process 1.

Exec only offers the default user or root. So create the user in your own template (see [custom templates](custom-templates.md#the-builder-template-templatesbuilder)), exec as root, and start a clean environment:

```sh
runuser -u runner -- env -i HOME=/home/runner PATH=/usr/local/bin:/usr/bin:/bin <command>
```

The clean environment (`env -i`) matters, because `runuser` passes the root exec's whole environment on.

### Keep secrets out of exec

A second user can't read your environment, but it can read the text of any running command. Agent37 runs an exec as `sh -c` with the text split across several arguments, so Linux's 128 KB limit on one argument doesn't stop an exec. But the text is still in the process's arguments while it runs, and `/proc/<pid>/cmdline` is readable by every user.

That includes file contents written through exec: `writeFile` over exec sends base64 in the command. So never write a `.env` or a key that way while untrusted code runs.

Use the instance's `env` at create, or the kit's file server (an optional add-on), which takes its own secret over HTTPS for exactly this reason. See [files without a file API](files-without-a-file-api.md#when-files-outgrow-exec-the-kits-file-server), and [DECISIONS.md](../DECISIONS.md), "The file API".

### Limit the network

Create the instance with `network: 'deny-all'` when the work doesn't need the internet, or allow a list of domains (`PATCH` the instance's network, up to 100). Previews still work: inbound traffic through the edge (the servers between the internet and your instance) isn't affected.

### Use a full VM

The default instance type runs under gVisor, a layer that stands between programs and the host's Linux kernel. `type: 'vm'` is a full virtual machine at a higher price.

## Preview links and terminals

A signed link opens whatever runs on its port. So if your users or your agent can choose a port, allow only the ports your app serves ([link only your app's ports](preview-links.md#link-only-your-apps-ports)).

## Measured

- **Platform variables:** Agent37 adds 25 on `agent37-base`.
- **Managed token:** the results in the table under [What is in the instance](#what-is-in-the-instance).
- **Override at create (`agent37-base`):** with the three tokens set to `none`, a command and `/proc/1/environ` both showed `none`.
- **Second user:** `Permission denied` on `/proc/1/environ`.
- **`runuser` from a root exec:** 25 platform variables passed on, 0 with `env -i`.
- **Running exec is readable:** a second user found a marker in the default user's running exec, eight processes deep.
