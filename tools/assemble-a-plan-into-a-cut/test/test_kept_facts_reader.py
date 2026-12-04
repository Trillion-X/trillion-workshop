"""kept_facts.sql_ask: the local SQL reader is this computer's SQL_READER_COMMAND, never a request field."""
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
sys.path.insert(0, os.path.join(HERE, '..', 'read-data'))
import kept_facts  # noqa: E402
from fill import Refused  # noqa: E402


class SqlAsk(unittest.TestCase):
    def test_a_request_that_names_a_program_is_refused(self):
        with self.assertRaisesRegex(Refused, 'sql_reader is not an input'):
            kept_facts.sql_ask({'sql_reader': {'argv': ['/bin/sh', '-c', 'anything']}}, 'owner_db')

    def test_the_computers_setting_names_the_reader(self):
        env = {'SQL_READER_COMMAND': '["local-sql", "--lines"]', 'SQL_READER_LINES': '1'}
        with mock.patch.dict(os.environ, env):
            ask = kept_facts.sql_ask({'files_stream': {'shell': 'cmd'}}, 'owner_db')
        self.assertEqual(ask, {'sql': ['local-sql', '--lines'], 'database': 'owner_db', 'direct': True, 'lines': True})

    def test_without_the_setting_the_account_command_reads(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('SQL_READER_COMMAND', None)
            self.assertEqual(kept_facts.sql_ask({'files_stream': {'shell': 'cmd'}}, 'owner_db'),
                             {'sql': ['cmd', 'run-a-tool', 'tool:run-sql-in-my-database', '-'], 'database': 'owner_db'})

    def test_a_setting_that_is_not_a_list_is_refused(self):
        with mock.patch.dict(os.environ, {'SQL_READER_COMMAND': '"local-sql"'}):
            with self.assertRaisesRegex(Refused, 'must be a JSON list'):
                kept_facts.sql_ask({}, 'owner_db')


if __name__ == '__main__':
    unittest.main()
