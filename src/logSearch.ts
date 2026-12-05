import type { Block } from "./ansi";

/** Keep DOM offsets valid even for letters whose lowercase form is longer. */
export function searchable(text: string) {
  const lower = text.toLowerCase();
  return lower.length === text.length ? lower : text.replace(/\p{Lu}/gu, (letter) => {
    const folded = letter.toLowerCase();
    return folded.length === letter.length ? folded : letter;
  });
}

/** Each match belongs to the block where it ends. Only a matched prefix length
 * crosses a block boundary, so unchanged blocks can reuse their results. */
export function logMatcher(query: string) {
  const fallback = new Uint32Array(query.length);
  for (let i = 1, prefix = 0; i < query.length; i++) {
    while (prefix && query[i] !== query[prefix]) prefix = fallback[prefix - 1];
    if (query[i] === query[prefix]) prefix++;
    fallback[i] = prefix;
  }
  return (block: Block, prefix: number) => {
    const hits: number[] = [];
    if (!query) return { hits, prefix: 0 };
    const text = searchable(block.runs.map((run) => run.text).join(""));
    for (let i = 0; i < text.length; i++) {
      while (prefix && text[i] !== query[prefix]) prefix = fallback[prefix - 1];
      if (text[i] === query[prefix]) prefix++;
      if (prefix === query.length) {
        hits.push(block.at + i + 1 - prefix);
        prefix = 0; // Find successive, non-overlapping matches.
      }
    }
    return { hits, prefix };
  };
}

/** Start at the block containing the first hit. A single tree walker then
 * resolves ordered offsets through coloured spans and sibling blocks alike. */
export function rangesFor(root: Element, blocks: Block[], hits: number[], length: number): StaticRange[] {
  if (!hits.length) return [];
  const first = blocks.findIndex((block) => block.at + block.chars > hits[0]);
  if (first < 0 || !root.children[first]) return [];
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  nodes.currentNode = root.children[first];
  let node = nodes.nextNode() as Text | null;
  let nodeAt = blocks[first].at;
  const ranges: StaticRange[] = [];
  for (const hit of hits) {
    while (node && nodeAt + node.length <= hit) {
      nodeAt += node.length;
      node = nodes.nextNode() as Text | null;
    }
    if (!node) break;
    const startContainer = node;
    const startOffset = hit - nodeAt;
    const end = hit + length;
    while (node && nodeAt + node.length < end) {
      nodeAt += node.length;
      node = nodes.nextNode() as Text | null;
    }
    if (!node) break;
    ranges.push(new StaticRange({ startContainer, startOffset, endContainer: node, endOffset: end - nodeAt }));
  }
  return ranges;
}
