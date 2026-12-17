import { type ReactNode, useEffect, useId, useRef } from 'react';

/** A native modal dialog: focus is trapped and Escape closes it. */
export function Modal({ title, children, onClose, wide }: { title: ReactNode; children: ReactNode; onClose: () => void; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    // No close() on cleanup: React's development double-mount would fire `close` and dismiss the dialog at once.
    // Removing the element from the document closes it anyway.
  }, []);
  return (
    <dialog ref={ref} className="modal" aria-labelledby={id} onClose={onClose} style={wide ? { width: 'min(720px, calc(100vw - 32px))' } : undefined}>
      <h2 id={id}>{title}</h2>
      {children}
    </dialog>
  );
}

/** Reason input used by every action. Required, at least 3 characters; it is kept in the audit log. */
export function ReasonField({ value, onChange, id }: { value: string; onChange: (v: string) => void; id?: string }) {
  const auto = useId();
  const fid = id ?? auto;
  const tooShort = value.trim().length > 0 && value.trim().length < 3;
  return (
    <div className="my-4">
      <label className="label" htmlFor={fid}>
        Reason (required, kept in the audit log)
      </label>
      <input
        id={fid}
        className="field w-full"
        value={value}
        required
        minLength={3}
        maxLength={500}
        aria-invalid={tooShort || undefined}
        aria-describedby={tooShort ? `${fid}-err` : undefined}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
      />
      {tooShort && (
        <p id={`${fid}-err`} className="sub text-err mt-1">
          At least 3 characters.
        </p>
      )}
    </div>
  );
}

export const reasonOk = (r: string) => r.trim().length >= 3;
