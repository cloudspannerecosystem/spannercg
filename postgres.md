# Run SpannerCG on PostgreSQL (experimental)

SpannerCG can keep its shared graph, registry and job ledger in a plain **PostgreSQL 15+** server instead of Cloud Spanner: Amazon RDS or Aurora PostgreSQL, Cloud SQL, a self-hosted server, or a container. Everything else (`index`, `sync`, `serve`, `explore`, search, the graph tools) behaves the same.

This guide is for the platform team (set it up once) and for every engineer (connect once). The low-level design is in [docs/designs/postgres-backend.md](docs/designs/postgres-backend.md).

## Quick start

**Platform team, once** (as a login that may create schemas and, for `--create-roles`, roles):

```bash
export SPANNERCG_PG_PASSWORD='…'          # the password is never written to disk
spannercg setup --backend postgres \
  --pg-host mydb.abc123.us-east-1.rds.amazonaws.com --pg-database codegraph \
  --pg-user admin --pg-sslmode require --create-roles
```

This checks the server, creates the registry schema, creates the `cg_reader` and `cg_writer` roles, and saves the coordinates to your machine config. Then give people access:

```sql
GRANT cg_reader TO alice;      -- can attach, serve, search, explore
GRANT cg_writer TO ci_bot;     -- can also index, sync and push (includes cg_reader)
```

**Each engineer, once:**

```bash
export SPANNERCG_PG_PASSWORD='…'
spannercg connect --backend postgres --pg-host mydb.abc123.us-east-1.rds.amazonaws.com --pg-database codegraph --pg-user alice
```

`connect` proves the real read path (it lists the registry) and prints the one step that fixes any failure. Run `spannercg setup` with no flags to be asked instead, and pick "Use PostgreSQL".

**Index a repo** from a checkout (or CI) with a writer login: `spannercg index --no-local-state` the first time, `spannercg sync` afterwards. Readers need only the repo's committed `spannercg.json`.

## How the engine is chosen

In order:

1. `SPANNERCG_BACKEND=postgres` forces PostgreSQL; any other value forces the non-PostgreSQL path.
2. `SPANNERCG_PG_URL` or `SPANNERCG_PG_HOST` selects PostgreSQL.
3. Spanner environment variables (`SPANNERCG_SPANNER_*`) mean Spanner.
4. Otherwise the machine config written by `setup`/`connect` decides (`"engine": "postgres"`).

Writing PostgreSQL coordinates clears any Spanner settings from the machine config, and writing Spanner coordinates clears the PostgreSQL ones. The config file is mode 0600.

## Environment variables

| Variable | Meaning |
|---|---|
| `SPANNERCG_PG_URL` | `postgres://user:pass@host:port/db?sslmode=…` |
| `SPANNERCG_PG_HOST`, `_PORT`, `_DATABASE`, `_USER`, `_SSLMODE`, `_SSL_CA` | The same, one by one. `sslmode` is `disable`, `require` (default) or `verify-full` |
| `SPANNERCG_PG_PASSWORD` or `PGPASSWORD` | Password. Wins over one embedded in a URL |
| `SPANNERCG_PG_AUTH`, `SPANNERCG_PG_AWS_REGION` | `iam` for RDS/Aurora IAM authentication; the signing region |
| `SPANNERCG_PG_REGISTRY_SCHEMA` | Registry schema, default `codegraph_registry` |

Environment values override the machine config.

## Credentials

The machine config holds coordinates only: host, port, database, user, SSL mode and the registry schema. **It never holds a password.** The password comes from `SPANNERCG_PG_PASSWORD` or `PGPASSWORD` each time. A password typed into `--pg-url` is used for that one command and is neither saved nor printed. Passwords are scrubbed from errors and logs.

### IAM database authentication (RDS and Aurora)

Instead of a password, SpannerCG can sign in with a short-lived IAM token minted from your AWS credentials for every connection:

```bash
npm install -g @aws-sdk/rds-signer          # optional package, needed only for IAM
spannercg connect --backend postgres --pg-host mydb.abc123.us-east-1.rds.amazonaws.com \
  --pg-database codegraph --pg-user alice --pg-auth iam      # region is read from the host name, or pass --pg-aws-region
```

Or set `SPANNERCG_PG_AUTH=iam` (and `SPANNERCG_PG_AWS_REGION` if the host name does not carry it). Credentials come from the normal AWS chain (`AWS_PROFILE`, environment, SSO, instance role). The database user must be created `WITH LOGIN` and granted `rds_iam`, and the IAM principal needs `rds-db:connect` for it. SSL is required (`sslmode` may not be `disable`). Tokens last 15 minutes; SpannerCG refreshes them every 10, and long indexing runs and push workers keep working. Nothing about IAM is saved except `auth: iam` and the region. IAM has been tested here with a fake signer against a local server; it has not been run against a real RDS or Aurora endpoint yet.

## Roles and grants

| Role | Can |
|---|---|
| `cg_reader` | Connect, read the registry and every graph schema |
| `cg_writer` | Everything `cg_reader` can, plus create graph schemas and insert, update and delete in them |

`setup --create-roles` creates both (no login, so they are groups), grants them on the registry and every graph that exists, and makes `cg_writer` the owner of the schemas. Graphs created later by a member of `cg_writer` are granted to both roles automatically, so readers see a new repo with no further step. Give a person or service access with the `GRANT` shown above. Creating roles needs `CREATEROLE` (on RDS and Aurora, `rds_superuser`); if `setup` is run without that it says so and creates nothing.

Without roles the tool still works: one login that can create schemas can do everything, and other logins need a `GRANT` of their own.

## Cloud notes

- **RDS and Aurora:** use `--pg-sslmode require` (or `verify-full` with `--pg-ssl-ca` pointing at the AWS CA bundle). Use the cluster writer endpoint for `setup` and indexing; a reader endpoint is fine for `connect` and `serve`.
- **PgBouncer and RDS Proxy:** transaction pooling is supported (SpannerCG uses only transaction-scoped settings and locks). If the pooler only knows one user, run `setup`/`connect` through it as that user, or point role-based logins at the database directly.
- **`pg_trgm`:** substring search uses it when the extension can be created (a trusted extension on RDS, Aurora and Cloud SQL). If it cannot, search still works and a push is never blocked.

## Troubleshooting

| You see | Do |
|---|---|
| "rejected the login" | Set `SPANNERCG_PG_PASSWORD` (or `PGPASSWORD`) and re-run |
| "cannot read the registry schema" | Ask the platform team for the printed `GRANT cg_reader TO …` |
| "No registry exists" | Check `--registry-schema`, or run `spannercg setup --backend postgres` first |
| "Could not reach" | Check the network or VPN, host, port and sslmode (managed services usually need SSL) |
| "may not create roles" | Run `--create-roles` with an administrator login |

## Status and removing a repo

`spannercg status` (text, `--json`, `--repo <name>`) and the live dashboard (`status --dashboard`) work on PostgreSQL from any directory, and `spannercg drop-repo <repoId>` deletes a repo's graph schema and registry rows (it asks you to type the repo id unless you pass `--yes`).

## Not available on PostgreSQL yet

- A managed AWS deployment (Terraform), and a PgBouncer-free guarantee for IAM behind RDS Proxy (RDS Proxy has its own IAM mode; use it directly).
- Agent messages that explain missing source text still say "Spanner" in a few places.
