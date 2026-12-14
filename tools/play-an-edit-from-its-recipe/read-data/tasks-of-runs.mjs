import { taskPageFrom, taskPageSql } from '../../see-what-is-being-worked-on/task-page/read-data/read-task-page.mjs';

// This reader receives only the run IDs the player already associated with the requested piece and permitted client.
// Scope the owner rows before the shared task-page reader serializes them. A similar run prefix is not the same run.
export const TASKS_OF_RUNS_SQL = `with scoped_tasks as (
  select t.* from calendar_tasks t where exists (select 1 from unnest($1::text[]) r(id)
    where starts_with(t.id, 'record:calendar-task:step-wf-' || r.id || ':'))),
  scoped_changes as (select c.* from task_changes c where c.task_id in (select id from scoped_tasks)),
  scoped_shows as (select s.* from task_shows s where s.task_id in (select id from scoped_tasks)),
  scoped_facts as (select f.* from task_facts f where f.task_id in (select id from scoped_tasks))
${taskPageSql({ tasks: 'scoped_tasks', changes: 'scoped_changes', shows: 'scoped_shows', facts: 'scoped_facts' })}`;

export async function tasksOfRuns(ask, database, runIds) {
  return taskPageFrom(await ask(database, TASKS_OF_RUNS_SQL, [runIds]));
}
