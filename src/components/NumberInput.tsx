'use client';

import { type InputHTMLAttributes } from 'react';
import { numberScrollGuards } from '@/lib/numberInput';

// Always a text input with a decimal keypad: `type="number"` is a stepper
// control and iOS Safari changes its value when the page scrolls near it
// (#811). A stable type also keeps SSR and hydration identical (#1084).
export function NumberInput(props: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      {...numberScrollGuards}
      type="text"
      inputMode="decimal"
    />
  );
}
