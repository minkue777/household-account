import { useCallback, useEffect, useRef, useState } from 'react';

const LONG_PRESS_DELAY_MS = 500;
const LONG_PRESS_MOVE_TOLERANCE_PX = 16;
const LONG_PRESS_CLICK_SUPPRESSION_MS = 500;

interface GesturePoint {
  readonly x: number;
  readonly y: number;
}

function movedBeyondLongPressTolerance(
  start: GesturePoint,
  current: GesturePoint
): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y)
    > LONG_PRESS_MOVE_TOLERANCE_PX;
}

/**
 * A long press starts after the browser has already arbitrated the initial
 * touch. Install a non-passive listener synchronously at activation time so
 * the remainder of that gesture cannot turn into page scrolling.
 */
function lockDocumentTouchScroll(): () => void {
  const previousBodyOverflow = document.body.style.overflow;
  const previousHtmlOverflow = document.documentElement.style.overflow;
  const preventScroll = (event: TouchEvent) => event.preventDefault();
  let released = false;

  document.body.style.overflow = 'hidden';
  document.documentElement.style.overflow = 'hidden';
  document.addEventListener('touchmove', preventScroll, { passive: false });

  return () => {
    if (released) return;
    released = true;
    document.body.style.overflow = previousBodyOverflow;
    document.documentElement.style.overflow = previousHtmlOverflow;
    document.removeEventListener('touchmove', preventScroll);
  };
}

interface DragHandlers {
  disabled: boolean;
  onStart: (id: string) => void;
  findTarget: (x: number, y: number, sourceId: string) => string | null;
  onHover: (id: string | null) => void;
  onDrop: (sourceId: string, targetId: string | null) => void;
  onCancel: () => void;
}

interface Gesture {
  sourceId: string;
  start: GesturePoint;
  targetId: string | null;
  timer: ReturnType<typeof setTimeout>;
  unlock?: () => void;
  cleanup: () => void;
}

/** 터치 한 개만 소유합니다. 두 번째 손가락은 다른 행에 닿을 수도 있습니다. */
export function useLongPressDrag({
  disabled, onStart, findTarget, onHover, onDrop, onCancel,
}: DragHandlers) {
  const [touching, setTouching] = useState(false);
  const current = useRef<Gesture | null>(null);
  const suppressUntil = useRef(0);

  const release = useCallback(() => {
    const gesture = current.current;
    if (!gesture) return;
    current.current = null;
    gesture.cleanup();
    setTouching(false);
    if (gesture.unlock) {
      gesture.unlock();
      suppressUntil.current = performance.now() + LONG_PRESS_CLICK_SUPPRESSION_MS;
      return gesture;
    }
  }, []);

  const cancel = useCallback(() => {
    if (release()) onCancel();
  }, [release, onCancel]);

  useEffect(() => cancel, [cancel]);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);

  function start(event: React.TouchEvent, sourceId: string) {
    if (disabled || event.touches.length !== 1) return;
    cancel();
    const touch = event.touches[0];
    const onAnotherTouch = (next: TouchEvent) => {
      if (next.touches.length > 1) cancel();
    };
    const gesture: Gesture = {
      sourceId,
      start: { x: touch.clientX, y: touch.clientY },
      targetId: null,
      timer: setTimeout(() => {
        gesture.unlock = lockDocumentTouchScroll();
        onStart(sourceId);
        navigator.vibrate?.(50);
      }, LONG_PRESS_DELAY_MS),
      cleanup() {
        clearTimeout(gesture.timer);
        document.removeEventListener('touchstart', onAnotherTouch, true);
      },
    };
    current.current = gesture;
    document.addEventListener('touchstart', onAnotherTouch, true);
    setTouching(true);
  }

  function move(event: React.TouchEvent) {
    const gesture = current.current;
    if (!gesture) return;
    if (disabled || event.touches.length !== 1) return cancel();
    const { clientX: x, clientY: y } = event.touches[0];
    if (!gesture.unlock) {
      if (movedBeyondLongPressTolerance(gesture.start, { x, y })) clearTimeout(gesture.timer);
      return;
    }
    event.preventDefault();
    const target = findTarget(x, y, gesture.sourceId);
    gesture.targetId = target === gesture.sourceId ? null : target;
    onHover(gesture.targetId);
  }

  function end(event: React.TouchEvent) {
    if (disabled || event.touches.length > 0) return cancel();
    const gesture = release();
    if (gesture) onDrop(gesture.sourceId, gesture.targetId);
  }

  function suppressClick() {
    if (current.current?.unlock) return true;
    const suppress = performance.now() < suppressUntil.current;
    suppressUntil.current = 0;
    return suppress;
  }

  return { touching, start, move, end, cancel, suppressClick, isTouching: () => !!current.current };
}
