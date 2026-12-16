import { describe, expect, it, vi } from 'vitest';
import type { ClipboardEvent, KeyboardEvent, TouchEvent, WheelEvent } from 'react';
import {
  PLAIN_DECIMAL_RE,
  amountInputGuards,
  isPlainDecimal,
  numberScrollGuards,
} from '../lib/numberInput';

function keyEvent(key: string): KeyboardEvent<HTMLInputElement> & { preventDefault: () => void } {
  return { key, preventDefault: vi.fn() } as unknown as KeyboardEvent<HTMLInputElement> & {
    preventDefault: () => void;
  };
}

function pasteEvent(text: string): ClipboardEvent<HTMLInputElement> & {
  preventDefault: () => void;
} {
  return {
    clipboardData: { getData: () => text },
    preventDefault: vi.fn(),
  } as unknown as ClipboardEvent<HTMLInputElement> & { preventDefault: () => void };
}

interface FakeInput {
  value: string;
  dataset: Record<string, string | undefined>;
  blur: () => void;
  dispatchEvent: (e: Event) => void;
}

function fakeInput(value = ''): FakeInput {
  return {
    value,
    dataset: {},
    blur: vi.fn(),
    dispatchEvent: vi.fn(),
  };
}

function wheelEvent(target: FakeInput): WheelEvent<HTMLInputElement> {
  return { currentTarget: target } as unknown as WheelEvent<HTMLInputElement>;
}

function touchStartEvent(
  target: FakeInput,
  touches: Array<{ clientX: number; clientY: number }>,
): TouchEvent<HTMLInputElement> {
  return {
    currentTarget: target,
    touches,
  } as unknown as TouchEvent<HTMLInputElement>;
}

function touchEndEvent(
  target: FakeInput,
  changedTouches: Array<{ clientX: number; clientY: number }>,
): TouchEvent<HTMLInputElement> {
  return {
    currentTarget: target,
    changedTouches,
  } as unknown as TouchEvent<HTMLInputElement>;
}

describe('PLAIN_DECIMAL_RE / isPlainDecimal', () => {
  it('accepts plain non-negative decimals', () => {
    for (const v of ['0', '1', '10', '1.5', '0.00', '123.456']) {
      expect(PLAIN_DECIMAL_RE.test(v)).toBe(true);
      expect(isPlainDecimal(v)).toBe(true);
    }
  });

  it('rejects exponents, signs, and empty', () => {
    for (const v of ['1e10', '1E10', '-1', '+5', '', ' ', '.5', '1.', '1.2.3', 'abc']) {
      expect(PLAIN_DECIMAL_RE.test(v)).toBe(false);
      expect(isPlainDecimal(v)).toBe(false);
    }
  });

  it('trims surrounding whitespace before testing', () => {
    expect(isPlainDecimal('  1.25  ')).toBe(true);
    expect(isPlainDecimal(' 1e10 ')).toBe(false);
  });
});

describe('amountInputGuards', () => {
  it('blocks e/E/+/- keydown', () => {
    for (const key of ['e', 'E', '+', '-']) {
      const e = keyEvent(key);
      amountInputGuards.onKeyDown(e);
      expect(e.preventDefault).toHaveBeenCalled();
    }
  });

  it('allows other keys', () => {
    for (const key of ['1', '0', '.', 'Backspace', 'a']) {
      const e = keyEvent(key);
      amountInputGuards.onKeyDown(e);
      expect(e.preventDefault).not.toHaveBeenCalled();
    }
  });

  it('blocks paste that is not a plain decimal', () => {
    for (const text of ['1e10', '-1', '+5', 'abc', '1.2.3']) {
      const e = pasteEvent(text);
      amountInputGuards.onPaste(e);
      expect(e.preventDefault).toHaveBeenCalled();
    }
  });

  it('allows paste of a plain decimal', () => {
    const e = pasteEvent('12.5');
    amountInputGuards.onPaste(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it('allows empty paste', () => {
    const e = pasteEvent('');
    amountInputGuards.onPaste(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
  });
});

describe('numberScrollGuards.onWheel', () => {
  it('blurs the input to stop stepper nudges', () => {
    const target = fakeInput('42');
    numberScrollGuards.onWheel(wheelEvent(target));
    expect(target.blur).toHaveBeenCalled();
  });
});

describe('snapshotTouchGesture / restoreTouchGesture', () => {
  it('snapshots value and touch coords on touch start', () => {
    const target = fakeInput('7');
    numberScrollGuards.onTouchStart(touchStartEvent(target, [{ clientX: 10, clientY: 20 }]));
    expect(target.dataset.touchGuard).toBeDefined();
    const snap = JSON.parse(target.dataset.touchGuard!);
    expect(snap).toEqual({ value: '7', x: 10, y: 20 });
  });

  it('uses 0 coords when touches is empty', () => {
    const target = fakeInput('7');
    numberScrollGuards.onTouchStart(touchStartEvent(target, []));
    const snap = JSON.parse(target.dataset.touchGuard!);
    expect(snap).toEqual({ value: '7', x: 0, y: 0 });
  });

  it('restores value after a horizontal-dominant swipe that mutated it', () => {
    const target = fakeInput('7');
    numberScrollGuards.onTouchStart(touchStartEvent(target, [{ clientX: 10, clientY: 20 }]));
    target.value = '8';
    numberScrollGuards.onTouchEnd(touchEndEvent(target, [{ clientX: 40, clientY: 22 }]));
    expect(target.value).toBe('7');
    expect(target.dataset.touchGuard).toBeUndefined();
    expect(target.dispatchEvent).toHaveBeenCalledWith(expect.any(Event));
  });

  it('keeps value after a vertical scroll even if it changed', () => {
    const target = fakeInput('7');
    numberScrollGuards.onTouchStart(touchStartEvent(target, [{ clientX: 10, clientY: 20 }]));
    target.value = '8';
    numberScrollGuards.onTouchEnd(touchEndEvent(target, [{ clientX: 12, clientY: 80 }]));
    expect(target.value).toBe('8');
  });

  it('keeps value after a stationary tap (stepper)', () => {
    const target = fakeInput('7');
    numberScrollGuards.onTouchStart(touchStartEvent(target, [{ clientX: 10, clientY: 20 }]));
    target.value = '8';
    numberScrollGuards.onTouchEnd(touchEndEvent(target, [{ clientX: 10, clientY: 20 }]));
    expect(target.value).toBe('8');
    expect(target.dispatchEvent).not.toHaveBeenCalled();
  });

  it('restores value when no changedTouches are present but value mutated', () => {
    const target = fakeInput('7');
    numberScrollGuards.onTouchStart(touchStartEvent(target, [{ clientX: 10, clientY: 20 }]));
    target.value = '8';
    numberScrollGuards.onTouchEnd(touchEndEvent(target, []));
    expect(target.value).toBe('7');
  });

  it('no-ops restore when snapshot is missing', () => {
    const target = fakeInput('8');
    numberScrollGuards.onTouchEnd(touchEndEvent(target, [{ clientX: 40, clientY: 22 }]));
    expect(target.value).toBe('8');
    expect(target.dispatchEvent).not.toHaveBeenCalled();
  });

  it('no-ops restore when snapshot JSON is invalid', () => {
    const target = fakeInput('8');
    target.dataset.touchGuard = 'not-json';
    numberScrollGuards.onTouchEnd(touchEndEvent(target, [{ clientX: 40, clientY: 22 }]));
    expect(target.value).toBe('8');
    expect(target.dataset.touchGuard).toBeUndefined();
    expect(target.dispatchEvent).not.toHaveBeenCalled();
  });

  it('handles touch cancel like touch end', () => {
    const target = fakeInput('7');
    numberScrollGuards.onTouchStart(touchStartEvent(target, [{ clientX: 10, clientY: 20 }]));
    target.value = '8';
    numberScrollGuards.onTouchCancel(touchEndEvent(target, [{ clientX: 40, clientY: 22 }]));
    expect(target.value).toBe('7');
  });
});
