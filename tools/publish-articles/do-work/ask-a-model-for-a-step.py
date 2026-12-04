"""tools/publish-articles/do-work/ask-a-model-for-a-step.py

PURPOSE
  Answer one workflow step that asks for a judgment or a piece of writing, by asking a model through tool:ask-a-model's job
  row (the row chooses the answerer and moves on at a refusal or a limit), so the step needs no hand. The answer is
  taken only when it is whole and shaped: the model finished by itself (finish_reason stop, a cut answer is refused by name),
  it is one JSON object, it fits the step's whole `submit` schema (required fields, and every nested shape it declares), and any field a caller names in
  `must_be_copied_from` holds only values copied from the data the model was given. Anything else exits 1 with the reason.

USE
  python3 -I ask-a-model-for-a-step.py CONFIG_JSON DO_TEXT SUBMIT_JSON DATA_JSON...
  CONFIG_JSON: { "data_names": [names of the DATA_JSON values], "vault_reader": path of the held-value reader, "runner": (optional, for tests) the command that answers instead of ask-a-model-directly.mjs, "secret": the held key's name, "ports": {door: port},
                 "job": the ask-a-model job row, "max_tokens": n (optional, over the job row's own cap), "rows_at_most": n (optional: keep the first n rows of a data list called
                 `shortlist`), "passage_chars": n (optional: cut each passage body to n characters),
                 "must_be_copied_from": [ {"field": dot path in the answer (a * stands for each list item),
                                           "from": dot path in the data of the list of allowed values} ] }
  DO_TEXT: what the step asks. SUBMIT_JSON: the step's submit schema (its `required` fields are checked). DATA_JSON...: one JSON value
  for each name in CONFIG `data_names`, in that order: what the step reads. Prints the answer's JSON object alone on success.

NON-NEGOTIABLE INVARIANTS
  1. The key is read by name from the vault reader into memory, handed to the child on descriptor 4, and never written to a file,
     an argument, the answer or an error.
  2. A cut answer, a non-JSON answer, a missing required field or a value not copied from the data is refused, never repaired.
  3. No job, door, port, secret or field is named here: the caller's step names them.
"""
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def fail(why):
    sys.stderr.write(why + "\n")
    sys.exit(1)


def key_of(config):
    held = subprocess.run(["sh", config["vault_reader"], "read", config["secret"]], capture_output=True).stdout
    if not held.strip():
        fail(f"the vault gave no value for {config['secret']}")
    return held


def trimmed(data, config):
    if isinstance(data.get("shortlist"), list) and config.get("rows_at_most"):
        data = {**data, "shortlist": data["shortlist"][: int(config["rows_at_most"])]}
    cut = config.get("passage_chars")
    if cut:
        def shorten(value):
            if isinstance(value, dict):
                return {k: (v[: int(cut)] if k == "body" and isinstance(v, str) else shorten(v)) for k, v in value.items()}
            if isinstance(value, list):
                return [shorten(v) for v in value]
            return value
        data = shorten(data)
    return data


def json_object_of(text):
    text = text.strip()
    fenced = re.match(r"^```(?:json)?\s*(.*?)\s*```$", text, re.S)
    if fenced:
        text = fenced.group(1)
    try:
        value = json.loads(text)
    except ValueError:
        start, end = text.find("{"), text.rfind("}")
        if start < 0 or end <= start:
            fail("the model's answer is not a JSON object")
        try:
            value = json.loads(text[start : end + 1])
        except ValueError:
            fail("the model's answer is not a JSON object")
    if not isinstance(value, dict):
        fail("the model's answer is not a JSON object")
    return value


def values_at(value, path):
    parts = path.split(".") if path else []
    found = [value]
    for part in parts:
        nxt = []
        for item in found:
            if part == "*" and isinstance(item, list):
                nxt.extend(item)
            elif isinstance(item, dict) and part in item:
                nxt.append(item[part])
            elif isinstance(item, list) and part.isdigit() and int(part) < len(item):
                nxt.append(item[int(part)])
        found = nxt
    return found


def main():
    config, do_text, submit_text = json.loads(sys.argv[1]), sys.argv[2], sys.argv[3]
    submit = json.loads(submit_text)
    names = config.get("data_names", [])
    if len(sys.argv) - 4 != len(names):
        fail(f"{len(names)} data values are named and {len(sys.argv) - 4} were given")
    data = trimmed(dict(zip(names, (json.loads(text) for text in sys.argv[4:]))), config)
    system = ("You answer one step of a workflow. Reply with exactly one JSON object that satisfies the schema you are given, "
              "and nothing else: no words before or after it, no code fence.")
    user = f"{do_text}\n\nWhat you read (JSON):\n{json.dumps(data, ensure_ascii=False)}\n\nThe JSON schema your answer must satisfy:\n{json.dumps(submit)}"
    request = {"job": config["job"], "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
    if config.get("max_tokens"):
        request["max_tokens"] = int(config["max_tokens"])  # the model's hidden reasoning counts against it: a small job cap cuts a hard answer
    read_end, write_end = os.pipe()
    os.write(write_end, key_of(config))
    os.close(write_end)
    if read_end != 4:
        os.dup2(read_end, 4)
        os.close(read_end)
    os.set_inheritable(4, True)
    runner = config.get("runner") or ["node", os.path.join(HERE, "ask-a-model-directly.mjs")]
    child = subprocess.run([*runner, json.dumps(request), json.dumps(config.get("ports", {}))],
                           pass_fds=(4,), capture_output=True, text=True, timeout=int(config.get("timeout_seconds", 1500)))
    try:
        answer = json.loads(child.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        fail("the model call gave no answer: " + (child.stderr or "")[:200])
    if answer.get("error") or "choices" not in answer:
        fail("the model call was refused: " + json.dumps(answer)[:300])
    choice = answer["choices"][0]
    if choice.get("finish_reason") != "stop":
        fail(f"the model's answer was cut ({choice.get('finish_reason')}, {answer.get('usage', {}).get('completion_tokens')} tokens): refused, never used")
    result = json_object_of(choice["message"]["content"])
    missing = [name for name in submit.get("required", []) if name not in result]
    if missing:
        fail("the model's answer lacks the required fields: " + ", ".join(missing))
    # The whole schema is the contract, not only its top-level required list: a nested shape the step declares (a list's items,
    # their required fields, a list's length) is held too, so a program that reads the answer next never meets another shape.
    try:
        from jsonschema import Draft7Validator
    except ImportError:
        fail("the answer's shape cannot be checked: the jsonschema module is missing")
    broken = sorted(Draft7Validator(submit).iter_errors(result), key=lambda e: [str(x) for x in e.absolute_path])
    if broken:
        fail("the model's answer does not fit the declared shape: " + "; ".join(
            "/".join(str(x) for x in e.absolute_path) + ": " + e.message[:120] for e in broken[:5]))
    for rule in config.get("must_be_copied_from", []):
        allowed = set(map(str, values_at(data, rule["from"])))
        for found in values_at(result, rule["field"]):
            if found is None:
                continue
            if str(found) not in allowed:
                fail(f"{rule['field']} holds a value not copied from the data: {str(found)[:120]}")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
