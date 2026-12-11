#!/bin/sh
# Make this tool's own Python environment and fetch the model weights it runs.
#   sh set_up_the_environment.sh ENV_DIR [WEIGHTS_DIR MODEL_ID]
# ENV_DIR      a folder for the environment (a few GB; keep it on a disk that supports links, not exFAT).
# WEIGHTS_DIR  a folder for the weights (the 1.3B model is 19 GB; a big external disk is fine).
# MODEL_ID     a Hugging Face model id, default Wan-AI/Wan2.1-VACE-1.3B-diffusers.
# Needs uv (https://docs.astral.sh/uv/). Running it twice is safe: uv and hf skip what is already there.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ENV_DIR=${1:?give the environment folder}
WEIGHTS_DIR=${2:-}
MODEL_ID=${3:-Wan-AI/Wan2.1-VACE-1.3B-diffusers}
[ -x "$ENV_DIR/bin/python" ] || uv venv --python 3.11 "$ENV_DIR"
uv pip install --python "$ENV_DIR/bin/python" -r "$HERE/requirements.txt"
if [ -n "$WEIGHTS_DIR" ]; then
  mkdir -p "$WEIGHTS_DIR"
  "$ENV_DIR/bin/hf" download "$MODEL_ID" --local-dir "$WEIGHTS_DIR"
fi
"$ENV_DIR/bin/python" -c 'import torch, diffusers; print({"torch": torch.__version__, "diffusers": diffusers.__version__, "mps": torch.backends.mps.is_available()})'
