// Figma designs often put a rectangle or photo BEHIND loose text. A document has no z-order, so such
// layers become containers of whatever sits on top of them. No Figma globals.
import type { BoxItem, ImageItem, Item, Rect } from './model';

const area = (r: Rect): number => Math.max(r.w, 1) * Math.max(r.h, 1);

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + Math.max(a.w, 1), b.x + Math.max(b.w, 1)) - Math.max(a.x, b.x);
  const h = Math.min(a.y + Math.max(a.h, 1), b.y + Math.max(b.h, 1)) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

export function hasText(item: Item): boolean {
  return item.kind === 'text' || (item.kind === 'box' && item.children.some(hasText));
}

const painted = (b: BoxItem): boolean => Boolean(b.fill || b.stroke || b.backdrop);

function toBox(img: ImageItem, children: Item[]): BoxItem {
  const box: BoxItem = { kind: 'box', id: img.id, name: img.name, x: img.x, y: img.y, w: img.w, h: img.h, children };
  if (img.picture) box.backdrop = img.id;
  else {
    if (img.fill) box.fill = img.fill;
    if (img.stroke) box.stroke = img.stroke;
  }
  return box;
}

/** `items` is in z-order, bottom first. `dropped` collects the names of decoration that was left out. */
export function nest(items: Item[], dropped: string[]): Item[] {
  const kids = new Map<Item, Item[]>();
  const roots: Item[] = [];
  items.forEach((item, i) => {
    for (let j = i - 1; j >= 0; j--) {
      const under = items[j]!;
      const canHold = (under.kind === 'image' && !under.blurred) || (under.kind === 'box' && painted(under));
      if (canHold && area(under) > area(item) && overlap(under, item) >= 0.9 * area(item)) {
        kids.set(under, [...(kids.get(under) ?? []), item]);
        return;
      }
    }
    roots.push(item);
  });

  const build = (item: Item): Item => {
    const extra = (kids.get(item) ?? []).map(build);
    if (item.kind === 'box') return { ...item, children: nest([...item.children, ...extra], dropped) };
    if (item.kind === 'image' && extra.length) return toBox(item, nest(extra, dropped));
    return item;
  };
  const built = roots.map(build);

  return built.filter((item, i) => {
    if (item.kind !== 'image' || item.picture) return true;
    const behindText = built.slice(i + 1).some((t) => hasText(t) && overlap(item, t) > 0.1 * Math.min(area(item), area(t)));
    if (item.blurred || behindText) {
      dropped.push(item.name);
      return false;
    }
    return true;
  });
}
