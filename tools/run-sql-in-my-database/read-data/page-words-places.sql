-- tools/run-sql-in-my-database/read-data/page-words-places.sql
--
-- The declaration a site's database keeps of where its page words live: one row per table whose columns a page shows. Both
-- doors of tool:run-sql-in-my-database read it (read-data/page-words-door.json): a commit that changed a declared row is
-- judged against the site's grade rules before it is kept (sql_here.py), and a raw write through the engine is refused and
-- sent to tool:keep-page-words (run-sql.mjs). A database without this table, or with no rows in it, holds no page words.
--
--   table_name   a table of the public schema whose rows a page shows
--   columns      the columns of that table whose values a page shows (every one is judged)
--   site         the site whose pages show them (its row in site_page_sets names the databases of its grade rules)
--   sites_store  the database that keeps that site's site_page_sets row
--   why          why the table holds page words, in plain words
--
-- Run once in each site database (a site_page_sets row's site_database); running it again changes nothing.
CREATE TABLE IF NOT EXISTS public.page_words_places (
  table_name text PRIMARY KEY CHECK (table_name ~ '^[a-z_][a-z0-9_]*$'),
  columns text[] NOT NULL CHECK (cardinality(columns) > 0),
  site text NOT NULL,
  sites_store text NOT NULL,
  why text
);
