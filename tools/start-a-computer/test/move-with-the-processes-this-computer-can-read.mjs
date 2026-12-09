// The mover's own program, run with the same arguments, over the processes this computer lets a person read completely.
//
// The mover keeps every folder a process might use unless it has a complete list (move-a-workshop-place.mjs `processesUse`): one
// live process whose arguments the kernel will not give makes the list unknown, and then no old folder goes. On Linux every
// process answers; on the Mac a third of them (Apple's own services) never do, so the tests of what a move removes, which
// start the real program, could pass on one and never on the other. Here a process the kernel will not describe is left out of
// the list, and every process the tests start (a `tail`, a `sleep`, a mover) is on it, with its files and arguments read for
// real. What the program does with an unknown list (keep everything) is proven separately, with a made-up list, in
// move-a-workshop-place.test.mjs ("processesUse ...").
import { move, processesUse, readArguments, readProcessSnapshotSync } from '../do-work/move-a-workshop-place.mjs';

const readable = () => {
  const listed = readProcessSnapshotSync();
  return { ...listed, programs: listed.programs.filter(program => program.zombie || program.exited || (program.command_complete === true && Array.isArray(program.argv))) };
};

try {
  process.stdout.write(`${JSON.stringify(move({ ...readArguments(process.argv.slice(2)), processes: () => processesUse({ snapshot: readable }) }), null, 1)}\n`);
} catch (error) {
  process.stderr.write(`move-a-workshop-place: ${error.refused ? error.message : `${error.message.split('\n')[0]} ${error.stderr || ''}`}\n`);
  if (error.a_mover_is_running) process.stdout.write(`${JSON.stringify({ refused: error.message, a_mover_is_running: error.a_mover_is_running })}\n`);
  if (error.switches_would_fall) process.stdout.write(`${JSON.stringify({ refused: error.message, switches_would_fall: error.switches_would_fall })}\n`);
  process.exit(error.exit ?? 1);
}
