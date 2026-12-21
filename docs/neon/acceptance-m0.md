# Milestone 0 acceptance — neon VM, simulated mode

Date: 2026-12-20. Runner built on the VM from neon-agents `350e0022fd58997782a00c76c8d537daf91f5d5c`; deployment
from gallium-homelab `feat/neon-gallium-vm` (PR #58). Status: **accepted in simulated and hybrid modes** (hybrid on
2026-12-21, real Codex 0.179.0 on ChatGPT Pro).

## Host

| Item | Observed |
|---|---|
| VM | Proxmox VMID 109 `neon`, 192.168.1.69, Debian 13 (kernel 6.12.122+deb13-cloud-amd64), 2 vCPU, 4 GiB, 30 GiB |
| Image | Debian 13 genericcloud build 20261217-2695 (SHA-512 pinned), imported from `local:import` |
| Host key | ED25519 `SHA256:zQ7xw3C3+c8iXkx5iWDa8hf8lBPtoiMQtSQVFeE2W6s`, same from thallium and gallium; thallium sees the VM NIC MAC `bc:24:11:99:69:87` |
| Worker image | `localhost/neon-worker:350e0022fd58-scripted`, `sha256:6c06c20957dc32c9150ed674a324ecf91181dd992188176d7463210aba87bafb`, 1.17 GB |
| Podman | rootless, cgroup v2, netavark |
| Disk / memory after build | 3.1 GiB used of 30; 3.5 GiB available |

## Network zone

Proxmox firewall on the VM NIC, plus nftables in the VM for the Kuma push port. TCP connect from Node, 4 s timeout.

| Target | `neon-control` | `neon-worker` | worker container (slirp4netns) |
|---|---|---|---|
| 192.168.1.32:8006 (Proxmox) | blocked | blocked | blocked |
| 192.168.1.66:8123 (Home Assistant) | blocked | blocked | blocked |
| 192.168.1.62:8007 (PBS) | blocked | blocked | blocked |
| 192.168.1.65:3001 (Kuma push) | open | blocked | blocked |
| 192.168.1.53:53 (AdGuard) | open | open | open |
| api.github.com, registry.npmjs.org, api.openai.com :443 | open | open | open |
| smtp.gmail.com:587 | open | open | open |
| IPv6 egress (from the VM) | blocked | | |

The worker cannot read `/etc/msmtprc`, `/etc/neon/config.json`, `/var/lib/neon/control` or `/var/lib/neon/sim`.
Verification containers run with `--network none` (`runner/src/worker/runner.ts`).

## Scenarios on the VM (simulated GitHub, scripted agent, real Podman)

| Scenario | Run | Path | Result |
|---|---|---|---|
| Question across a controller stop (issue 2) | `101af5d8-b6c0-43a6-9956-b4b2757e458a` | run_accepted → needs_input → `Q1` posted → controller stopped, answer posted, restarted → answer_accepted → candidate → verified → pr_reconciled | PR 3 on `neon/issue-2`, head `0853efe30cabbdcd2fcee7d0f428a13abd252eb7` = verified SHA; one file (`docs/neon-poc/status.md`, `Status: Ready`); `main` unchanged at seed `9937bb01` |
| Red check (issue 4) | `8279fae7-98fa-4c5c-8199-cb2d43b18059` | candidate → checks_failed → correction → candidate → checks_failed → run_blocked | no push, no branch, no PR; blocked comment with the reason |

Simulated GitHub counters at the end: 4 comment posts, 1 PR, 1 push, 1 label.

## Hybrid mode (simulated GitHub, real Codex)

Login: browser callback through `ssh -L 1455:127.0.0.1:1455` (`docs/neon.md` in gallium-homelab). The device-code
login needs the ChatGPT setting "Enable device code login for Codex" (Security), left off. `codex login status`:
logged in using ChatGPT; `auth.json` owned by `neon-worker`, mode 0600.

| Case | Run | Result |
|---|---|---|
| Clear task (issue 5: set the status to Available) | `92f2e8fe-1572-461c-8588-90dea2563cea` | candidate in one turn → verified → PR 6, head `9b4656b402c8d72d3837cc8b57e557a4033c681c`; diff limited to `Status: Available` |
| Open task (issue 7: "no longer pending") | `432cebfa-2d4a-4d09-a010-2392b4cd7157` | Codex asked `Q1` (Ready or Available, as the seed instructions require) → controller stopped, `/neon answer Q1 Ready`, restarted → candidate → verified → PR 8, head `5283bdd8c91528738b25e5cb2a2cfd1f20cdd6b5`; diff limited to `Status: Ready` |
| Two concurrent sessions on one `auth.json` | — | two `codex exec` turns in parallel, both answered (about 2,300 tokens each); Codex locks its store (`auth.json.lock`). A concurrent token refresh was not forced |

The runner's sandbox preflight (`command/exec /bin/true` under `workspace-write`) passed and the App Server confirmed
`workspaceWrite`: Codex's native sandbox starts inside the rootless container. The POC does not record the model or
token usage of a run (model routing and usage come with M1/M2). Codex keeps its session transcripts under
`/var/lib/neon/codex/sessions`, inside the provider session store. A first `/neon start` posted on issue 7 while it
was outside the POC allowlist was ignored, and stayed ignored once the allowlist grew (posted before activation).

## Evidence kinds

- On the VM: everything above (journal of `neon-controller.service` and `neon-worker.service`, `neon sim show`, the
  simulated remote's refs).
- In the local suite (`npm test`, `neon sim run`): the nine scenarios of `runner/test/scenarios/`, including lost
  acknowledgements, unauthorized author and outside paths, and the orchestration spike (`orchestration-spike.md`).

## Issues found on the VM and fixed

- The controller workspace (`workspacePath`) was created by neither the role nor the runner: the first run blocked
  with "Could not materialize the approved project contract and base checkout". The role now creates it.
- `podman image exists` inherited the Ansible user's working directory, unreadable by the worker user.
- `nftables.service` is absent in check mode on a fresh VM.
- The IPv6 sysctl alone left IPv6 on `eth0`: systemd-networkd re-enables it on the links it manages. A netplan
  override (`link-local: []`, `accept-ra: false`) removes every IPv6 address from `eth0`.
- Rootless Podman keeps one pause process per user, in the mount namespace of the first podman call. Started at boot
  by `neon-worker.service` with `PrivateTmp=yes`, it kept a deleted `/tmp` after the next service restart, and every
  container network (slirp4netns, pasta) then failed under AppArmor ("Failed name lookup - deleted entry"). The worker
  unit no longer uses `PrivateTmp`. `ProtectSystem=strict` froze a read-only `/tmp` the same way and broke conmon's
  console socket (`podman run -t`): the worker unit has no mount sandboxing any more. Interactive and networked
  containers checked after a worker restart and after a VM reboot (2026-12-21).

## Pending

- Claude as fallback provider (bonus, after M3).
- A forced concurrent token refresh (to watch when parallel slots arrive, M2).

Done after this note's first version (2026-12-20): guest agent enabled (VM reboot, `qm agent 109 ping` OK, runner back
up on its own), no IPv6 address left on `eth0`, AdGuard rewrites `neon-vm.lan` / `neon-vm.flefevre.fr` → .69, PBS job
`pbs-daily-lxc-sys` includes 109 (first backup at the next 02:30 run).
