# Read a site's deploy on a rented computer

`tool:read-a-sites-deploy-on-a-rented-computer` reads one site on a rented computer that deploys the site itself when its branch is pushed: a pipeline on the computer builds the pushed commit into the site's container. Before a push it reads whether anyone is in the middle of something that changes data. After the push it waits until the computer has deployed exactly that commit, once, and the site has come back saying what it should, with every page answering. It only reads.

Why: on Nov 29 2026 each push of the Ethos site's deploy branch was read by hand twice. Before the push, the site's and the front door's logs were read for requests in flight. After it, the reads were the deploy log, the checked-out commit, the line saying the site held its values, the site's timer and the pages. A second deploy for one push (a Resync on top of the push) was found only by counting deploy logs. This tool is those reads, so a workflow runs them.

## What it reads

| Part | How |
|------|-----|
| Requests that change something | The site's container log (`docker logs --since <window_minutes>m`), each JSON line with a `method`, and the front door's access log, each line that names one of the site's names. A request changes something when its method is not one of settings.json `quiet_methods` (GET, HEAD, OPTIONS) and its route is not one of the site's `quiet_routes` (a page-view beacon). A line that holds one of the site's `left_out` words (the person's own check walks, `utm_content=check`) is left out. |
| Deployed commit | `git -C <app_folder> log -1 --format=%H`. |
| Deploy logs | The newest 8 `*.log` names in `deploy_logs`, and the last 3 lines of the newest. A finished deploy ends with settings.json `deploy.done_says` ("Pipeline deployment completed"). Elestio names each log for the UTC time it began (`2026-11-29-17.00.29.912.log`). |
| Site | `docker inspect` of the site's container: when it started, and its state. |
| Log checks (after) | For each `{say}`, a line of the container's log says it. For each `{where, say}`, the newest line holding `where` also says `say`, such as a timer line whose `"failed":[]` stays empty. |
| Pages (after) | `curl -H 'Host: <first name>' http://<page_address><page>` from the computer itself, each status. |

`mode: "before"` (the default) answers `in_flight`, `changing_requests` and `front_door_changing` (each a count and the last 12, as method, route and status), `deployed_commit`, `deploy_logs` and `site`.

`mode: "after"` takes the pushed `commit` and `deploy_logs_before` (the `deploy_logs` of the before read). It reads every 10 s for up to `wait_seconds` (600) until there are no findings, then answers `deployed`, `new_deploy_logs`, `deploy_log_end`, `deployed_commit`, `site`, `log_checks`, `pages`, `waited_seconds`, `reads` and `findings`:
- `deploy-not-finished`: no new deploy log ends with done_says;
- `more-than-one-deploy`: one push, two deploys;
- `commit-not-deployed`;
- `site-not-restarted`: the container did not start after the new deploy began;
- `log-check-not-holding`;
- `page-not-200`.

## Keys, network and what leaves it

The administrator key is the held value `server-administration-ssh-key`, mounted as a 0600 file at the path the row's last argument names. It reaches only the hosts its vault entry names. The host key is pinned from the input (`host_key`), never learned on first use. SSH goes through the run's own proxy with `tools/administer-a-rented-host`, packed beside this tool at `/opt/administer-a-rented-host`.

Every site value the remote script names is checked against a strict shape first (container names, absolute folders without `..`, lowercase names, paths, one-line log words), then single-quoted. Request lines come back as method, route and status only, so no address and no email address leaves the program.

## Source and checks

`do-work/read-a-sites-deploy.mjs` uses Node's own `child_process` and the system `ssh`, with no package. `test/read-a-sites-deploy.test.mjs` answers each script with a made-up computer (192.0.2.x) and site (example.com). Its cases:
- a quiet site, where quiet routes, quiet methods and check walks are left out;
- a booking in flight, handed back with no address;
- a deploy that comes in on the second read;
- two deploys, a failing timer and a 502 page;
- a deploy that never comes;
- refused shapes, modes, commits and waits.

The read script was also run on one real computer on Nov 29 2026. Run `node --test tools/read-a-sites-deploy-on-a-rented-computer/test/read-a-sites-deploy.test.mjs`.
