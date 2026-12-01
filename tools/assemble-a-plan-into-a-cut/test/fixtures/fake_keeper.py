"""A stand-in for the keep command in the tests: notes the file it was handed and prints one identity line.

usage: python3 fake_keeper.py <log file> <file> <role>   (exit 7 when the log's name ends in -refuse)
"""
import hashlib
import sys

log, path, role = sys.argv[1:4]
if log.endswith('-refuse'):
    print('the store refused')
    sys.exit(7)
with open(log, 'a') as out:
    out.write(f'{role}\t{path}\n')
print('1f:' + hashlib.sha256(path.encode()).hexdigest())
