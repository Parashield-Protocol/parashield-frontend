'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useModalOverflow } from '@/hooks/useModalOverflow';

// Module-level stack of open modal ids. The last entry is the topmost modal;
// only it should handle Escape so nested modals don't all close at once (#1011).
const openModalStack: string[] = [];
function pushModal(id: string) { openModalStack.push(id); }
function popModal(id: string) {
  const idx = openModalStack.lastIndexOf(id);
  if (idx !== -1) openModalStack.splice(idx, 1);
}
function isTopmostModal(id: string) {
  return openModalStack[openModalStack.length - 1] === id;
}

interface ModalProps {
  open:     boolean;
  onClose:  () => void;
  title?:   string;
  children: ReactNode;
  maxWidth?: string;
  /** Id of an element describing the dialog's content (sets aria-describedby). */
  describedBy?: string;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({ open, onClose, title, children, maxWidth = 'max-w-md', describedBy }: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const modalId = useId();
  const { lock, unlock } = useModalOverflow();

  // Track mount state and animation visibility
  const [shouldRender, setShouldRender] = useState(false);
  const [visible, setVisible] = useState(false);

  // Mount when open changes to true
  useEffect(() => {
    if (open) {
      setShouldRender(true);
      // Trigger fade-in after mount
      requestAnimationFrame(() => {
        requestAnimationFrame(() => setVisible(true));
      });
    } else if (shouldRender) {
      // Start fade-out
      setVisible(false);
    }
  }, [open, shouldRender]);

  // Unmount after close animation finishes — guard against bubbled events from child transitions
  const handleTransitionEnd = (e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (!open) {
      setShouldRender(false);
      setVisible(false);
    }
  };

  // Track this modal in the global stack so only the topmost handles Escape (#1011).
  useEffect(() => {
    if (!open) return;
    pushModal(modalId);
    return () => popModal(modalId);
  }, [open, modalId]);

  // Keyboard handling (Escape, Tab trap)
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!isTopmostModal(modalId)) return;
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;

      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      // Focus escaped the dialog (browser UI, programmatic focus). Pull it
      // back instead of letting Tab walk the background app (#1080).
      if (!dialogRef.current.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    // Redirect any focus that lands outside the dialog back into it (#1080).
    const handleFocusIn = (e: FocusEvent) => {
      if (!dialogRef.current) return;
      if (dialogRef.current.contains(e.target as Node)) return;
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      );
      (focusable[0] ?? dialogRef.current).focus();
    };
    window.addEventListener('keydown', handler);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      window.removeEventListener('keydown', handler);
      document.removeEventListener('focusin', handleFocusIn);
    };
  }, [open, onClose, modalId]);

  // Lock body scroll
  useEffect(() => {
    if (!open) return;
    lock();
    return () => unlock();
  }, [open, lock, unlock]);

  // Hide the app root from assistive tech and prevent focus on it (#738).
  // The dialog itself is portaled to document.body so it stays reachable.
  // `inert` is preferred where supported; `aria-hidden` is the fallback.
  useEffect(() => {
    if (!open) return;
    const root = document.getElementById('__next');
    if (!root) return;
    const previousAriaHidden = root.getAttribute('aria-hidden');
    root.setAttribute('aria-hidden', 'true');
    if ('inert' in root) {
      (root as HTMLElement & { inert: boolean }).inert = true;
    }
    return () => {
      if (previousAriaHidden === null) root.removeAttribute('aria-hidden');
      else root.setAttribute('aria-hidden', previousAriaHidden);
      if ('inert' in root) {
        (root as HTMLElement & { inert: boolean }).inert = false;
      }
    };
  }, [open]);

  // Focus management
  useEffect(() => {
    if (!open) return;

    triggerRef.current = document.activeElement as HTMLElement | null;
    // Focus the dialog element first so screen readers announce the modal,
    // then move to the first interactive element after a short delay.
    dialogRef.current?.focus();
    const raf = requestAnimationFrame(() => {
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      if (focusable?.length) focusable[0].focus();
    });

    return () => {
      cancelAnimationFrame(raf);
      // If the trigger was removed from the DOM (e.g. a list re-render while
      // the modal was open), calling focus() on it drops focus to <body> with
      // no announcement (#1012). Fall back to the <main> landmark instead.
      if (triggerRef.current?.isConnected) {
        triggerRef.current.focus();
      } else {
        const fallback =
          document.querySelector<HTMLElement>('main') ?? document.body;
        fallback.focus();
      }
    };
  }, [open]);

  if (!shouldRender) return null;
  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      data-modal-overlay=""
      className={`fixed inset-0 z-(--z-modal) flex items-center justify-center overscroll-contain p-4 transition-all duration-300 ease-out ${
        visible
          ? 'bg-black/50 dark:bg-black/70 backdrop-blur-sm opacity-100'
          : 'bg-black/0 dark:bg-black/0 backdrop-blur-0 opacity-0'
      }`}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onTransitionEnd={handleTransitionEnd}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={describedBy}
        tabIndex={-1}
        // Own scroll container, capped to the viewport, with overscroll contained
        // so reaching its top/bottom never chains to the page on iOS (#552).
        className={`relative max-h-[calc(100dvh-2rem)] w-full ${maxWidth} overflow-y-auto overscroll-contain rounded-2xl border border-gray-200 dark:border-white/10 bg-white dark:bg-gray-900 p-6 shadow-2xl transition-all duration-300 ease-out ${
          visible
            ? 'opacity-100 scale-100 translate-y-0'
            : 'opacity-0 scale-95 translate-y-2'
        }`}
      >
        {title && (
          <div className="mb-5 flex items-center justify-between">
            <h2 id={titleId} className="text-lg font-bold text-gray-950 dark:text-white">{title}</h2>
            <button type="button"
              onClick={onClose}
              className="text-gray-500 dark:text-gray-400 transition-colors hover:text-gray-950 dark:hover:text-white"
              aria-label="Close modal"
              title="Close"
            >
              ✕
            </button>
          </div>
        )}
        {!title && (
          <button type="button"
            onClick={onClose}
            className="absolute right-4 top-4 text-gray-500 dark:text-gray-400 transition-colors hover:text-gray-950 dark:hover:text-white"
            aria-label="Close modal"
          >
            ✕
          </button>
        )}
        {children}
      </div>
    </div>,
    document.body,
  );
}
