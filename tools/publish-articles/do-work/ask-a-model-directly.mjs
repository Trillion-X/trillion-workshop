// tools/publish-articles/do-work/ask-a-model-directly.mjs
//
// PURPOSE
//   Call tool:ask-a-model's own function (tools/models-on-this-computer) on this computer, with no engine call: the job row
//   picks the answerer, so a refusal or a limit moves the ask to the next row. The key of a keyed door arrives on file
//   descriptor 4 of this process (ask-a-model-for-a-step.py hands it there); it is never read from a file, argument or output.
//
// USE
//   node ask-a-model-directly.mjs INPUT_JSON LOCAL_PORTS_JSON
//   INPUT_JSON: the tool's input ({ job, messages, max_tokens? }). LOCAL_PORTS_JSON: { "<door name>": port } of the doors this
//   computer serves. Prints the tool's answer as one line of JSON.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Nothing here names a model, a job, a door or a port: the caller hands them in.
//   2. Nothing is read or written but the printed answer.
import { ask } from '../../models-on-this-computer/read-data/models-on-this-computer.mjs';

const [, , inputText, portsText] = process.argv;
console.log(JSON.stringify(await ask({ input: JSON.parse(inputText), local_ports: JSON.parse(portsText ?? '{}') })));
