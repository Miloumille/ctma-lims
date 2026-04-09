# Deployment

This repository now includes a deployment path that matches the current `gbl-server` setup:

- `nginx` stays on the host
- `cloudflared` keeps serving `lims.gbl-blife.com`
- the LIMS app runs as a private Node service on `127.0.0.1:4101`
- SQLite data and backups live in persistent directories under `/home/ctma/apps/ctma-lims/shared/`

## Files to use

- [`scripts/bootstrap-remote.sh`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/scripts/bootstrap-remote.sh)
- [`deploy/post-receive`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/deploy/post-receive)
- [`scripts/deploy-remote.sh`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/scripts/deploy-remote.sh)
- [`scripts/install-node-runtime-remote.sh`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/scripts/install-node-runtime-remote.sh)
- [`scripts/manage-node-service.sh`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/scripts/manage-node-service.sh)
- [`deploy/runtime/ctma-lims.env.example`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/deploy/runtime/ctma-lims.env.example)
- [`deploy/nginx/lims.gbl-blife.com.conf`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/deploy/nginx/lims.gbl-blife.com.conf)

## Security defaults

- the app binds to `127.0.0.1` only
- there is no automatic `admin/admin` bootstrap in production unless explicitly configured
- demo data seeding is disabled in production
- `nginx` adds basic security headers
- only `nginx` is public; the Node process is not

## First setup

Run once from this repo:

```bash
./scripts/bootstrap-remote.sh
git push production master
```

That bootstrap does all of this:

- creates the remote bare Git repo at `/home/ctma/repos/ctma-lims.git`
- creates the deploy root at `/home/ctma/apps/ctma-lims`
- installs the `post-receive` hook
- creates `/home/ctma/apps/ctma-lims/shared/config/ctma-lims.env` if missing
- generates a strong initial admin password and stores it on the server in:
  - `/home/ctma/apps/ctma-lims/shared/secrets/bootstrap_admin_password`

## Runtime layout on the server

```text
/home/ctma/repos/ctma-lims.git
/home/ctma/apps/ctma-lims/
  current/
  releases/
  shared/
    backups/
    config/
      ctma-lims.env
      deploy.env
    data/
      lims.db
    home/
    logs/
      ctma-lims.log
    npm-cache/
    run/
      ctma-lims.pid
    runtime/
      node -> node-v22.22.0-linux-x64
    secrets/
      bootstrap_admin_password
```

## Service control on the server

Check status:

```bash
ssh gbl-server '/home/ctma/apps/ctma-lims/current/scripts/status-remote.sh /home/ctma/apps/ctma-lims'
```

Restart:

```bash
ssh gbl-server '/home/ctma/apps/ctma-lims/current/scripts/manage-node-service.sh restart ctma-lims /home/ctma/apps/ctma-lims/shared/config/ctma-lims.env /home/ctma/apps/ctma-lims'
```

Logs:

```bash
ssh gbl-server 'tail -n 100 /home/ctma/apps/ctma-lims/shared/logs/ctma-lims.log'
```

## Required server-side nginx mapping

The `lims.gbl-blife.com` vhost must proxy to:

```text
http://127.0.0.1:4101
```

Reference config:

- [`deploy/nginx/lims.gbl-blife.com.conf`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/deploy/nginx/lims.gbl-blife.com.conf)

## After first deploy

Get the bootstrap admin password:

```bash
ssh gbl-server 'cat /home/ctma/apps/ctma-lims/shared/secrets/bootstrap_admin_password'
```

Login:

```text
https://lims.gbl-blife.com/login.html
```

Username:

```text
admin
```

Then change the password immediately from the UI.

## Mail

Mail is intentionally left disabled until a real SMTP password is placed in:

```text
/home/ctma/apps/ctma-lims/shared/config/ctma-lims.env
```

Without that password, the app still works, but email-driven features such as password reset will be skipped.

## Updating

Normal update flow:

```bash
git push production master
```

The bare repo hook will:

- create a new release directory
- install the Node runtime if needed
- run `npm ci --omit=dev`
- restart the service
- keep only the five most recent releases

## Docker note

[`docker-compose.prod.yml`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/docker-compose.prod.yml) is still available for environments that already use Docker.

It is not used on `gbl-server`, because Docker is not installed there.
