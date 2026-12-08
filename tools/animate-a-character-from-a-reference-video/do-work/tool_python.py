#!/usr/bin/env python3
"""Run one of this tool's scripts in the tool's own Python environment (made by set_up_the_environment.sh), never the
system Python. The environment is ANIMATE_A_CHARACTER_ENV, else .local/share/tool-environments/<this tool> under the
user's home folder (the place audio-transcription's environment uses).

USAGE: python3 tool_python.py SCRIPT.py [ARGS...]     SCRIPT is a file in this do-work folder
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ENVIRONMENT = os.environ.get("ANIMATE_A_CHARACTER_ENV") or os.path.join(
    os.path.expanduser("~"), ".local", "share", "tool-environments", "animate-a-character-from-a-reference-video")


def tool_python() -> str:
    return os.path.join(ENVIRONMENT, "bin", "python")


def main(argv):
    if not argv:
        print('{"error": "name a script in do-work"}')
        return 2
    script = os.path.join(HERE, os.path.basename(argv[0]))
    python = tool_python()
    if not os.access(python, os.X_OK):
        print('{"error": "no tool environment at %s: run sh do-work/set_up_the_environment.sh %s"}'
              % (ENVIRONMENT, ENVIRONMENT))
        return 2
    os.execv(python, [python, "-I", script, *argv[1:]])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
