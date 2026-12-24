import { is, selectAll } from 'css-select';
import { isTag, type AnyNode, type Document, type Element, type ParentNode } from 'domhandler';
import { removeElement } from 'domutils';
import { parseFragment } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';

/** Read a piece of a page the way a browser would. */
export const parseHtml = (html: string): Document => parseFragment(html, { treeAdapter: adapter });

/** Everything inside `node` that matches, in page order. */
export const findAll = (node: ParentNode, selector: string): Element[] => selectAll<AnyNode, Element>(selector, node.children);

export const matches = (element: Element, selector: string): boolean => is<AnyNode, Element>(element, selector);

export const childElements = (node: ParentNode): Element[] => node.children.filter(isTag);

/** Take out everything inside `node` that matches. */
export function removeAll(node: ParentNode, selector: string): void {
  for (const element of findAll(node, selector)) removeElement(element);
}
