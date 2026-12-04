"""kept_facts.sql_ask: the local SQL reader is this computer's run-sql settings (local_reader), never a request field."""
import contextlib
import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from unittest.mock import patch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
sys.path.insert(0, os.path.join(HERE, '..', 'read-data'))
import kept_facts  # noqa: E402
from fill import Refused  # noqa: E402


@contextlib.contextmanager
def local_reader(module, reader):
    """This computer's run-sql settings naming READER as local_reader (None: no settings file), in a folder of the test's own."""
    path = os.path.join(tempfile.mkdtemp(prefix="run-sql-settings-"), "settings.json")
    if reader is not None:
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"local_reader": reader}, handle)
    with patch.object(module, "settings_path", return_value=path):
        yield


class SqlAsk(unittest.TestCase):
    def test_a_request_that_names_a_program_is_refused(self):
        with self.assertRaisesRegex(Refused, 'sql_reader is not an input'):
            kept_facts.sql_ask({'sql_reader': {'argv': ['/bin/sh', '-c', 'anything']}}, 'owner_db')

    def test_the_computers_setting_names_the_reader(self):
        with local_reader(kept_facts.sql_reader, ["local-sql", "--lines"]):
            ask = kept_facts.sql_ask({'files_stream': {'shell': 'cmd'}}, 'owner_db')
        self.assertEqual(ask, {'sql': ['local-sql', '--lines'], 'database': 'owner_db', 'direct': True, 'lines': True})

    def test_without_the_setting_the_account_command_reads(self):
        with local_reader(kept_facts.sql_reader, None):
            self.assertEqual(kept_facts.sql_ask({'files_stream': {'shell': 'cmd'}}, 'owner_db'),
                             {'sql': ['cmd', 'run-a-tool', 'tool:run-sql-in-my-database', '-'], 'database': 'owner_db'})

    def test_a_settings_file_whose_local_reader_is_not_a_list_is_refused_by_name(self):
        with local_reader(kept_facts.sql_reader, "local-sql"):
            with self.assertRaisesRegex(Refused, 'name no local_reader'):
                kept_facts.sql_ask({}, 'owner_db')


if __name__ == '__main__':
    unittest.main()
