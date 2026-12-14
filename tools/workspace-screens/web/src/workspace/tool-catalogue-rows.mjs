// Only the current account's catalogue can offer a screen. A past description
// cannot distinguish an unchanged offer from a withdrawn one.
import { toolSurfaces } from '../work-workshop.mjs';

export function catalogueRows(tools, offered = []) {
  return toolSurfaces(tools.map(tool => ({ ...tool, tool_id: tool.id })), offered);
}
