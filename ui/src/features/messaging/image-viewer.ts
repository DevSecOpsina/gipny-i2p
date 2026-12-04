import type { App } from '../../app/app';
import { icon } from '../../app/icons';
import { h } from '../../app/view';
import { t as tr } from '../localization/i18n';

type Point = { x: number; y: number };
type Tap = { point: Point; time: number };
const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

function imageGestures(stage: HTMLElement, img: HTMLImageElement, move: (step: number) => void, close: () => void) {
  const pointers = new Map<number, Point>();
  let scale = 1, x = 0, y = 0;
  let start: Tap | undefined, lastTap: Tap | undefined;
  let moved = false;
  let pinch: { center: Point; span: number; scale: number; x: number; y: number } | undefined;

  function apply(): void {
    const limitX = Math.max(0, (img.offsetWidth * scale - stage.clientWidth) / 2);
    const limitY = Math.max(0, (img.offsetHeight * scale - stage.clientHeight) / 2);
    x = clamp(x, -limitX, limitX);
    y = clamp(y, -limitY, limitY);
    img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    stage.classList.toggle('zoomed', scale > 1);
    stage.classList.toggle('grabbing', scale > 1 && pointers.size > 0);
  }

  function point(e: MouseEvent): Point {
    const rect = stage.getBoundingClientRect();
    return { x: e.clientX - rect.left - rect.width / 2, y: e.clientY - rect.top - rect.height / 2 };
  }

  function zoomAt(next: number, center: Point): void {
    const bounded = clamp(next, 1, 6);
    x = center.x - (center.x - x) * bounded / scale;
    y = center.y - (center.y - y) * bounded / scale;
    scale = bounded;
    apply();
  }

  function reset(): void {
    pointers.clear();
    start = lastTap = pinch = undefined;
    scale = 1; x = y = 0;
    apply();
  }

  stage.addEventListener('wheel', e => {
    e.preventDefault();
    if (e.deltaY && !pointers.size) zoomAt(scale * (e.deltaY > 0 ? 0.85 : 1.18), point(e));
  }, { passive: false });

  stage.addEventListener('pointerdown', e => {
    if (e.button !== 0 || pointers.size >= 2) return;
    e.preventDefault();
    const p = point(e);
    const first = pointers.values().next().value;
    pointers.set(e.pointerId, p);
    stage.setPointerCapture(e.pointerId);
    if (first) {
      pinch = { center: midpoint(first, p), span: Math.max(1, distance(first, p)), scale, x, y };
      start = lastTap = undefined;
    } else {
      start = { point: p, time: e.timeStamp };
      moved = false;
    }
    apply();
  });

  stage.addEventListener('pointermove', e => {
    const previous = pointers.get(e.pointerId);
    if (!previous) return;
    const p = point(e);
    pointers.set(e.pointerId, p);
    if (pinch) {
      const [a, b] = pointers.values();
      const center = midpoint(a!, b!);
      scale = clamp(pinch.scale * distance(a!, b!) / pinch.span, 1, 6);
      // Keep the image point under the original midpoint under the moving midpoint.
      x = center.x - (pinch.center.x - pinch.x) * scale / pinch.scale;
      y = center.y - (pinch.center.y - pinch.y) * scale / pinch.scale;
    } else {
      if (start && distance(start.point, p) > 10) moved = true;
      if (scale === 1) return;
      x += p.x - previous.x;
      y += p.y - previous.y;
    }
    apply();
  });

  function finish(e: PointerEvent): void {
    if (!pointers.delete(e.pointerId)) return;
    const single = start;
    start = pinch = undefined;
    apply();
    if (!single || e.type !== 'pointerup' || e.pointerType === 'mouse') {
      lastTap = undefined;
      return;
    }
    const p = point(e);
    const dx = p.x - single.point.x, dy = p.y - single.point.y;
    if (!moved && distance(single.point, p) <= 10 && e.timeStamp - single.time <= 300) {
      if (lastTap && e.timeStamp - lastTap.time <= 300 && distance(lastTap.point, p) <= 24) {
        zoomAt(scale === 1 ? 2.5 : 1, p);
        lastTap = undefined;
      } else lastTap = { point: p, time: e.timeStamp };
      return;
    }
    lastTap = undefined;
    if (scale !== 1) return;
    if (dy >= 80 && dy > Math.abs(dx) * 1.3) close();
    else if (Math.abs(dx) >= 64 && Math.abs(dx) > Math.abs(dy) * 1.3) move(dx < 0 ? 1 : -1);
  }
  stage.addEventListener('pointerup', finish);
  stage.addEventListener('pointercancel', finish);
  stage.addEventListener('lostpointercapture', finish);
  img.addEventListener('load', apply);
  window.addEventListener('resize', apply);
  return { reset, dispose: () => window.removeEventListener('resize', apply) };
}

export function openImageViewer<T extends { name: string }>(
  app: Pick<App, 'openModal'>, images: readonly T[], startIndex: number,
  load: (image: T, signal: AbortSignal, close: () => void) => Promise<string | undefined>,
  download: (image: T) => void,
): void {
  if (!images[startIndex]) return;
  let cleanup: (() => void) | undefined;
  app.openModal(close => {
    let index = startIndex;
    let request: AbortController | undefined;
    const title = h('div', { class: 'modal-title', 'data-ellipsis': '' });
    const counter = h('span', { class: 'zoom-count', role: 'status' });
    const img = h('img', { class: 'zoom-img', draggable: 'false' });
    const stage = h('div', { class: 'zoom-stage' }, img);
    const gestures = imageGestures(stage, img, move, close);
    const button = (label: string, name: 'chevronLeft' | 'chevronRight' | 'close', action: () => void) =>
      h('button', { class: 'icon-btn', type: 'button', title: label, 'aria-label': label, onClick: action }, icon(name));
    const previous = button(tr('chat.previous_image'), 'chevronLeft', () => move(-1));
    const next = button(tr('chat.next_image'), 'chevronRight', () => move(1));
    const save = h('button', { type: 'button', class: 'btn', onClick: () => download(images[index]!) }, tr('files.download'));
    const header = h('div', { class: 'modal-header' }, title, save, button(tr('common.close'), 'close', close));
    const controls = h('div', { class: 'zoom-controls' }, previous, counter, next,
      h('span', { class: 'hint zoom-hint' }, tr('chat.wheel_zoom_drag_pan')),
      h('button', { type: 'button', class: 'btn btn-ghost', onClick: gestures.reset }, tr('chat.reset')));
    const panel = h('div', { class: 'modal image-viewer' }, header, stage, controls);

    function move(step: number): void {
      const target = index + step;
      if (!images[target]) return;
      index = target;
      void show();
    }

    function release(): void {
      img.removeAttribute('src');
      request?.abort();
    }

    async function show(): Promise<void> {
      release();
      request = new AbortController();
      const { signal } = request;
      const image = images[index]!;
      gestures.reset();
      const focused = document.activeElement;
      previous.disabled = index === 0;
      next.disabled = index === images.length - 1;
      if (focused === previous && previous.disabled) next.focus();
      if (focused === next && next.disabled) previous.focus();
      title.textContent = title.title = img.alt = image.name;
      counter.textContent = `${index + 1} / ${images.length}`;
      if (focused === save) panel.focus({ preventScroll: true });
      save.disabled = true;
      const src = await load(image, signal, close);
      if (signal.aborted) return;
      if (!src) { close(); return; }
      img.src = src;
      save.disabled = false;
    }

    panel.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      move(e.key === 'ArrowLeft' ? -1 : 1);
    });
    cleanup = () => { release(); gestures.dispose(); };
    void show();
    return panel;
  }, () => cleanup?.());
}
