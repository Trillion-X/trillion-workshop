# Makes the database role a held connection string names and the database it owns, so a run of it twice changes nothing.
# It runs as the database server's own account, over the server's unix socket (peer authentication), and reads the
# connection string, postgresql://ROLE:PASSWORD@HOST/DATABASE, from the sealed credential $SECRET_NAME. The values reach psql
# through its environment and its standard input, never its arguments.
#
# The role owns DATABASE, and no other role (PUBLIC) may connect to it, so the store, not a query rule, keeps one person's rows
# from another's. PG_MAKES_ROLES=yes also lets the role make and drop roles of its own (CREATEROLE), as the role recipes of
# tools/run-sql-in-my-database do for a share or a minted login, and makes it the admin (not a member) of every other login
# its database admits, so a login made before it could make roles is the owner's to drop too; any other value takes CREATEROLE
# away. PG_MAKES_DATABASES=yes lets the role make databases (CREATEDB): the login of whoever runs this computer, which makes
# each new pursuit's database and its owner role as SQL, so no database, role or pursuit is named in the computer's row; any
# other value takes CREATEDB away. PG_ACTS_AS=ROLE makes the login one that acts as ROLE (an AI's own login to its person's database): a member of ROLE that
# inherits its rights, whose sessions in DATABASE start as ROLE, so what it makes is ROLE's; DATABASE is then ROLE's, never the
# login's. The run refuses (exit 3, in plain words, naming the role, the database and one table) before it grants ROLE or sets `role`, when ROLE
# cannot SELECT a table of the database's public schema or use that schema, so a database renamed or moved to another owner cannot leave a login acting as a role
# that reads nothing, and refuses at once, changing nothing, when ROLE is the login itself (a role cannot be its own member); the login's earlier setting stays as it was. PG_ROLE_SETTINGS is the settings that role keeps for every session it opens (ALTER ROLE ... SET, never the whole
# server), written from the computer's row, so a rebuilt role has them too: NAME=VALUE pairs separated by commas, with no space (one systemd
# Environment= word), as idle_in_transaction_session_timeout=300s,lock_timeout=60s: a transaction left open five minutes is ended and a lock
# wait ends after one minute, for that role alone. Each named setting is set again at every run; a setting not named is left as it is.
# Empty or absent: none.
set -eu
url=$(cat "$CREDENTIALS_DIRECTORY/$SECRET_NAME")
rest=${url#*://}
login=${rest%%@*}
PG_ROLE=${login%%:*}
PG_PASSWORD=${login#*:}
database=${rest#*@}
database=${database#*/}
PG_DATABASE=${database%%\?*}
[ -n "$PG_ROLE" ] && [ -n "$PG_PASSWORD" ] && [ -n "$PG_DATABASE" ] || { echo "The held connection string is not postgresql://ROLE:PASSWORD@HOST/DATABASE." >&2; exit 2; }
PG_MAKES_ROLES=${PG_MAKES_ROLES:-no}
PG_MAKES_DATABASES=${PG_MAKES_DATABASES:-no}
PG_ACTS_AS=${PG_ACTS_AS:-}
PG_ROLE_SETTINGS=${PG_ROLE_SETTINGS:-}
export PG_ROLE PG_PASSWORD PG_DATABASE PG_MAKES_ROLES PG_MAKES_DATABASES PG_ACTS_AS PG_ROLE_SETTINGS
exec psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv role PG_ROLE
\getenv password PG_PASSWORD
\getenv database PG_DATABASE
\getenv makes_roles PG_MAKES_ROLES
\getenv makes_databases PG_MAKES_DATABASES
\getenv acts_as PG_ACTS_AS
\getenv role_settings PG_ROLE_SETTINGS
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: login role %s is named as the role it would act as. A role cannot be a member of itself, so its PG_ACTS_AS must be empty or another role. Nothing was changed.', :'role')) WHERE :'acts_as' = :'role' \gexec
SELECT format('CREATE ROLE %I LOGIN', :'role') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role') \gexec
SELECT format('ALTER ROLE %I PASSWORD %L', :'role', :'password') \gexec
SELECT format('ALTER ROLE %I %s', :'role', CASE WHEN :'makes_roles' = 'yes' THEN 'CREATEROLE' ELSE 'NOCREATEROLE' END) \gexec
SELECT format('ALTER ROLE %I %s', :'role', CASE WHEN :'makes_databases' = 'yes' THEN 'CREATEDB' ELSE 'NOCREATEDB' END) \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'database', COALESCE(NULLIF(:'acts_as', ''), :'role')) WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'database') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'database') \gexec
SELECT format('GRANT %I TO %I WITH ADMIN TRUE, INHERIT FALSE, SET FALSE', r.rolname, :'role') FROM pg_roles r WHERE :'makes_roles' = 'yes' AND NOT r.rolsuper AND r.rolname <> :'role' AND NOT pg_has_role(r.oid, :'role', 'MEMBER') AND has_database_privilege(r.oid, :'database', 'CONNECT') \gexec
SELECT :'acts_as' <> '' AND EXISTS (SELECT FROM pg_roles WHERE rolname = :'acts_as') AS check_acts_as \gset
\if :check_acts_as
\connect :"database"
SELECT COALESCE((SELECT format('%I.%I', n.nspname, c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT has_table_privilege(:'acts_as', c.oid, 'SELECT') ORDER BY c.relname LIMIT 1), '') AS unreadable_table, NOT has_schema_privilege(:'acts_as', 'public', 'USAGE') AS no_schema_usage \gset
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: login role %s would act as role %s in database %s, but %s cannot %s. Its rights were not changed. Give %s the rights the database''s tables need, or name the role that owns the database.', :'role', :'acts_as', :'database', :'acts_as', CASE WHEN :'unreadable_table' <> '' THEN 'read ' || :'unreadable_table' ELSE 'use the public schema' END, :'acts_as')) WHERE :'unreadable_table' <> '' OR :'no_schema_usage' \gexec
\connect postgres
\endif
SELECT format('GRANT %I TO %I WITH INHERIT TRUE, SET TRUE', :'acts_as', :'role') WHERE :'acts_as' <> '' \gexec
SELECT format('ALTER ROLE %I IN DATABASE %I SET role = %L', :'role', :'database', :'acts_as') WHERE :'acts_as' <> '' \gexec
SELECT format('ALTER ROLE %I SET %I = %L', :'role', s.key, s.value) FROM string_to_table(NULLIF(:'role_settings', ''), ',') AS pair, LATERAL (SELECT split_part(pair, '=', 1) AS key, substr(pair, strpos(pair, '=') + 1) AS value) AS s \gexec
SQL
