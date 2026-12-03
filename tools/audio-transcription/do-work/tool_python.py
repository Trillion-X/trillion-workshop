"""The Python that runs this tool's hearing road: its own environment, made from hearing/requirements.txt, never the system Python.

  tool_python()   the environment's python when this computer has it, else the interpreter running the caller (whose engines
                  are then whatever it has: whisper_here picks the first that imports)
"""
import os
import sys

ENVIRONMENT = os.path.join(os.path.expanduser('~'), '.local', 'share', 'tool-environments', 'audio-transcription')


def tool_python() -> str:
    python = os.path.join(ENVIRONMENT, 'bin', 'python')
    return python if os.access(python, os.X_OK) else sys.executable


def road_model(name) -> str:
    """The hearing road's model for a caller's model name: auto and Parakeet by their own names; any other name (a Whisper
    repository such as mlx-community/whisper-large-v3-turbo, which the road does not carry) is auto, the road's own choice."""
    return name if name in ('auto', 'parakeet', 'parakeet-v2', 'parakeet-v3') else 'auto'
