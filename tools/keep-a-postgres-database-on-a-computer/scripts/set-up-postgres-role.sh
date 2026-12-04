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
# PG_RETIRES=OLD_ROLE[,OLD_ROLE...] (commas, no space: one systemd Environment= word) retires those roles into the role that owns DATABASE (PG_ACTS_AS, else the login), so a
# renamed database keeps one role named after it. It runs after the login and the database are set up and before PG_ACTS_AS
# is checked and set. First it refuses, changing nothing, an old role that is the owning role, the login itself or a
# superuser, an owning role that does not exist, and an old role with objects or rights in a database that takes no
# connections. Then, in each other database where an old role owns something or holds a right (a stale copy), and last in
# DATABASE, one transaction each: REASSIGN OWNED (databases it owns too); every right granted to the old role on that
# database's objects (tables, columns, sequences, schemas, routines, types, the database, languages, foreign wrappers and
# servers, large objects, tablespaces) given to the owning role; the old role's default privileges and default revokes, and
# others' defaults that grant to it, carried; members of the old role made members of the owning role with the same
# options, and its own memberships given to the owning role; every login's `role` setting that names it pointed at the
# owning role; its own settings carried; row-security policies that name it rewritten; DROP OWNED; and in DATABASE, DROP
# ROLE. A failure there rolls DATABASE's transaction back and the run fails; an old role already gone is passed over, so a
# second run changes nothing (Dec 2 2026: after a pursuit's databases were renamed, each had two acts-as roles, every login
# acted as the pre-rename one, and a login unit pointed at the other lost every read).
# PG_TAKES_FROM=OLD_OWNER gives DATABASE, and everything OLD_OWNER owns in DATABASE, to the role that owns DATABASE (PG_ACTS_AS,
# else the login), in that one database only: OLD_OWNER keeps every other database it owns and everything it owns there, and keeps
# its login, rights and memberships. In one transaction in DATABASE: OLD_OWNER's default privileges there are carried to the
# taker, REASSIGN OWNED moves its objects, every other database and tablespace REASSIGN OWNED moved with them (it also moves
# shared objects) is given back to OLD_OWNER, and DATABASE is given to the taker; a failure rolls all of it back. It refuses,
# changing nothing, an OLD_OWNER that is the taker, the login itself or a superuser, and a taker that does not exist. An OLD_OWNER
# that no longer exists only gives DATABASE to the taker, so a second run changes nothing. Why (Dec 4 2026): after a merge,
# one company's databases were owned by another company's roles, so one company's rows were the other's to change; the owner
# moves to the company's own role inside its database, never by a REASSIGN that would also move the other company's databases.
# PG_MEMBER_OF=ROLE[,ROLE...] (commas, no space) makes the login a member of each ROLE that inherits it and may SET it, and sets
# nothing else, so a role whose objects move to another keeps its rights on them while its callers move (a bridge). It refuses,
# changing nothing, a ROLE that is the login itself or does not exist.
# PG_CUTS_OFF=ROLE[,ROLE...] (commas, no space) closes DATABASE to each ROLE, after PG_TAKES_FROM, so a bridge ends when its callers
# have moved. In one transaction in DATABASE: the role that owns DATABASE is taken back from each ROLE, each ROLE's rights on
# DATABASE and on the tables, columns, sequences, schemas, routines and types in it are revoked, and every setting kept in
# DATABASE for a role that could connect to it before and cannot now (a login that acted as a cut-off role there) is removed.
# It refuses, changing nothing, a ROLE that is the owning role, the login itself or a superuser, a ROLE that owns anything in
# DATABASE, and a cut that leaves a ROLE still able to connect to DATABASE by another road (naming the road is the caller's
# job). A ROLE that does not exist is passed over, so a second run changes nothing. Why (Dec 4 2026): a merged company's
# databases kept the other company's roles as members after their owner moved, so the other company could still read and write them.
# PG_TAKES_FROM and PG_CUTS_OFF wait at most 5 seconds for each lock (lock_timeout), so a long query on a live database fails the
# run, which changes nothing and can run again, instead of queueing every other session behind the change.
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
PG_RETIRES=${PG_RETIRES:-}
PG_TAKES_FROM=${PG_TAKES_FROM:-}
PG_MEMBER_OF=${PG_MEMBER_OF:-}
PG_CUTS_OFF=${PG_CUTS_OFF:-}
PG_TAKER=${PG_ACTS_AS:-$PG_ROLE}
export PG_ROLE PG_PASSWORD PG_DATABASE PG_MAKES_ROLES PG_MAKES_DATABASES PG_ACTS_AS PG_ROLE_SETTINGS PG_RETIRES PG_TAKER PG_TAKES_FROM PG_MEMBER_OF PG_CUTS_OFF
psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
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
SQL
if [ -n "$PG_RETIRES" ]; then
  psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv role PG_ROLE
\getenv taker PG_TAKER
\getenv retires PG_RETIRES
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: PG_RETIRES names %s, which %s. Nothing was changed.', old, CASE WHEN old = :'taker' THEN 'is the role that takes its place' WHEN old = :'role' THEN 'is this login itself' ELSE 'is a superuser' END)) FROM string_to_table(:'retires', ',') AS old WHERE old = :'taker' OR old = :'role' OR EXISTS (SELECT FROM pg_roles WHERE rolname = old AND rolsuper) \gexec
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: PG_RETIRES would give the place of %s to role %s, which does not exist. Nothing was changed.', :'retires', :'taker')) WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'taker') \gexec
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: role %s has objects or rights in database %s, which takes no connections, so it cannot be retired. Nothing was changed.', r.rolname, d.datname)) FROM pg_shdepend s JOIN pg_roles r ON r.oid = s.refobjid JOIN pg_database d ON d.oid = s.dbid WHERE s.refclassid = 'pg_authid'::regclass AND r.rolname IN (SELECT string_to_table(:'retires', ',')) AND NOT d.datallowconn \gexec
SQL
  others=$(psql -X -q -A -t -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv database PG_DATABASE
\getenv retires PG_RETIRES
SELECT DISTINCT d.datname FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid JOIN pg_roles r ON r.oid = s.refobjid WHERE s.refclassid = 'pg_authid'::regclass AND r.rolname IN (SELECT string_to_table(:'retires', ',')) AND d.datname <> :'database' ORDER BY 1;
SQL
)
  retire_in() {
    PG_IN=$1 PG_LAST=$2 psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv taker PG_TAKER
\getenv retires PG_RETIRES
\getenv in PG_IN
\getenv last PG_LAST
\connect :"in"
BEGIN;
CREATE TEMP TABLE retiring ON COMMIT DROP AS SELECT r.oid, r.rolname FROM string_to_table(:'retires', ',') AS old JOIN pg_roles r ON r.rolname = old;
SELECT format('REASSIGN OWNED BY %I TO %I', rolname, :'taker') FROM retiring \gexec
SELECT format('GRANT %s ON %s %s TO %I%s', a.privilege_type, CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, c.oid::regclass, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s (%I) ON TABLE %s TO %I%s', a.privilege_type, t.attname, t.attrelid::regclass, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) AS a JOIN retiring o ON o.oid = a.grantee WHERE NOT t.attisdropped \gexec
SELECT format('GRANT %s ON SCHEMA %I TO %I%s', a.privilege_type, n.nspname, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s ON ROUTINE %s TO %I%s', a.privilege_type, p.oid::regprocedure, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s ON TYPE %s TO %I%s', a.privilege_type, t.oid::regtype, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_type t CROSS JOIN LATERAL aclexplode(t.typacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s ON DATABASE %I TO %I%s', a.privilege_type, d.datname, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s ON LANGUAGE %I TO %I%s', a.privilege_type, l.lanname, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_language l CROSS JOIN LATERAL aclexplode(l.lanacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s ON FOREIGN DATA WRAPPER %I TO %I%s', a.privilege_type, w.fdwname, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_foreign_data_wrapper w CROSS JOIN LATERAL aclexplode(w.fdwacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s ON FOREIGN SERVER %I TO %I%s', a.privilege_type, s.srvname, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_foreign_server s CROSS JOIN LATERAL aclexplode(s.srvacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s ON LARGE OBJECT %s TO %I%s', a.privilege_type, m.oid, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_largeobject_metadata m CROSS JOIN LATERAL aclexplode(m.lomacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
SELECT format('GRANT %s ON TABLESPACE %I TO %I%s', a.privilege_type, s.spcname, :'taker', CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_tablespace s CROSS JOIN LATERAL aclexplode(s.spcacl) AS a JOIN retiring o ON o.oid = a.grantee \gexec
CREATE TEMP TABLE default_kinds ON COMMIT DROP AS SELECT * FROM (VALUES ('r', 'r', 'TABLES'), ('S', 's', 'SEQUENCES'), ('f', 'f', 'FUNCTIONS'), ('T', 'T', 'TYPES'), ('n', 'n', 'SCHEMAS')) AS k(objtype, acltype, words);
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT %s ON %s TO %s%s', CASE WHEN d.defaclrole IN (SELECT oid FROM retiring) THEN :'taker' ELSE (SELECT rolname FROM pg_roles WHERE oid = d.defaclrole) END, CASE WHEN d.defaclnamespace = 0 THEN '' ELSE format(' IN SCHEMA %I', (SELECT nspname FROM pg_namespace WHERE oid = d.defaclnamespace)) END, a.privilege_type, k.words, CASE WHEN a.grantee = 0 THEN 'PUBLIC' WHEN a.grantee IN (SELECT oid FROM retiring) THEN quote_ident(:'taker') ELSE quote_ident((SELECT rolname FROM pg_roles WHERE oid = a.grantee)) END, CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_default_acl d JOIN default_kinds k ON k.objtype = d.defaclobjtype CROSS JOIN LATERAL aclexplode(d.defaclacl) AS a WHERE d.defaclrole IN (SELECT oid FROM retiring) OR a.grantee IN (SELECT oid FROM retiring) \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE %s ON %s FROM %s', :'taker', b.privilege_type, k.words, CASE WHEN b.grantee = 0 THEN 'PUBLIC' WHEN b.grantee = d.defaclrole THEN quote_ident(:'taker') ELSE quote_ident((SELECT rolname FROM pg_roles WHERE oid = b.grantee)) END) FROM pg_default_acl d JOIN retiring o ON o.oid = d.defaclrole JOIN default_kinds k ON k.objtype = d.defaclobjtype CROSS JOIN LATERAL aclexplode(acldefault(k.acltype::"char", d.defaclrole)) AS b WHERE d.defaclnamespace = 0 AND NOT EXISTS (SELECT FROM aclexplode(d.defaclacl) AS a WHERE a.grantee = b.grantee AND a.privilege_type = b.privilege_type) \gexec
SELECT format('GRANT %I TO %I WITH ADMIN %s, INHERIT %s, SET %s', :'taker', m.rolname, am.admin_option::text, am.inherit_option::text, am.set_option::text) FROM pg_auth_members am JOIN retiring o ON o.oid = am.roleid JOIN pg_roles m ON m.oid = am.member WHERE m.rolname <> :'taker' AND m.oid NOT IN (SELECT oid FROM retiring) \gexec
SELECT format('GRANT %I TO %I WITH ADMIN %s, INHERIT %s, SET %s', g.rolname, :'taker', am.admin_option::text, am.inherit_option::text, am.set_option::text) FROM pg_auth_members am JOIN retiring o ON o.oid = am.member JOIN pg_roles g ON g.oid = am.roleid WHERE g.rolname <> :'taker' AND g.oid NOT IN (SELECT oid FROM retiring) \gexec
SELECT format('ALTER ROLE %s%s SET role = %L', CASE WHEN d.setrole = 0 THEN 'ALL' ELSE quote_ident(r.rolname) END, CASE WHEN d.setdatabase = 0 THEN '' ELSE format(' IN DATABASE %I', db.datname) END, :'taker') FROM pg_db_role_setting d CROSS JOIN LATERAL unnest(d.setconfig) AS s LEFT JOIN pg_roles r ON r.oid = d.setrole LEFT JOIN pg_database db ON db.oid = d.setdatabase WHERE s IN (SELECT 'role=' || rolname FROM retiring) AND d.setrole NOT IN (SELECT oid FROM retiring) \gexec
SELECT format('ALTER ROLE %I%s SET %I = %L', :'taker', CASE WHEN d.setdatabase = 0 THEN '' ELSE format(' IN DATABASE %I', db.datname) END, split_part(s, '=', 1), substr(s, strpos(s, '=') + 1)) FROM pg_db_role_setting d JOIN retiring o ON o.oid = d.setrole CROSS JOIN LATERAL unnest(d.setconfig) AS s LEFT JOIN pg_database db ON db.oid = d.setdatabase WHERE s NOT LIKE 'role=%' \gexec
SELECT format('ALTER POLICY %I ON %s TO %s', p.polname, p.polrelid::regclass, (SELECT string_agg(DISTINCT CASE WHEN x = 0 THEN 'PUBLIC' WHEN x IN (SELECT oid FROM retiring) THEN quote_ident(:'taker') ELSE quote_ident((SELECT rolname FROM pg_roles WHERE oid = x)) END, ', ') FROM unnest(p.polroles) AS x)) FROM pg_policy p WHERE p.polroles && ARRAY(SELECT oid FROM retiring) \gexec
SELECT format('DROP OWNED BY %I', rolname) FROM retiring \gexec
SELECT format('DROP ROLE %I', rolname) FROM retiring WHERE :'last' = 'yes' \gexec
COMMIT;
SQL
  }
  printf '%s\n' "$others" | while IFS= read -r other; do
    if [ -n "$other" ]; then retire_in "$other" no; fi
  done
  retire_in "$PG_DATABASE" yes
fi
if [ -n "$PG_MEMBER_OF" ]; then
  psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv role PG_ROLE
\getenv member_of PG_MEMBER_OF
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: PG_MEMBER_OF names %s, which %s. Nothing was changed.', r, CASE WHEN r = :'role' THEN 'is this login itself' ELSE 'does not exist' END)) FROM string_to_table(:'member_of', ',') AS r WHERE r = :'role' OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r) \gexec
SELECT format('GRANT %I TO %I WITH INHERIT TRUE, SET TRUE', r, :'role') FROM string_to_table(:'member_of', ',') AS r \gexec
SQL
fi
if [ -n "$PG_TAKES_FROM" ]; then
  psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv role PG_ROLE
\getenv taker PG_TAKER
\getenv old PG_TAKES_FROM
\getenv database PG_DATABASE
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: PG_TAKES_FROM names %s, which %s. Nothing was changed.', :'old', CASE WHEN :'old' = :'taker' THEN 'is the role that takes database ' || :'database' WHEN :'old' = :'role' THEN 'is this login itself' ELSE 'is a superuser' END)) WHERE :'old' = :'taker' OR :'old' = :'role' OR EXISTS (SELECT FROM pg_roles WHERE rolname = :'old' AND rolsuper) \gexec
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: PG_TAKES_FROM would give database %s to role %s, which does not exist. Nothing was changed.', :'database', :'taker')) WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'taker') \gexec
\connect :"database"
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = :'old') AS old_exists \gset
\if :old_exists
CREATE TEMP TABLE owned_elsewhere ON COMMIT DROP AS SELECT 'DATABASE' AS kind, datname AS name FROM pg_database WHERE datdba = (SELECT oid FROM pg_roles WHERE rolname = :'old') AND datname <> :'database'
  UNION ALL SELECT 'TABLESPACE', spcname FROM pg_tablespace WHERE spcowner = (SELECT oid FROM pg_roles WHERE rolname = :'old');
CREATE TEMP TABLE default_kinds ON COMMIT DROP AS SELECT * FROM (VALUES ('r', 'r', 'TABLES'), ('S', 's', 'SEQUENCES'), ('f', 'f', 'FUNCTIONS'), ('T', 'T', 'TYPES'), ('n', 'n', 'SCHEMAS')) AS k(objtype, acltype, words);
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT %s ON %s TO %s%s', :'taker', CASE WHEN d.defaclnamespace = 0 THEN '' ELSE format(' IN SCHEMA %I', (SELECT nspname FROM pg_namespace WHERE oid = d.defaclnamespace)) END, a.privilege_type, k.words, CASE WHEN a.grantee = 0 THEN 'PUBLIC' WHEN a.grantee = d.defaclrole THEN quote_ident(:'taker') ELSE quote_ident((SELECT rolname FROM pg_roles WHERE oid = a.grantee)) END, CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_default_acl d JOIN default_kinds k ON k.objtype = d.defaclobjtype CROSS JOIN LATERAL aclexplode(d.defaclacl) AS a WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = :'old') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE %s ON %s FROM %s', :'taker', b.privilege_type, k.words, CASE WHEN b.grantee = 0 THEN 'PUBLIC' WHEN b.grantee = d.defaclrole THEN quote_ident(:'taker') ELSE quote_ident((SELECT rolname FROM pg_roles WHERE oid = b.grantee)) END) FROM pg_default_acl d JOIN default_kinds k ON k.objtype = d.defaclobjtype CROSS JOIN LATERAL aclexplode(acldefault(k.acltype::"char", d.defaclrole)) AS b WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = :'old') AND d.defaclnamespace = 0 AND NOT EXISTS (SELECT FROM aclexplode(d.defaclacl) AS a WHERE a.grantee = b.grantee AND a.privilege_type = b.privilege_type) \gexec
SELECT format('REASSIGN OWNED BY %I TO %I', :'old', :'taker') \gexec
SELECT format('ALTER %s %I OWNER TO %I', kind, name, :'old') FROM owned_elsewhere \gexec
\endif
SELECT format('ALTER DATABASE %I OWNER TO %I', :'database', :'taker') \gexec
COMMIT;
SQL
fi
if [ -n "$PG_CUTS_OFF" ]; then
  psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv role PG_ROLE
\getenv taker PG_TAKER
\getenv cuts PG_CUTS_OFF
\getenv database PG_DATABASE
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: PG_CUTS_OFF names %s, which %s. Nothing was changed.', cut, CASE WHEN cut = :'taker' THEN 'is the role that owns database ' || :'database' WHEN cut = :'role' THEN 'is this login itself' ELSE 'is a superuser' END)) FROM string_to_table(:'cuts', ',') AS cut WHERE cut = :'taker' OR cut = :'role' OR EXISTS (SELECT FROM pg_roles WHERE rolname = cut AND rolsuper) \gexec
\connect :"database"
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE cut_off ON COMMIT DROP AS SELECT r.oid, r.rolname FROM string_to_table(:'cuts', ',') AS cut JOIN pg_roles r ON r.rolname = cut;
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: PG_CUTS_OFF names %s, which owns something in database %s. Give it to the database''s owner first (PG_TAKES_FROM). Nothing was changed.', o.rolname, :'database')) FROM cut_off o WHERE EXISTS (SELECT FROM pg_shdepend s WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = o.oid AND s.deptype = 'o' AND s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())) OR EXISTS (SELECT FROM pg_database WHERE datname = current_database() AND datdba = o.oid) \gexec
CREATE TEMP TABLE could_connect ON COMMIT DROP AS SELECT d.setrole AS oid FROM pg_db_role_setting d WHERE d.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) AND d.setrole <> 0 AND has_database_privilege(d.setrole, current_database(), 'CONNECT');
SELECT format('REVOKE %I FROM %I', :'taker', o.rolname) FROM cut_off o WHERE EXISTS (SELECT FROM pg_auth_members am WHERE am.member = o.oid AND am.roleid = (SELECT oid FROM pg_roles WHERE rolname = :'taker')) \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM %I', :'database', o.rolname) FROM cut_off o \gexec
SELECT format('REVOKE %s ON %s %s FROM %I', a.privilege_type, CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, c.oid::regclass, o.rolname) FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) AS a JOIN cut_off o ON o.oid = a.grantee \gexec
SELECT format('REVOKE %s (%I) ON TABLE %s FROM %I', a.privilege_type, t.attname, t.attrelid::regclass, o.rolname) FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) AS a JOIN cut_off o ON o.oid = a.grantee WHERE NOT t.attisdropped \gexec
SELECT format('REVOKE %s ON SCHEMA %I FROM %I', a.privilege_type, n.nspname, o.rolname) FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) AS a JOIN cut_off o ON o.oid = a.grantee \gexec
SELECT format('REVOKE %s ON ROUTINE %s FROM %I', a.privilege_type, p.oid::regprocedure, o.rolname) FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) AS a JOIN cut_off o ON o.oid = a.grantee \gexec
SELECT format('REVOKE %s ON TYPE %s FROM %I', a.privilege_type, t.oid::regtype, o.rolname) FROM pg_type t CROSS JOIN LATERAL aclexplode(t.typacl) AS a JOIN cut_off o ON o.oid = a.grantee \gexec
SELECT format('DO $refuse$ BEGIN RAISE EXCEPTION %L; END $refuse$', format('Refused: after PG_CUTS_OFF, role %s can still connect to database %s by another road (a membership or a right it holds elsewhere). Nothing was changed.', o.rolname, :'database')) FROM cut_off o WHERE has_database_privilege(o.oid, current_database(), 'CONNECT') \gexec
SELECT format('ALTER ROLE %I IN DATABASE %I RESET ALL', pg_get_userbyid(c.oid), :'database') FROM could_connect c WHERE NOT has_database_privilege(c.oid, current_database(), 'CONNECT') \gexec
COMMIT;
SQL
fi
exec psql -X -q -v ON_ERROR_STOP=1 -d postgres -f - <<'SQL'
\getenv role PG_ROLE
\getenv password PG_PASSWORD
\getenv database PG_DATABASE
\getenv makes_roles PG_MAKES_ROLES
\getenv makes_databases PG_MAKES_DATABASES
\getenv acts_as PG_ACTS_AS
\getenv role_settings PG_ROLE_SETTINGS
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
