// tools/media-composition/do-work/split-cells.mjs
//
// Where each cell of every split in an edit lands on the output frame, from the compositor's own layout
// (split-layout.mjs buildSplitLayout gives each cell's size; vstack, hstack and xstack lay them in order), so a
// reader of the delivered video (a check measuring each panel of a comparison) reads the cell the renderer drew,
// never a second copy of the layout rules.
//
// USAGE: node split-cells.mjs EDIT.json
// Last line: {"result": {"width", "height", "splits": [{"index", "id", "sources", "layout", "cells": [{x, y, w, h}]}]}}
// or {"error": "..."} with exit 1. A split of one source is a full-frame cell and is listed like any other.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { buildSplitLayout } from './split-layout.mjs';

/** The cells of one split segment on a width x height frame, each with its place: {x, y, w, h}. */
export function splitCells(segment, width, height) {
  const count = Array.isArray(segment.sources) ? segment.sources.length : 0;
  const layout = segment.layout ?? 'h';
  const built = buildSplitLayout({ count, layout, weights: segment.weights, width, height, fps: 30 });
  let along = 0;
  return built.cells.map((cell, i) => {
    let x = 0, y = 0;
    if (count > 1 && layout === 'v') { y = along; along += cell.h; }
    else if (count > 1 && layout === 'h') { x = along; along += cell.w; }
    else if (count > 1 && layout === 'grid') { x = (i % built.cols) * cell.w; y = Math.floor(i / built.cols) * cell.h; }
    return { x, y, w: cell.w, h: cell.h };
  });
}

/** Move the fitted cells of a split to another raster, preserving the source crop and timing. */
export function projectSplitFits(segment, original, target) {
  if (segment?.kind !== 'split' || !segment.sources?.some(source => source.fit)) return segment;
  if (original.width === target.width && original.height === target.height) return segment;

  const layout = { count: segment.sources.length, layout: segment.layout, weights: segment.weights, fps: 30 };
  // Validate saved geometry before projecting it, using the compositor's own cell and fit rules.
  const { cells: before } = buildSplitLayout({ ...layout, ...original, sources: segment.sources });
  const { cells: after } = buildSplitLayout({ ...layout, ...target });
  const sources = segment.sources.map((source, index) => {
    if (!source.fit) return source;
    const { w: oldWidth, h: oldHeight } = before[index];
    const { w: width, h: height } = after[index];
    if (width < 2 || height < 2) throw new Error('[split] a fitted preview cell must have at least two pixels on each axis');
    const { inner, sigma } = source.fit;
    const horizontal = width / oldWidth;
    const vertical = height / oldHeight;
    const x = Math.min(width - 2, Math.round(inner.x * horizontal));
    const y = Math.min(height - 2, Math.round(inner.y * vertical));
    const right = Math.min(width, Math.max(x + 2, Math.round((inner.x + inner.w) * horizontal)));
    const bottom = Math.min(height, Math.max(y + 2, Math.round((inner.y + inner.h) * vertical)));
    const blur = Number.isFinite(sigma) && sigma >= 0 ? sigma : 40;
    return {
      ...source,
      fit: {
        ...source.fit,
        cell: [width, height],
        inner: { x, y, w: right - x, h: bottom - y },
        sigma: blur * Math.min(horizontal, vertical),
      },
    };
  });
  return { ...segment, sources };
}

/** Every split segment of an edit (spine.segments, encode.width/height), in spine order, with its cells. */
export function editSplitCells(edit) {
  const width = edit?.encode?.width, height = edit?.encode?.height;
  if (!Number.isInteger(width) || !Number.isInteger(height)) throw new Error('the edit needs encode.width and encode.height');
  const segments = edit?.spine?.segments;
  if (!Array.isArray(segments)) throw new Error('the edit needs spine.segments');
  const splits = [];
  segments.forEach((segment, index) => {
    if (segment?.kind !== 'split') return;
    splits.push({ index, id: segment.id ?? null, sources: segment.sources.length, layout: segment.layout ?? 'h', cells: splitCells(segment, width, height) });
  });
  return { width, height, splits };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error('usage: node split-cells.mjs EDIT.json');
    console.log(JSON.stringify({ result: editSplitCells(JSON.parse(readFileSync(process.argv[2], 'utf8'))) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
